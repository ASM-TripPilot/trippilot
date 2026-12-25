package com.trippilot.app.web.error

import com.trippilot.app.web.CorrelationIdFilter
import com.trippilot.core.error.AgeRequirementNotMet
import com.trippilot.core.error.AuthenticationRequired
import com.trippilot.archive.api.VisitConflictState
import com.trippilot.core.error.ConflictDetected
import java.util.UUID
import com.trippilot.core.error.DomainException
import com.trippilot.core.error.ErrorCode
import com.trippilot.core.error.ModerationUnavailable
import com.trippilot.core.error.PermissionDenied
import com.trippilot.core.error.ProviderNotSupported
import com.trippilot.core.error.RateLimited
import com.trippilot.core.error.ResourceNotFound
import com.trippilot.core.error.UpstreamUnavailable
import com.trippilot.core.error.ValidationFailed
import org.apache.tomcat.util.http.InvalidParameterException
import org.slf4j.LoggerFactory
import org.slf4j.MDC
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.http.converter.HttpMessageNotReadableException
import org.springframework.security.web.firewall.RequestRejectedException
import org.springframework.web.HttpMediaTypeNotAcceptableException
import org.springframework.web.HttpMediaTypeNotSupportedException
import org.springframework.web.HttpRequestMethodNotSupportedException
import org.springframework.web.bind.MethodArgumentNotValidException
import org.springframework.web.bind.MissingPathVariableException
import org.springframework.web.bind.MissingServletRequestParameterException
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.RestControllerAdvice
import org.springframework.web.context.request.async.AsyncRequestNotUsableException
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException
import org.springframework.web.servlet.resource.NoResourceFoundException

/**
 * 전역 예외 → 에러 봉투 변환(U1-내부아키텍처 §4.2 — 매핑 1곳 집중).
 * ADR-0011 침묵 실패 금지: 미처리 예외도 반드시 봉투로 반환 + 로깅. 원인은 클라이언트에 비노출(SECURITY-15).
 */
@RestControllerAdvice
class GlobalExceptionHandler {

    private val log = LoggerFactory.getLogger(javaClass)

    /** 타입화된 도메인 예외(ADR-0011 공통 계약). */
    @ExceptionHandler(DomainException::class)
    fun handleDomain(ex: DomainException): ResponseEntity<ErrorResponse> {
        val status = when (ex) {
            is AuthenticationRequired -> HttpStatus.UNAUTHORIZED
            // 422 다(BR-U0-05 "미충족 422, 계정 미생성"). 403 이 아닌 이유: 입력은 형식·인증 모두 정상이고
            // **업무 규칙**에 걸린 것이다. 403 은 "권한이 없다"라 클라이언트가 재로그인·권한요청으로 오독한다.
            is AgeRequirementNotMet -> HttpStatus.UNPROCESSABLE_ENTITY
            is PermissionDenied -> HttpStatus.FORBIDDEN
            is ResourceNotFound -> HttpStatus.NOT_FOUND
            is ValidationFailed -> HttpStatus.BAD_REQUEST
            is ConflictDetected -> HttpStatus.CONFLICT
            is UpstreamUnavailable -> HttpStatus.SERVICE_UNAVAILABLE
            is ModerationUnavailable -> HttpStatus.SERVICE_UNAVAILABLE
            is RateLimited -> HttpStatus.TOO_MANY_REQUESTS
            // 501 — 요청은 유효하고 서버가 아직 그 기능을 안 한다. 401 이면 앱이 재시도를 권해 사용자가 헛돈다.
            is ProviderNotSupported -> HttpStatus.NOT_IMPLEMENTED
        }
        if (status.is5xxServerError) {
            log.error("도메인 예외(5xx): {}", ex.errorCode, ex)
        } else {
            log.warn("도메인 예외: {} - {}", ex.errorCode, ex.message)
        }

        val fields = (ex as? ValidationFailed)?.fieldErrors?.map { ErrorResponse.Field(it.field, it.reason) }
        val body = ErrorResponse(
            ErrorResponse.Body(
                ex.errorCode.name, ex.message ?: "", traceId(), fields,
                existingProvider(ex), activeTripId(ex), activeSessionId(ex),
                visitConflict(ex)?.visitCheckId?.toString(), visitConflict(ex)?.updatedAt?.toString(),
            ),
        )

        val builder = envelope(status)
        if (ex is RateLimited) builder.header(HttpHeaders.RETRY_AFTER, ex.retryAfterSeconds.toString())
        return builder.body(body)
    }

