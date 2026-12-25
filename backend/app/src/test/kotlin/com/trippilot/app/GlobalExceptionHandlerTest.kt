package com.trippilot.app

import com.fasterxml.jackson.databind.ObjectMapper
import com.trippilot.app.web.CorrelationIdFilter
import com.trippilot.archive.api.VisitConflictState
import com.trippilot.core.error.AgeRequirementNotMet
import com.trippilot.core.error.AuthenticationRequired
import com.trippilot.app.web.error.GlobalExceptionHandler
import com.trippilot.core.error.ConflictDetected
import com.trippilot.core.error.DomainException
import com.trippilot.core.error.ErrorCode
import com.trippilot.core.error.FieldError
import com.trippilot.core.error.ModerationUnavailable
import com.trippilot.core.error.PermissionDenied
import com.trippilot.core.error.ProviderNotSupported
import com.trippilot.core.error.RateLimited
import com.trippilot.core.error.ResourceNotFound
import com.trippilot.core.error.UpstreamUnavailable
import com.trippilot.core.error.ValidationFailed
import io.kotest.assertions.withClue
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldContain
import io.kotest.matchers.string.shouldNotContain
import org.junit.jupiter.api.AfterEach
import java.util.UUID
import org.springframework.http.HttpMethod
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.junit.jupiter.api.Test
import org.apache.tomcat.util.http.InvalidParameterException
import org.slf4j.LoggerFactory
import org.slf4j.MDC
import org.springframework.core.MethodParameter
import org.springframework.web.HttpMediaTypeNotAcceptableException
import org.springframework.web.HttpMediaTypeNotSupportedException
import org.springframework.web.HttpRequestMethodNotSupportedException
import org.springframework.web.bind.MissingPathVariableException
import org.springframework.web.context.request.async.AsyncRequestNotUsableException
import ch.qos.logback.classic.Level
import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import io.kotest.matchers.collections.shouldBeEmpty
import io.kotest.matchers.nulls.shouldBeNull
import java.io.IOException
import java.time.Instant

class GlobalExceptionHandlerTest {

    private val handler = GlobalExceptionHandler()

    @AfterEach
    fun cleanup() = MDC.clear()

    @Test
    fun `도메인 예외를 상태·코드·traceId 봉투로 매핑한다`() {
        MDC.put(CorrelationIdFilter.MDC_KEY, "trace-1")
        val res = handler.handleDomain(ResourceNotFound("계정 없음"))

        res.statusCode.value() shouldBe 404
        res.body!!.error.code shouldBe "RESOURCE_NOT_FOUND"
        res.body!!.error.traceId shouldBe "trace-1"
    }

    /**
     * 앱은 **상태 코드로** 재로그인(401)·재시도(503)·안내(403·422)를 가른다. 그런데 401·422·403·503(검증) 분기는
     * 조건을 거짓으로 바꿔도(다음 분기로 새도) 아무 테스트도 안 깨졌다(뮤테이션 2026-12-23) — 값을 본 테스트가 없었다.
     * 하위 타입 전부를 표로 돈다. 새 하위 타입이 표에 없으면 첫 단정이 깨진다.
     */
    @Test
    fun `도메인 예외 하위 타입마다 HTTP 상태가 정해져 있다`() {
        val table: List<Pair<DomainException, Int>> = listOf(
            AuthenticationRequired() to 401,
            AgeRequirementNotMet() to 422,
            PermissionDenied() to 403,
            ResourceNotFound() to 404,
            ValidationFailed(emptyList()) to 400,
            ConflictDetected() to 409,
            UpstreamUnavailable(source = "X", fallbackApplied = false) to 503,
            ModerationUnavailable() to 503,
            RateLimited(1) to 429,
            ProviderNotSupported("준비 중") to 501,
        )
        table.map { it.first::class }.toSet() shouldBe DomainException::class.sealedSubclasses.toSet()

        for ((ex, status) in table) withClue(ex::class.simpleName) {
            handler.handleDomain(ex).statusCode.value() shouldBe status
        }
    }

    @Test
    fun `ValidationFailed 는 fields 를 포함한다`() {
        val res = handler.handleDomain(ValidationFailed(listOf(FieldError("nickname", "2~20자"))))

        res.statusCode.value() shouldBe 400
        res.body!!.error.code shouldBe "VALIDATION_ERROR"
        res.body!!.error.fields!!.single().field shouldBe "nickname"
    }

