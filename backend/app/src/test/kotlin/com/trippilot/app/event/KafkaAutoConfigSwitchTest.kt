package com.trippilot.app.event

import io.kotest.core.spec.style.StringSpec
import io.kotest.matchers.shouldBe
import org.springframework.boot.SpringApplication
import org.springframework.boot.context.properties.bind.Bindable
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.mock.env.MockEnvironment

/**
 * 판정만 본다 — none 컨텍스트에 Kafka 빈이 0개인지는 OutboxRelayIT, Kafka 모드가 뜨는지는 KafkaOutboxIT 가 본다.
 */
class KafkaAutoConfigSwitchTest : StringSpec({

    fun excludes(vararg props: Pair<String, String>): List<String> {
        val env = MockEnvironment().apply { props.forEach { (k, v) -> setProperty(k, v) } }
        KafkaAutoConfigSwitch().postProcessEnvironment(env, SpringApplication())
        return Binder.get(env).bind("spring.autoconfigure.exclude", Bindable.listOf(String::class.java)).orElse(null).orEmpty()
    }

    val kafka = listOf(
        "org.springframework.boot.kafka.autoconfigure.KafkaAutoConfiguration",
        "org.springframework.boot.kafka.autoconfigure.metrics.KafkaMetricsAutoConfiguration",
    )

    "kafka 면 대소문자와 무관하게 아무것도 빼지 않는다 - @ConditionalOnProperty 와 판정이 같아야 Kafka 모드가 뜬다" {
        excludes("trippilot.outbox.broker" to "kafka") shouldBe emptyList()
        excludes("trippilot.outbox.broker" to "KAFKA") shouldBe emptyList()
    }

    "none 이거나 값이 없으면 두 자동 구성을 뺀다" {
        excludes("trippilot.outbox.broker" to "none") shouldBe kafka
        excludes() shouldBe kafka
    }

    "이미 있는 제외 목록은 살린다" {
        excludes("trippilot.outbox.broker" to "none", "spring.autoconfigure.exclude" to "a.B,c.D") shouldBe listOf("a.B", "c.D") + kafka
    }
})