    /** @Valid 실패 → 400 VALIDATION_ERROR (필드별). */
    @ExceptionHandler(MethodArgumentNotValidException::class)
    fun handleValidation(ex: MethodArgumentNotValidException): ResponseEntity<ErrorResponse> {
        val fields = ex.bindingResult.fieldErrors.map {
            ErrorResponse.Field(it.field, it.defaultMessage ?: "유효하지 않은 값")
        }
        log.warn("검증 실패: {} 필드", fields.size)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.VALIDATION_ERROR.name, "입력값이 유효하지 않습니다.", traceId(), fields),
        )
        return envelope(HttpStatus.BAD_REQUEST).body(body)
    }

    /** 본문 파싱 실패(잘못된 JSON·enum·타입 등) → 400. 침묵 500 대신 클라이언트 오류로 표면화. */
    @ExceptionHandler(HttpMessageNotReadableException::class)
    fun handleUnreadable(ex: HttpMessageNotReadableException): ResponseEntity<ErrorResponse> {
        log.warn("요청 본문 파싱 실패: {}", ex.mostSpecificCause.message)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.VALIDATION_ERROR.name, "요청 본문을 해석할 수 없습니다.", traceId(), null),
        )
        return envelope(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * 경로변수·쿼리 파라미터 **타입 변환 실패** → 400.
     *
     * 이 핸들러가 없으면 아래 `Exception` 갈래로 떨어져 **500 INTERNAL** 이 나갔다. 실측(2026-09-01):
     * `GET /api/v1/trips/not-a-uuid` → 500, `GET /internal/pois?centerLat=abc…` → 500.
     * UUID·숫자·enum 을 받는 **모든** 경로변수·쿼리가 같았다.
     *
     * 클라이언트가 보낸 값이 틀린 것을 서버 장애로 알리면 프론트·AI 의 재시도·폴백 판단이 5xx 기준으로
     * 갈려 **잘못된 갈래를 탄다** — 위 404 핸들러(TRIP-249 3번)와 같은 실패 형태다.
     *
     * 값 자체는 응답에 싣지 않는다. 어느 파라미터가 문제인지만 알리면 클라이언트는 고칠 수 있고,
     * 임의 문자열을 되비추지 않는다(SECURITY-15).
     */
    @ExceptionHandler(MethodArgumentTypeMismatchException::class)
    fun handleTypeMismatch(ex: MethodArgumentTypeMismatchException): ResponseEntity<ErrorResponse> {
        log.warn("파라미터 타입 불일치: {} (기대 타입 {})", ex.name, ex.requiredType?.simpleName)
        val body = ErrorResponse(
            ErrorResponse.Body(
                ErrorCode.VALIDATION_ERROR.name, "입력값이 유효하지 않습니다.", traceId(),
                listOf(ErrorResponse.Field(ex.name, "형식이 올바르지 않습니다")),
            ),
        )
        return envelope(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * 경로변수가 **변환 뒤** 비었다(공백 `%20` 등) → 400. [handleTypeMismatch] 와 같은 갈래다 — 공백은 UUID·enum 변환이
     * 실패하지 않고 null 을 내서 타입 불일치가 아니라 이 예외로 왔고, 500 이었다(퍼징 2026-12-23: `/trips/%20`,
     * `/me/notification-settings/%20`). 변환 전부터 없는 것은 매핑과 시그니처가 어긋난 우리 버그라 그대로 500 이다.
     */
    @ExceptionHandler(MissingPathVariableException::class)
    fun handleMissingPathVariable(ex: MissingPathVariableException): ResponseEntity<ErrorResponse>? {
        if (!ex.isMissingAfterConversion) return handleUnexpected(ex)
        log.warn("경로변수 변환 결과가 비었습니다: {}", ex.variableName)
        val body = ErrorResponse(
            ErrorResponse.Body(
                ErrorCode.VALIDATION_ERROR.name, "입력값이 유효하지 않습니다.", traceId(),
                listOf(ErrorResponse.Field(ex.variableName, "형식이 올바르지 않습니다")),
            ),
        )
        return envelope(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * Tomcat 이 질의 문자열을 해석하지 못했다(이름이 빈 `?=x` 등) → 400.
     *
     * Tomcat 11 은 파라미터를 처음 읽는 순간 해석 실패를 이 예외로 던진다. 우리 쪽 첫 읽기가 `WebConfig` 의 NUL 검사
     * 인터셉터(`parameterMap`)라 어느 경로든 여기로 오고, 이 핸들러가 없으면 `Exception` 갈래로 500 + ERROR 였다 —
     * 공개 경로(`/terms`)에서도 인증 없이 났다(퍼징 2026-12-23). 메시지에 원문 조각이 실려 있어 싣지 않는다(SECURITY-15).
     */
    @ExceptionHandler(InvalidParameterException::class)
    fun handleInvalidParameter(ex: InvalidParameterException): ResponseEntity<ErrorResponse> {
        log.warn("질의 문자열을 해석할 수 없습니다 — 원문은 싣지 않습니다")
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.VALIDATION_ERROR.name, "요청 파라미터를 해석할 수 없습니다.", traceId(), null),
        )
        return envelope(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * 필수 쿼리 파라미터 누락 → 400. 위와 같은 이유로 500 이었다(실측: `/internal/pois` 에서
     * `radiusKm` 을 빼면 500 INTERNAL).
     */
    @ExceptionHandler(MissingServletRequestParameterException::class)
    fun handleMissingParam(ex: MissingServletRequestParameterException): ResponseEntity<ErrorResponse> {
        log.warn("필수 파라미터 누락: {}", ex.parameterName)
        val body = ErrorResponse(
            ErrorResponse.Body(
                ErrorCode.VALIDATION_ERROR.name, "입력값이 유효하지 않습니다.", traceId(),
                listOf(ErrorResponse.Field(ex.parameterName, "필수 값입니다")),
            ),
        )
        return envelope(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * 매핑 없는 경로 → **404**.
     *
     * 이 핸들러가 없으면 아래 `Exception` 핸들러가 삼켜 **500** 이 나간다(ADR-0011 봉투는 맞지만
     * 분류가 틀렸다). 이 advice 는 `ResponseEntityExceptionHandler` 를 상속하지 않아 스프링 기본
     * 처리도 받지 못하고, `ExceptionHandlerExceptionResolver` 가 기본 리졸버보다 먼저 돌아 이쪽이 이긴다.
     *
     * 왜 중요한가: 클라이언트가 오타·미배포 경로를 "서버 장애"로 오인한다. 재시도·폴백 판단이
     * 5xx 기준으로 갈리므로 **잘못된 갈래를 탄다.**
     *
     * 로그는 warn 이다 — 정상적인 클라이언트 오류를 error 로 남기면 장애 알림이 오염된다.
     */
    @ExceptionHandler(NoResourceFoundException::class)
    fun handleNoResource(ex: NoResourceFoundException): ResponseEntity<ErrorResponse> {
        log.warn("매핑 없는 경로: {}", ex.resourcePath)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.RESOURCE_NOT_FOUND.name, "요청한 경로를 찾을 수 없습니다.", traceId(), null),
        )
        return envelope(HttpStatus.NOT_FOUND).body(body)
    }

    /**
     * 경로는 있는데 그 메서드가 없다 → **405** + `Allow`(TRIP-1814).
     *
     * [handleNoResource] 와 같은 실패 형태다 — 이 핸들러가 없으면 `Exception` 갈래로 떨어져 500 + ERROR 로그였다
     * (실측: `GET /trips/{id}/visits`, `GET /trips/{id}/reflections/summary` — 후자도 `/{dayDate}` 에 GET 이 없어 이 갈래다.
     * 날짜 해석까지 간 POST 는 [handleTypeMismatch] 가 이미 400 으로 낸다). 코드는 방화벽의 메서드 거부([requestRejectedBody])와
     * 같은 `VALIDATION_ERROR` 다 — 이 코드로 분기하는 클라이언트가 없어 새 코드를 만들지 않았다.
     */
    @ExceptionHandler(HttpRequestMethodNotSupportedException::class)
    fun handleMethodNotAllowed(ex: HttpRequestMethodNotSupportedException): ResponseEntity<ErrorResponse> {
        log.warn("지원하지 않는 메서드: {}", ex.method)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.VALIDATION_ERROR.name, "허용되지 않는 요청 방식입니다.", traceId(), null),
        )
        return envelope(HttpStatus.METHOD_NOT_ALLOWED).headers(ex.headers).body(body)
    }

    /**
     * JSON 을 받는 자리에 다른 Content-Type → **415** + `Accept`.
     *
     * [handleMethodNotAllowed] 와 같은 실패 형태다 — 운영 12/8 에 `POST /trips`·도우미 대화 턴으로 form·octet-stream 본문이 와
     * 500 + ERROR 로그였고, 그날 500 10건이 전부 이것이었다. 코드는 같은 이유로 `VALIDATION_ERROR` 다.
     */
    @ExceptionHandler(HttpMediaTypeNotSupportedException::class)
    fun handleMediaTypeNotSupported(ex: HttpMediaTypeNotSupportedException): ResponseEntity<ErrorResponse> {
        log.warn("지원하지 않는 Content-Type: {}", ex.contentType)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.VALIDATION_ERROR.name, "지원하지 않는 요청 형식입니다.", traceId(), null),
        )
        return envelope(HttpStatus.UNSUPPORTED_MEDIA_TYPE).headers(ex.headers).body(body)
    }

    /**
     * 응답을 JSON 으로 못 받는 `Accept`(예: `text/html` 만) → **406**.
     *
     * 이 핸들러가 없으면 `Exception` 갈래로 떨어져 '미처리 예외' ERROR 가 남고, 봉투도 같은 이유로 못 써 스프링 기본 처리의
     * HTML 화이트라벨 페이지가 나갔다(실측 2026-12-14). 코드는 [handleMethodNotAllowed] 와 같은 이유로 `VALIDATION_ERROR` 다.
     * `Accept` 응답 헤더는 붙이지 않는다 — 그것은 415 에서 "이것을 보내라"는 뜻이고 406 에는 정의가 없다.
     */
    @ExceptionHandler(HttpMediaTypeNotAcceptableException::class)
    fun handleNotAcceptable(ex: HttpMediaTypeNotAcceptableException): ResponseEntity<ErrorResponse> {
        log.warn("받을 수 없는 응답 형식 요청 — 지원: {}", ex.supportedMediaTypes)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.VALIDATION_ERROR.name, "지원하지 않는 응답 형식입니다.", traceId(), null),
        )
        return envelope(HttpStatus.NOT_ACCEPTABLE).body(body)
    }

    /**
     * 보안 방화벽(`StrictHttpFirewall`)이 거부한 요청 → **400**(TRIP-1473).
     *
     * 방화벽이 요청을 **읽는 순간** 검사하는 것 — 파라미터 이름(NUL·제어 문자), 헤더 이름·값의 제어 문자 등 — 은 그 값을
     * 읽는 곳에서 던져진다. 컨트롤러 인자 해석처럼 디스패치 안이면 이리로 오고, 이 핸들러가 없으면 아래 `Exception` 갈래로
     * 떨어져 500 이었다(실측: `GET /regions?q%00x=a`). 보안 필터 안에서 읽다 걸리거나 필터 체인 입구에서 거부되는 경우
     * (경로의 `;`·`//`·`%25`·`..`, 허용되지 않은 HTTP 메서드)는 [requestRejectedBody] 를 쓰는 `SecurityConfig` 의 거부 핸들러가
     * 같은 봉투를 낸다. 이 예외 하나로는 무엇이 거부됐는지 갈리지 않는다.
     *
     * 예외 메시지에는 거부된 이름·값·경로가 **그대로** 실려 있다 — 응답에도 로그에도 싣지 않는다(SECURITY-15).
     */
    @ExceptionHandler(RequestRejectedException::class)
    fun handleRejected(ex: RequestRejectedException): ResponseEntity<ErrorResponse> {
        log.warn("방화벽이 요청을 거부했습니다(디스패치 중) — 사유 원문은 싣지 않습니다")
        return envelope(HttpStatus.BAD_REQUEST).body(requestRejectedBody())
    }

    /**
     * 미처리 예외 — 침묵 금지: 로깅 + 일반화 봉투(내부 정보 비노출).
     *
     * **앱이 먼저 끊은 연결은 예외다(TRIP-1722).** 응답을 쓰다 클라이언트가 사라지면(화면 이탈·검색어 변경으로 앱이 요청을
     * 취소) 여기로 오는데, 실패한 것은 서버가 아니고 봉투를 써 봐야 받을 상대가 없어 또 실패한다. 운영 14일(10/20~11/03)
     * '미처리 예외' ERROR 228건 중 227건이 이것이라 진짜 오류 1건이 묻혀 있었다. 그 요청은 게이트웨이 접근 로그에 499 로
     * 남으므로 침묵이 아니다(ADR-0011) — 여기서는 DEBUG 한 줄만 남기고 아무것도 쓰지 않는다(null = 처리 끝, 본문 없음).
     */
    @ExceptionHandler(Exception::class)
    fun handleUnexpected(ex: Exception): ResponseEntity<ErrorResponse>? {
        if (isClientGone(ex)) {
            log.debug("클라이언트가 응답 전에 연결을 끊었습니다: {}", ex.toString())
            return null
        }
        log.error("미처리 예외", ex)
        val body = ErrorResponse(
            ErrorResponse.Body(ErrorCode.INTERNAL.name, "내부 오류가 발생했습니다.", traceId(), null),
        )
        return envelope(HttpStatus.INTERNAL_SERVER_ERROR).body(body)
    }

    /**
     * 소셜 이메일 충돌(409)에 한해 기존 제공자를 계약 필드로 꺼낸다(TRIP-211 · BR-U0-04 · INV-A3).
     *
     * [ConflictDetected.current] 는 `Any?` 라 호출자마다 타입이 다르다(계정 상태 enum·provider 목록 등).
     * 그래서 일반 필드로 노출하지 않고 **이 errorCode 에서만** 꺼낸다 — free-form object 가 되면
     * openapi 계약이 계약 노릇을 못 한다. 세 번째 도메인이 같은 구조를 요구하면 그때 일반화한다.
     *
     * 한 계정에 social_identity 가 둘 이상일 수 있으나(구글 가입 후 카카오 연결) 프론트 문구가 단수
     * 전제라 **대표 1개**(가장 먼저 연결된 것)만 준다. 복수 나열은 message 가 이미 담는다.
     */
    private fun existingProvider(ex: DomainException): String? {
        if (ex !is ConflictDetected || ex.errorCode != ErrorCode.SOCIAL_EMAIL_CONFLICT) return null
        return (ex.current as? List<*>)?.firstOrNull()?.toString()?.lowercase()
    }

    /**
     * 생성 동시 실행 충돌(409)에 한해 진행 중인 여행을 계약 필드로 꺼낸다(TRIP-403).
     *
     * [existingProvider] 와 같은 방식이다 — `current` 를 일반 필드로 노출하면 free-form object 가 되어
     * openapi 가 계약 노릇을 못 한다. 이것이 두 번째 사례라 아직 좁게 둔다.
     */
    private fun activeTripId(ex: DomainException): String? {
        if (ex !is ConflictDetected || ex.errorCode != ErrorCode.GENERATION_IN_PROGRESS) return null
        return (ex.current as? UUID)?.toString()
    }

    /**
     * 취소·대체된 생성 요청의 거절(409)에 한해 **진행 중인 새 세션**을 계약 필드로 꺼낸다(TRIP-1058).
     * [activeTripId] 와 같은 방식 — 코드별 좁은 노출. 새 요청이 없으면(cancel 만 된 경우) null.
     */
    private fun activeSessionId(ex: DomainException): String? {
        if (ex !is ConflictDetected || ex.errorCode != ErrorCode.GENERATION_SUPERSEDED) return null
        return (ex.current as? UUID)?.toString()
    }

    /**
     * 방문 기록 충돌(409) 두 코드에 한해 서버 쪽 상태를 계약 필드로 꺼낸다(TRIP-546).
     *
     * [existingProvider]·[activeTripId] 와 같은 방식이다. 세 번째 사례라 일반화를 고민했으나,
     * 일반화의 실체가 free-form object 여서 그만뒀다 — 자세한 근거는 [ErrorResponse.Body.visitCheckId].
     */
    private fun visitConflict(ex: DomainException): VisitConflictState? {
        if (ex !is ConflictDetected) return null
        if (ex.errorCode != ErrorCode.VISIT_ALREADY_RECORDED && ex.errorCode != ErrorCode.VISIT_CONFLICT) return null
        return ex.current as? VisitConflictState
    }

    private fun traceId(): String? = MDC.get(CorrelationIdFilter.MDC_KEY)

    /**
     * 봉투는 요청의 `Accept` 와 무관하게 JSON 으로 쓴다 — Content-Type 을 미리 박으면 스프링이 협상을 건너뛴다.
     * 협상에 맡기면 `Accept: text/html` 요청의 봉투는 쓰기에 실패하고, 스프링 기본 처리가 아는 예외만 제 상태(HTML 본문)로,
     * 나머지(도메인 예외 전부)는 **500** 으로 나갔다(실측 2026-12-14: 없는 여행 조회 404 → 500).
     */
    private fun envelope(status: HttpStatus): ResponseEntity.BodyBuilder =
        ResponseEntity.status(status).contentType(MediaType.APPLICATION_JSON)

    /**
     * 응답 쓰기 쪽 예외만 끊김으로 본다 — 스프링의 `AsyncRequestNotUsableException` 과 Tomcat 의 `ClientAbortException`
     * (원인 체인 어디든). 스프링의 `DisconnectedClientHelper` 는 `EOFException` 이나 "broken pipe"·"connection reset by peer"
     * 문구까지 끊김으로 보는데, 그건 DB·외부 소켓의 실패일 수도 있어 진짜 오류를 숨긴다 — 그래서 쓰지 않는다.
     */
    private fun isClientGone(ex: Throwable): Boolean =
        generateSequence(ex) { it.cause?.takeIf { c -> c !== it } }
            .take(MAX_CAUSE_DEPTH)
            .any { it is AsyncRequestNotUsableException || it.javaClass.simpleName == "ClientAbortException" }

    private companion object {
        /** 원인 체인 순환 방어. 실측 체인은 2~3단이다. */
        const val MAX_CAUSE_DEPTH = 16
    }
}

/** 방화벽 거부의 봉투 — 디스패치 안(위 핸들러)과 필터 체인(`SecurityConfig`) 두 곳이 같은 모양을 내도록 한 벌만 둔다. */
fun requestRejectedBody(): ErrorResponse = ErrorResponse(
    ErrorResponse.Body(
        ErrorCode.VALIDATION_ERROR.name, "허용되지 않는 형식의 요청입니다.", MDC.get(CorrelationIdFilter.MDC_KEY), null,
    ),
)