    @Test
    fun `RateLimited 는 429 + Retry-After 헤더를 준다`() {
        val res = handler.handleDomain(RateLimited(30))

        res.statusCode.value() shouldBe 429
        res.headers.getFirst("Retry-After") shouldBe "30"
    }

    /** 하루 횟수 소진(TRIP-1314)은 같은 429 라도 **코드가 달라야** 화면이 [다시 시도]를 감춘다. */
    @Test
    fun `전용 코드를 실은 RateLimited 는 429 에 그 코드와 Retry-After 를 함께 준다`() {
        val res = handler.handleDomain(RateLimited(3600, "오늘 횟수를 모두 썼어요.", ErrorCode.GENERATION_DAILY_LIMIT))

        res.statusCode.value() shouldBe 429
        res.body!!.error.code shouldBe "GENERATION_DAILY_LIMIT"
        res.headers.getFirst("Retry-After") shouldBe "3600"
    }

    @Test
    fun `UpstreamUnavailable 는 503 으로 매핑된다`() {
        val res = handler.handleDomain(UpstreamUnavailable(source = "kakao", fallbackApplied = false))

        res.statusCode.value() shouldBe 503
        res.body!!.error.code shouldBe "UPSTREAM_UNAVAILABLE"
    }

    @Test
    fun `미처리 예외는 INTERNAL 봉투로 침묵없이 반환하고 내부정보를 숨긴다`() {
        val res = handler.handleUnexpected(RuntimeException("boom-secret-detail"))!!

        res.statusCode.value() shouldBe 500
        res.body!!.error.code shouldBe "INTERNAL"
        res.body!!.error.message shouldNotContain "boom-secret-detail"
    }

    // ── TRIP-211 · 소셜 이메일 충돌에만 existingProvider 를 싣는다 (BR-U0-04 · INV-A3) ──

    @Test
    fun `SOCIAL_EMAIL_CONFLICT 는 기존 provider 를 소문자 코드로 계약 필드에 싣는다`() {
        val res = handler.handleDomain(
            ConflictDetected(
                current = listOf("KAKAO"),
                message = "이미 카카오(으)로 가입된 이메일이에요. 해당 방법으로 로그인해 주세요.",
                errorCode = ErrorCode.SOCIAL_EMAIL_CONFLICT,
            ),
        )

        res.statusCode.value() shouldBe 409
        res.body!!.error.code shouldBe "SOCIAL_EMAIL_CONFLICT"
        // 기계 코드 → 한글 표시명 변환은 프론트가 소유한다(TRIP-182 결정). 서버는 코드만 준다.
        res.body!!.error.existingProvider shouldBe "kakao"
    }

    @Test
    fun `제공자가 둘 이상이면 대표 1개만 준다 - 전체 나열은 message 소관이다`() {
        val res = handler.handleDomain(
            ConflictDetected(
                current = listOf("GOOGLE", "KAKAO"),
                message = "이미 구글, 카카오(으)로 가입된 이메일이에요.",
                errorCode = ErrorCode.SOCIAL_EMAIL_CONFLICT,
            ),
        )

        res.body!!.error.existingProvider shouldBe "google"
    }

    @Test
    fun `다른 409 는 existingProvider 가 null 이라 응답 형태가 그대로다`() {
        val res = handler.handleDomain(
            ConflictDetected(current = "ACTIVE", errorCode = ErrorCode.NICKNAME_TAKEN),
        )

        res.statusCode.value() shouldBe 409
        res.body!!.error.code shouldBe "NICKNAME_TAKEN"
        // current 가 List 가 아닌 호출자(계정 상태 enum 등)도 있다 — 캐스팅 실패로 500 이 나면 안 된다.
        res.body!!.error.existingProvider shouldBe null
    }

