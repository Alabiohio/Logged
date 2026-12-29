package site.oheo.logged

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class LoggedClientTest {
    private fun config(baseUrl: String = "http://127.0.0.1:1") =
        LoggedClient.Config.builder()
            .baseUrl(baseUrl)
            .autoFlush(false)
            .retryBaseDelay(Duration.ZERO)
            .retryMaxDelay(Duration.ZERO)
            .build()

    private fun fixture(path: String): Any? =
        Json.decode(Files.readString(Path.of("..", "..", "conformance", "v2", path)))

    private fun event(message: String = "hello") = mapOf("level" to "info", "message" to message)

    private fun response(exchange: com.sun.net.httpserver.HttpExchange, status: Int, body: String) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        exchange.sendResponseHeaders(status, bytes.size.toLong())
        exchange.responseBody.use { it.write(bytes) }
    }

    private fun server(handler: (com.sun.net.httpserver.HttpExchange) -> Unit): HttpServer =
        HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange -> handler(exchange) }
            start()
        }

    @Test
    fun `all shared conformance fixtures are checked`() {
        val server = server { exchange ->
            val payload = Json.decode(exchange.requestBody.readBytes().toString(Charsets.UTF_8)) as Map<*, *>
            val accepted = (payload["events"] as List<*>).size
            response(exchange, 202, """{"success":true,"accepted":$accepted,"queued":$accepted,"rejected":0,"rejectedEvents":[]}""")
        }
        try {
            val client = LoggedClient("test-key", config("http://127.0.0.1:${server.address.port}"))
            val single = fixture("valid/single-event.json") as Map<String, Any?>
            client.logEvent(single)

            val batch = fixture("valid/batch.json") as Map<String, Any?>
            @Suppress("UNCHECKED_CAST")
            (batch["events"] as List<Map<String, Any?>>).forEach(client::logEvent)
            assertEquals(3, client.bufferedCount)

            val partial = fixture("invalid/partial-batch.json") as Map<String, Any?>
            @Suppress("UNCHECKED_CAST")
            val partialEvents = partial["events"] as List<Map<String, Any?>>
            client.logEvent(partialEvents.first())
            assertEquals("INVALID_LOG_LEVEL", assertFailsWith<ValidationException> {
                client.logEvent(partialEvents.last())
            }.code)

            val invalidTimestamp = fixture("invalid/invalid-timestamp.json") as Map<String, Any?>
            assertEquals("INVALID_TIMESTAMP", assertFailsWith<ValidationException> {
                client.logEvent(invalidTimestamp)
            }.code)
            client.close()
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `batch envelope headers and custom path prefix match the API`() {
        var count = 0
        val server = server { exchange ->
            count++
            assertEquals("/prefix/api/v2/logs", exchange.requestURI.path)
            assertEquals("Bearer test-key", exchange.requestHeaders.getFirst("Authorization"))
            assertEquals("application/json", exchange.requestHeaders.getFirst("Content-Type"))
            assertEquals("logged-sdk-java-kotlin", exchange.requestHeaders.getFirst("X-Logged-SDK"))
            assertEquals(LoggedClient.VERSION, exchange.requestHeaders.getFirst("X-Logged-SDK-Version"))
            assertTrue(!exchange.requestHeaders.getFirst("Idempotency-Key").isNullOrBlank())
            val payload = Json.decode(exchange.requestBody.readBytes().toString(Charsets.UTF_8)) as Map<*, *>
            val events = payload["events"] as List<*>
            assertEquals(2, events.size)
            response(exchange, 202, """{"success":true,"accepted":2,"queued":2,"rejected":0,"rejectedEvents":[]}""")
        }
        try {
            val client = LoggedClient(
                "test-key",
                LoggedClient.Config.builder().baseUrl("http://127.0.0.1:${server.address.port}/prefix/").autoFlush(false).batchSize(2).build()
            )
            client.info("first")
            client.info("second")
            assertEquals(1, count)
            assertEquals(0, client.bufferedCount)
            client.close()
            assertFailsWith<ClientClosedException> { client.info("closed") }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `event count and configured UTF-8 request byte limits split batches`() {
        val batchSizes = ArrayList<Int>()
        val bodySizes = ArrayList<Int>()
        val server = server { exchange ->
            val body = exchange.requestBody.readBytes()
            bodySizes.add(body.size)
            val payload = Json.decode(body.toString(Charsets.UTF_8)) as Map<*, *>
            val size = (payload["events"] as List<*>).size
            batchSizes.add(size)
            response(exchange, 202, """{"success":true,"accepted":$size,"queued":$size,"rejected":0,"rejectedEvents":[]}""")
        }
        try {
            val maxCountClient = LoggedClient(
                "test-key",
                LoggedClient.Config.builder().baseUrl("http://127.0.0.1:${server.address.port}")
                    .autoFlush(false).build()
            )
            repeat(101) { maxCountClient.logEvent(event("event-$it")) }
            assertEquals(listOf(100), batchSizes)
            maxCountClient.close()
            assertEquals(listOf(100, 1), batchSizes)

            batchSizes.clear()
            bodySizes.clear()
            val byteLimitedClient = LoggedClient(
                "test-key",
                LoggedClient.Config.builder().baseUrl("http://127.0.0.1:${server.address.port}")
                    .autoFlush(false).batchSize(100).maxBatchBytes(300).build()
            )
            byteLimitedClient.logEvent(event("🙂".repeat(30)))
            byteLimitedClient.logEvent(event("🙃".repeat(30)))
            assertEquals(listOf(1), batchSizes)
            byteLimitedClient.flush()
            assertEquals(listOf(1, 1), batchSizes)
            assertTrue(bodySizes.all { it <= 300 })
            byteLimitedClient.close()

            assertFailsWith<IllegalArgumentException> {
                LoggedClient.Config.builder().maxBatchBytes(LoggedClient.MAX_REQUEST_BYTES + 1).build()
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `retry reuses identical body and idempotency key`() {
        val attempts = AtomicInteger()
        var originalBody = ""
        var originalKey = ""
        val server = server { exchange ->
            val body = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
            val key = exchange.requestHeaders.getFirst("Idempotency-Key")
            if (attempts.incrementAndGet() == 1) {
                originalBody = body
                originalKey = key
                exchange.responseHeaders.add("Retry-After", "0")
                response(exchange, 503, """{"success":false,"error":{"code":"UNAVAILABLE","message":"retry"}}""")
            } else {
                assertEquals(originalBody, body)
                assertEquals(originalKey, key)
                response(exchange, 202, """{"success":true,"accepted":1,"queued":1,"rejected":0,"rejectedEvents":[]}""")
            }
        }
        try {
            val client = LoggedClient(
                "test-key",
                LoggedClient.Config.builder().baseUrl("http://127.0.0.1:${server.address.port}")
                    .autoFlush(false).maxRetries(1).retryBaseDelay(Duration.ZERO).retryMaxDelay(Duration.ZERO).build()
            )
            client.logEvent(event())
            client.flush()
            assertEquals(2, attempts.get())
            assertEquals(0, client.bufferedCount)
            client.close()
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `queue full is visible and does not discard queued events`() {
        val config = LoggedClient.Config.builder()
            .baseUrl("http://127.0.0.1:1")
            .autoFlush(false)
            .batchSize(2)
            .maxQueueSize(1)
            .build()
        val client = LoggedClient("test-key", config)
        client.logEvent(event())
        assertFailsWith<QueueFullException> { client.logEvent(event("second")) }
        assertEquals(1, client.bufferedCount)
    }

    @Test
    fun `partial rejection acknowledges batch and reports rejected indexes`() {
        val server = server { exchange ->
            response(
                exchange,
                202,
                """{"success":true,"accepted":1,"queued":1,"rejected":1,"rejectedEvents":[{"index":1,"error":{"code":"INVALID_LOG_LEVEL","message":"bad event"}}]}"""
            )
        }
        try {
            val config = LoggedClient.Config.builder()
                .baseUrl("http://127.0.0.1:${server.address.port}")
                .autoFlush(false)
                .batchSize(2)
                .build()
            val client = LoggedClient("test-key", config)
            client.logEvent(event("one"))
            client.logEvent(event("two"))
            val error = assertFailsWith<PartialBatchException> { client.flush() }
            assertEquals(1, error.rejectedEvents.size)
            assertEquals(1, error.rejectedEvents.single().index)
            assertEquals(0, client.bufferedCount)
            client.close()
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `fractional response counts are rejected without acknowledging the batch`() {
        val attempts = AtomicInteger()
        val server = server { exchange ->
            val body = if (attempts.incrementAndGet() == 1) {
                """{"success":true,"accepted":1.5,"queued":1,"rejected":0,"rejectedEvents":[]}"""
            } else {
                """{"success":true,"accepted":1,"queued":1,"rejected":0,"rejectedEvents":[]}"""
            }
            response(exchange, 202, body)
        }
        try {
            val client = LoggedClient("test-key", config("http://127.0.0.1:${server.address.port}"))
            client.logEvent(event())
            assertFailsWith<ProtocolException> { client.flush() }
            assertEquals(1, client.bufferedCount)
            client.flush()
            assertEquals(0, client.bufferedCount)
            client.close()
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `redirect is not followed and API key is not forwarded`() {
        val destinationRequests = AtomicInteger()
        val destination = server {
            destinationRequests.incrementAndGet()
            response(it, 202, """{"success":true,"accepted":1,"queued":1,"rejected":0,"rejectedEvents":[]}""")
        }
        val source = server {
            it.responseHeaders.add("Location", "http://127.0.0.1:${destination.address.port}/steal")
            response(it, 307, "")
        }
        try {
            val client = LoggedClient("secret-api-key", config("http://127.0.0.1:${source.address.port}"))
            client.logEvent(event())
            val error = assertFailsWith<ApiException> { client.flush() }
            assertEquals(307, error.status)
            assertEquals(0, destinationRequests.get())
            assertEquals(0, client.bufferedCount)
            assertEquals(1, error.droppedEvents.size)
            client.close()
        } finally {
            source.stop(0)
            destination.stop(0)
        }
    }

    @Test
    fun `validation normalizes timestamps generates ids and redacts secrets`() {
        var receivedEvents: List<*> = emptyList<Any?>()
        val server = server { exchange ->
            val payload = Json.decode(exchange.requestBody.readBytes().toString(Charsets.UTF_8)) as Map<*, *>
            receivedEvents = payload["events"] as List<*>
            val accepted = receivedEvents.size
            response(exchange, 202, """{"success":true,"accepted":$accepted,"queued":$accepted,"rejected":0,"rejectedEvents":[]}""")
        }
        try {
            val client = LoggedClient(
                "test-key",
                LoggedClient.Config.builder().baseUrl("http://127.0.0.1:${server.address.port}")
                    .autoFlush(false).environment("production").build()
            )
            client.logEvent(
                mapOf(
                    "level" to "error",
                    "message" to "access_token=secret-value",
                    "metadata" to mapOf("nested" to mapOf("password" to "hidden"))
                )
            )
            client.captureException(IllegalStateException("payment failed"))
            val tooLarge = assertFailsWith<ValidationException> {
                client.logEvent(mapOf("level" to "info", "message" to "🙂".repeat(2561)))
            }
            assertEquals("FIELD_TOO_LARGE", tooLarge.code)
            client.flush()
            val receivedEvent = receivedEvents.first() as Map<*, *>
            assertTrue((receivedEvent["eventId"] as? String).orEmpty().startsWith("evt_"))
            assertTrue((receivedEvent["timestamp"] as? String).orEmpty().matches(Regex(""".+\.\d{3}Z""")))
            assertEquals("production", receivedEvent["environment"])
            assertEquals("access_token=[REDACTED]", receivedEvent["message"])
            val metadata = receivedEvent["metadata"] as Map<*, *>
            assertEquals("[REDACTED]", ((metadata["nested"] as Map<*, *>)["password"]))
            val captured = receivedEvents[1] as Map<*, *>
            assertTrue((captured["stack"] as String).contains("IllegalStateException"))
            assertEquals("IllegalStateException", (captured["exception"] as Map<*, *>)["name"])
            client.close()
        } finally {
            server.stop(0)
        }
    }
}