    @Test
    fun `null 인 existingProvider 는 JSON 에 아예 나타나지 않는다`() {
        // 계약 검사 — 필드를 추가해도 **다른 에러의 응답 형태는 불변**이어야 한다(회귀 금지).
        // 이 리포는 Jackson 기본 포함 정책(ALWAYS)이라, 프로퍼티 수준 NON_NULL 이 없으면
        // 모든 에러 본문에 "existingProvider": null 이 새로 생긴다.
        val mapper = ObjectMapper()

        val conflict = mapper.writeValueAsString(
            handler.handleDomain(
                ConflictDetected(
                    current = listOf("NAVER"),
                    errorCode = ErrorCode.SOCIAL_EMAIL_CONFLICT,
                ),
            ).body,
        )
        val notFound = mapper.writeValueAsString(handler.handleDomain(ResourceNotFound("없음")).body)

        conflict shouldContain "\"existingProvider\":\"naver\""
        notFound shouldNotContain "existingProvider"
    }
    /**
     * **진행 중인 여행이 계약 필드로 실린다**(TRIP-403).
     *
     * `ConflictDetected.current` 는 봉투에 자동으로 실리지 않는다 — errorCode 로 좁혀 꺼내는 코드가
     * 있어야 한다. 그것을 빠뜨리면 409 는 나가는데 **어느 여행인지가 통째로 빠져** 화면이 안내를 못 한다.
     */
    @Test
    fun `생성 충돌 409 는 진행 중인 여행을 계약 필드로 싣는다`() {
        val running = UUID.randomUUID()

        val res = handler.handleDomain(
            ConflictDetected(
                current = running,
                errorCode = ErrorCode.GENERATION_IN_PROGRESS,
                message = "다른 여행의 일정을 만들고 있어요.",
            ),
        )

        res.statusCode shouldBe HttpStatus.CONFLICT
        res.body!!.error.code shouldBe "GENERATION_IN_PROGRESS"
        res.body!!.error.activeTripId shouldBe running.toString()
    }

    /**
     * 계약 필드(`existingProvider`·`activeTripId`·`activeSessionId`·방문 상태)는 **자기 errorCode 에서만** 꺼낸다.
     * `current` 는 `Any?` 라 다른 코드의 409 도 UUID·목록을 싣는다 — 게이트가 빠지면 그 값이 계약 밖 필드로 새어 나간다.
     * 모든 코드 × `current` 모양 전부를 돈다.
     */
    @Test
    fun `계약 필드는 자기 errorCode 의 409 에서만 실린다 — 다른 코드가 같은 모양의 current 를 실어도 비어 있다`() {
        val id = UUID.randomUUID()
        val visit = VisitConflictState(UUID.randomUUID(), Instant.parse("2026-08-01T00:00:00Z"))
        val visitCodes = setOf(ErrorCode.VISIT_ALREADY_RECORDED, ErrorCode.VISIT_CONFLICT)

        for (code in ErrorCode.entries) for (current in listOf<Any>(id, listOf("GOOGLE"), visit)) withClue("$code · ${current::class.simpleName}") {
            val body = handler.handleDomain(ConflictDetected(current = current, errorCode = code)).body!!.error

            body.existingProvider shouldBe (if (code == ErrorCode.SOCIAL_EMAIL_CONFLICT && current is List<*>) "google" else null)
            body.activeTripId shouldBe (if (code == ErrorCode.GENERATION_IN_PROGRESS && current == id) id.toString() else null)
            body.activeSessionId shouldBe (if (code == ErrorCode.GENERATION_SUPERSEDED && current == id) id.toString() else null)
            body.visitCheckId shouldBe (if (code in visitCodes && current == visit) visit.visitCheckId.toString() else null)
        }
    }

    /** 다른 409 의 응답 모양은 바뀌지 않는다 — 필드가 아예 안 실린다. */
    @Test
    fun `다른 충돌에는 여행 식별자가 실리지 않는다`() {
        val res = handler.handleDomain(ConflictDetected(message = "닉네임이 이미 사용 중입니다."))

        res.body!!.error.activeTripId shouldBe null
    }

    // ── TRIP-1722 · 앱이 먼저 끊은 연결은 서버 오류가 아니다 ──

    @Test
    fun `응답을 쓰다 클라이언트가 끊으면 본문을 쓰지 않고 ERROR 로 남기지 않는다`() {
        val ex = AsyncRequestNotUsableException("ServletOutputStream failed to write: java.io.IOException: Broken pipe", IOException("Broken pipe"))
        val (res, logs) = captured { handler.handleUnexpected(ex) }

        res.shouldBeNull()
        logs.filter { it.level.isGreaterOrEqual(Level.WARN) }.shouldBeEmpty()
    }

    @Test
    fun `Tomcat 의 ClientAbortException 이 원인으로 감싸여 와도 끊김으로 본다`() {
        val ex = RuntimeException("wrapped", ClientAbortException(IOException("Connection reset by peer")))
        val (res, logs) = captured { handler.handleUnexpected(ex) }

        res.shouldBeNull()
        logs.filter { it.level.isGreaterOrEqual(Level.WARN) }.shouldBeEmpty()
    }

    /** 문구만 같은 IOException 은 서버 쪽 소켓(DB·외부 호출)일 수 있다 — 끊김으로 숨기지 않는다. */
    @Test
    fun `Broken pipe 문구만 있는 IOException 은 그대로 미처리 예외 ERROR 다`() {
        val (res, logs) = captured { handler.handleUnexpected(IOException("Broken pipe")) }

        res!!.statusCode.value() shouldBe 500
        logs.single { it.level == Level.ERROR }.formattedMessage shouldBe "미처리 예외"
    }

    /** 클라이언트 오류를 ERROR 로 남기면 장애 알림이 오염된다(TRIP-1814). */
    @Test
    fun `없는 메서드는 405 + Allow 고 ERROR 로그를 남기지 않는다`() {
        val ex = HttpRequestMethodNotSupportedException("GET", listOf("POST"))
        val (res, logs) = captured { handler.handleMethodNotAllowed(ex) }

        res.statusCode.value() shouldBe 405
        res.headers.getFirst("Allow") shouldBe "POST"
        logs.filter { it.level == Level.ERROR }.shouldBeEmpty()
    }

    @Test
    fun `JSON 이 아닌 Content-Type 은 415 + Accept 고 ERROR 로그를 남기지 않는다`() {
        val ex = HttpMediaTypeNotSupportedException(MediaType.APPLICATION_FORM_URLENCODED, listOf(MediaType.APPLICATION_JSON), HttpMethod.POST)
        val (res, logs) = captured { handler.handleMediaTypeNotSupported(ex) }

        res.statusCode.value() shouldBe 415
        res.headers.getFirst("Accept") shouldBe "application/json"
        res.body!!.error.code shouldBe "VALIDATION_ERROR"
        logs.filter { it.level == Level.ERROR }.shouldBeEmpty()
    }

    @Test
    fun `JSON 을 받지 않는 Accept 는 406 JSON 봉투고 ERROR 로그를 남기지 않는다`() {
        val (res, logs) = captured { handler.handleNotAcceptable(HttpMediaTypeNotAcceptableException(listOf(MediaType.APPLICATION_JSON))) }

        res.statusCode.value() shouldBe 406
        res.headers.contentType shouldBe MediaType.APPLICATION_JSON
        res.body!!.error.code shouldBe "VALIDATION_ERROR"
        logs.filter { it.level == Level.ERROR }.shouldBeEmpty()
    }

    @Test
    fun `변환 전부터 없는 경로변수는 매핑과 시그니처가 어긋난 우리 버그라 500 이고 변환 뒤 빈 것만 400 이다`() {
        val param = MethodParameter(String::class.java.getMethod("charAt", Int::class.javaPrimitiveType), 0)

        handler.handleMissingPathVariable(MissingPathVariableException("tripId", param, false))!!.statusCode.value() shouldBe 500
        handler.handleMissingPathVariable(MissingPathVariableException("tripId", param, true))!!.statusCode.value() shouldBe 400
    }

    @Test
    fun `공백 경로변수와 해석 못 한 질의는 400 이고 ERROR 로그를 남기지 않는다 — 원문도 싣지 않는다`() {
        val param = MethodParameter(String::class.java.getMethod("charAt", Int::class.javaPrimitiveType), 0)
        val (path, pathLogs) = captured { handler.handleMissingPathVariable(MissingPathVariableException("tripId", param, true))!! }
        val (query, queryLogs) = captured { handler.handleInvalidParameter(InvalidParameterException("Invalid chunk with a value of [=secret] ignored")) }

        path.statusCode.value() shouldBe 400
        query.statusCode.value() shouldBe 400
        query.body!!.error.code shouldBe "VALIDATION_ERROR"
        (pathLogs + queryLogs).filter { it.level == Level.ERROR }.shouldBeEmpty()
        (queryLogs.map { it.formattedMessage } + query.body!!.error.message).forEach { it shouldNotContain "secret" }
    }

    private fun <T> captured(block: () -> T): Pair<T, List<ILoggingEvent>> {
        val logger = LoggerFactory.getLogger(GlobalExceptionHandler::class.java) as Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        logger.addAppender(appender)
        try {
            return block() to appender.list.toList()
        } finally {
            logger.detachAppender(appender)
        }
    }

    /** Tomcat 의 실제 클래스 대신 같은 단순 이름 — 판정이 이름으로 하므로 이것으로 충분하다. */
    private class ClientAbortException(cause: Throwable) : IOException(cause)
}
