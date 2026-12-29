package site.oheo.logged

import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.min
import kotlin.random.Random

class LoggedClient @JvmOverloads constructor(
    apiKey: String,
    private val config: Config = Config.builder().build()
) : AutoCloseable {
    class Config private constructor(
        val baseUrl: String,
        val environment: String?,
        val timeout: Duration,
        val batchSize: Int,
        val maxBatchBytes: Int,
        val maxQueueSize: Int,
        val flushInterval: Duration,
        val autoFlush: Boolean,
        val maxRetries: Int,
        val retryBaseDelay: Duration,
        val retryMaxDelay: Duration,
        val onError: ((Throwable) -> Unit)?
    ) {
        class Builder {
            var baseUrl: String = LoggedClient.DEFAULT_BASE_URL
            var environment: String? = null
            var timeout: Duration = Duration.ofSeconds(10)
            var batchSize: Int = LoggedClient.MAX_EVENTS
            var maxBatchBytes: Int = LoggedClient.MAX_REQUEST_BYTES
            var maxQueueSize: Int = 1_000
            var flushInterval: Duration = Duration.ofMillis(100)
            var autoFlush: Boolean = true
            var maxRetries: Int = 3
            var retryBaseDelay: Duration = Duration.ofMillis(250)
            var retryMaxDelay: Duration = Duration.ofSeconds(5)
            var onError: ((Throwable) -> Unit)? = null

            fun baseUrl(value: String) = apply { baseUrl = value }
            fun environment(value: String?) = apply { environment = value }
            fun timeout(value: Duration) = apply { timeout = value }
            fun batchSize(value: Int) = apply { batchSize = value }
            fun maxBatchBytes(value: Int) = apply { maxBatchBytes = value }
            fun maxQueueSize(value: Int) = apply { maxQueueSize = value }
            fun flushInterval(value: Duration) = apply { flushInterval = value }
            fun autoFlush(value: Boolean) = apply { autoFlush = value }
            fun maxRetries(value: Int) = apply { maxRetries = value }
            fun retryBaseDelay(value: Duration) = apply { retryBaseDelay = value }
            fun retryMaxDelay(value: Duration) = apply { retryMaxDelay = value }
            fun onError(value: ((Throwable) -> Unit)?) = apply { onError = value }

            fun build(): Config {
                require(environment == null || environment in ENVIRONMENTS) {
                    "environment must be development, staging, or production."
                }
                require(!timeout.isZero && !timeout.isNegative) { "timeout must be greater than zero." }
                require(batchSize in 1..LoggedClient.MAX_EVENTS) {
                    "batchSize must be between 1 and ${LoggedClient.MAX_EVENTS}."
                }
                require(maxBatchBytes in 1..LoggedClient.MAX_REQUEST_BYTES) {
                    "maxBatchBytes must be between 1 and ${LoggedClient.MAX_REQUEST_BYTES}."
                }
                require(maxQueueSize > 0) { "maxQueueSize must be positive." }
                require(!flushInterval.isNegative) { "flushInterval must not be negative." }
                require(maxRetries in 0..10) { "maxRetries must be between 0 and 10." }
                require(!retryBaseDelay.isNegative && !retryMaxDelay.isNegative) {
                    "Retry delays must not be negative."
                }
                LoggedClient.validateBaseUrl(baseUrl)
                return Config(
                    baseUrl, environment, timeout, batchSize, maxBatchBytes, maxQueueSize,
                    flushInterval, autoFlush, maxRetries, retryBaseDelay, retryMaxDelay, onError
                )
            }
        }

        companion object {
            @JvmStatic fun builder(): Builder = Builder()
        }
    }

    private data class PendingBatch(val body: ByteArray, val key: String, val events: List<Map<String, Any?>>)

    private val apiKey: String
    private val endpoint: URI
    private val httpClient: HttpClient
    private val lock = ReentrantLock()
    private val flushLock = ReentrantLock()
    private val queue = ArrayList<Map<String, Any?>>()
    private var pending: PendingBatch? = null
    private var timer: java.util.concurrent.ScheduledFuture<*>? = null
    private var closing = false
    private var closed = false
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "logged-sdk-flush").apply { isDaemon = true }
    }

    init {
        require(apiKey.isNotBlank()) { "apiKey must not be empty." }
        require(!apiKey.contains('\r') && !apiKey.contains('\n')) { "apiKey must not contain line breaks." }
        endpoint = endpointUri(config.baseUrl)
        httpClient = HttpClient.newBuilder()
            .connectTimeout(config.timeout)
            .followRedirects(HttpClient.Redirect.NEVER)
            .build()
        this.apiKey = apiKey
    }

    val bufferedCount: Int
        get() = lock.withLock { queue.size }

    fun logEvent(event: Map<String, Any?>) {
        val normalized = normalizeEvent(event, config.environment)
        val singleBody = serializeBatch(listOf(normalized))
        if (singleBody.size > config.maxBatchBytes) {
            throw ValidationException(
                "Event exceeds the ${config.maxBatchBytes} byte batch request limit.",
                "REQUEST_TOO_LARGE"
            )
        }
        val shouldFlush = lock.withLock {
            ensureOpen()
            if (queue.size >= config.maxQueueSize) {
                throw QueueFullException(
                    "Local event queue is full (${config.maxQueueSize}); flush the client before adding more events."
                )
            }
            queue.add(normalized)
            if (shouldFlushLocked()) {
                cancelTimerLocked()
                true
            } else {
                scheduleTimerLocked()
                false
            }
        }
        if (shouldFlush) flush()
    }

    fun log(level: String, message: String, fields: Map<String, Any?> = emptyMap()) =
        logEvent(event(level, message, fields))

    fun debug(message: String, fields: Map<String, Any?> = emptyMap()) = log("debug", message, fields)
    fun info(message: String, fields: Map<String, Any?> = emptyMap()) = log("info", message, fields)
    fun success(message: String, fields: Map<String, Any?> = emptyMap()) = log("success", message, fields)
    fun warn(message: String, fields: Map<String, Any?> = emptyMap()) = log("warn", message, fields)
    fun error(message: String, fields: Map<String, Any?> = emptyMap()) = log("error", message, fields)

    fun captureException(error: Throwable, fields: Map<String, Any?> = emptyMap()) {
        val stack = error.stackTraceToString()
        val payload = LinkedHashMap<String, Any?>()
        payload["level"] = "error"
        payload["message"] = error.message ?: error.javaClass.simpleName
        payload["stack"] = stack
        payload["exception"] = linkedMapOf(
            "name" to error.javaClass.name,
            "message" to error.message,
            "stack" to stack
        )
        payload.putAll(fields)
        logEvent(payload)
    }

    fun flush() {
        lock.withLock {
            ensureOpen()
            cancelTimerLocked()
        }
        drain(allowClosing = false)
    }

    override fun close() {
        val beginClose = lock.withLock {
            if (closed) return
            if (closing) throw LoggedSdkException("Logged client is already closing.")
            closing = true
            cancelTimerLocked()
            true
        }
        if (!beginClose) return
        try {
            drain(allowClosing = true)
            lock.withLock {
                closed = true
                closing = false
            }
            scheduler.shutdown()
        } catch (error: Throwable) {
            lock.withLock {
                closing = false
                if (queue.isNotEmpty()) scheduleTimerLocked()
            }
            throw error
        }
    }

    private fun event(level: String, message: String, fields: Map<String, Any?>): Map<String, Any?> =
        LinkedHashMap<String, Any?>().apply {
            putAll(fields)
            put("level", level)
            put("message", message)
        }

    private fun ensureOpen() {
        if (closed || closing) throw ClientClosedException()
    }

    private fun scheduleTimerLocked() {
        if (!config.autoFlush || config.flushInterval.isZero || timer != null || queue.isEmpty() || closed || closing) return
        timer = scheduler.schedule({
            lock.withLock {
                timer = null
                if (closed || closing || queue.isEmpty()) return@withLock
            }
            try {
                flush()
            } catch (error: Throwable) {
                try {
                    config.onError?.invoke(error) ?: System.err.println("logged-sdk: background flush failed: $error")
                } catch (_: Throwable) {
                    // A user callback must not kill the scheduler thread.
                }
            }
        }, config.flushInterval.toNanos(), TimeUnit.NANOSECONDS)
    }

    private fun cancelTimerLocked() {
        timer?.cancel(false)
        timer = null
    }

    private fun shouldFlushLocked(): Boolean {
        if (queue.size >= config.batchSize) return true
        val selected = batchEventsLocked()
        if (selected.isEmpty()) return false
        if (selected.size < queue.size) return true
        return serializeBatch(selected).size >= config.maxBatchBytes
    }

    private fun batchEventsLocked(): List<Map<String, Any?>> {
        val selected = ArrayList<Map<String, Any?>>()
        for (event in queue) {
            if (selected.size >= config.batchSize) break
            val candidate = selected + event
            if (serializeBatch(candidate).size > config.maxBatchBytes) break
            selected.add(event)
        }
        return selected
    }

    private fun newBatchLocked(): PendingBatch {
        val events = batchEventsLocked()
        if (events.isEmpty()) throw ValidationException(
            "Buffered event cannot fit within the configured request size.",
            "REQUEST_TOO_LARGE"
        )
        return PendingBatch(serializeBatch(events), "jv_${UUID.randomUUID().toString().replace("-", "")}", events)
    }

    private fun drain(allowClosing: Boolean) {
        flushLock.withLock {
            val rejected = ArrayList<RejectedEvent>()
            while (true) {
                val batch = lock.withLock {
                    if (closed || (closing && !allowClosing)) throw ClientClosedException()
                    if (queue.isEmpty()) null
                    else {
                        if (pending == null) pending = newBatchLocked()
                        pending
                    }
                } ?: run {
                    if (rejected.isNotEmpty()) throw PartialBatchException(rejected)
                    return
                }

                val response = try {
                    send(batch)
                } catch (error: ApiException) {
                    if (!error.retryable) {
                        lock.withLock {
                            val dropped = queue.take(batch.events.size)
                            pending = null
                            throw ApiException(
                                error.status, error.code, error.apiMessage,
                                false, dropped, error.requestId
                            )
                        }
                    }
                    throw error
                }
                lock.withLock {
                    repeat(batch.events.size) { if (queue.isNotEmpty()) queue.removeAt(0) }
                    pending = null
                }
                rejected.addAll(response.rejected)
            }
        }
    }

    private data class BatchResponse(val rejected: List<RejectedEvent>)

    private fun send(batch: PendingBatch): BatchResponse {
        for (attempt in 0..config.maxRetries) {
            val request = HttpRequest.newBuilder(endpoint)
                .timeout(config.timeout)
                .header("Authorization", "Bearer $apiKey")
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .header("Idempotency-Key", batch.key)
                .header("X-Logged-SDK", "logged-sdk-java-kotlin")
                .header("X-Logged-SDK-Version", VERSION)
                .POST(HttpRequest.BodyPublishers.ofByteArray(batch.body))
                .build()
            val response: HttpResponse<ByteArray> = try {
                httpClient.send(request, HttpResponse.BodyHandlers.ofByteArray())
            } catch (error: InterruptedException) {
                Thread.currentThread().interrupt()
                throw DeliveryException("Interrupted while delivering batch.", error)
            } catch (error: Exception) {
                if (attempt >= config.maxRetries) {
                    throw DeliveryException("Unable to deliver batch after ${attempt + 1} attempt(s).", error)
                }
                sleep(backoff(attempt, null))
                continue
            }
            val responseBody = response.body()
            if (response.statusCode() in 200..299) return parseSuccess(responseBody, batch.events.size)
            val status = response.statusCode()
            val apiError = parseApiError(status, responseBody)
            if (status !in RETRYABLE_STATUSES) throw apiError
            if (attempt >= config.maxRetries) throw apiError
            sleep(backoff(attempt, response.headers().firstValue("Retry-After").orElse(null)))
        }
        throw DeliveryException("Unable to deliver batch after exhausting retries.")
    }

    private fun parseSuccess(body: ByteArray, expectedCount: Int): BatchResponse {
        val payload = try {
            Json.decode(decodeUtf8(body)) as? Map<*, *>
                ?: throw IllegalArgumentException("Response must be an object.")
        } catch (error: Exception) {
            throw ProtocolException("successful HTTP response is not valid JSON.")
        }
        if (payload["success"] != true) throw ProtocolException("successful HTTP response is not a valid v2 response.")
        val accepted = payload["accepted"] as? Long
        val queued = payload["queued"] as? Long
        val rejectedCount = payload["rejected"] as? Long
        val rejectedItems = payload["rejectedEvents"] as? List<*>
        if (accepted == null || queued == null || rejectedCount == null || rejectedItems == null ||
            accepted !in 0..expectedCount.toLong() || queued !in 0..accepted ||
            rejectedCount != rejectedItems.size.toLong() || accepted + rejectedCount != expectedCount.toLong()
        ) {
            throw ProtocolException("event counts do not match the submitted batch.")
        }
        val rejectedIndexes = HashSet<Int>()
        val rejected = rejectedItems.map { item ->
            val value = item as? Map<*, *> ?: throw ProtocolException("rejected event is not an object.")
            val indexValue = value["index"] as? Long
                ?: throw ProtocolException("rejected event has no integer index.")
            if (indexValue !in 0 until expectedCount.toLong()) {
                throw ProtocolException("rejected event index is outside the submitted batch.")
            }
            val index = indexValue.toInt()
            if (!rejectedIndexes.add(index)) {
                throw ProtocolException("rejected event indexes must be unique.")
            }
            val error = value["error"] as? Map<*, *>
                ?: throw ProtocolException("rejected event has no error.")
            val code = error["code"] as? String
            val message = error["message"] as? String
            if (code.isNullOrEmpty() || message.isNullOrEmpty()) {
                throw ProtocolException("rejected event error must include code and message.")
            }
            RejectedEvent(
                index,
                code,
                message,
                error["requestId"] as? String
            )
        }
        return BatchResponse(rejected)
    }

    private fun parseApiError(status: Int, bytes: ByteArray): ApiException {
        val payload = try { Json.decode(decodeUtf8(bytes)) as? Map<*, *> } catch (_: Exception) { null }
        val error = payload?.get("error") as? Map<*, *>
        val message = error?.get("message") as? String ?: "request failed with HTTP $status"
        return ApiException(
            status,
            error?.get("code") as? String,
            message,
            status in RETRYABLE_STATUSES,
            requestId = error?.get("requestId") as? String
        )
    }

    private fun decodeUtf8(bytes: ByteArray): String =
        Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()

    private fun backoff(attempt: Int, retryAfter: String?): Duration {
        if (!retryAfter.isNullOrBlank()) {
            val seconds = retryAfter.toDoubleOrNull()
            val requested = if (seconds != null && seconds.isFinite()) {
                Duration.ofNanos((seconds.coerceAtLeast(0.0) * 1_000_000_000).toLong())
            } else {
                try {
                    val retryTime = try {
                        OffsetDateTime.parse(retryAfter, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant()
                    } catch (_: DateTimeParseException) {
                        Instant.parse(retryAfter)
                    }
                    Duration.between(Instant.now(), retryTime).coerceAtLeast(Duration.ZERO)
                } catch (_: Exception) { null }
            }
            if (requested != null) return minDuration(requested, config.retryMaxDelay)
        }
        val baseNanos = config.retryBaseDelay.toNanos()
        val capNanos = config.retryMaxDelay.toNanos()
        var exponential = baseNanos
        repeat(attempt) { exponential = if (exponential > capNanos / 2) capNanos else exponential * 2 }
        exponential = min(exponential, capNanos)
        val jitter = if (exponential == 0L) 0L else Random.nextLong(exponential / 4 + 1)
        return Duration.ofNanos(min(capNanos, exponential + jitter))
    }

    private fun sleep(duration: Duration) {
        if (duration.isZero) return
        try {
            TimeUnit.NANOSECONDS.sleep(duration.toNanos())
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            throw DeliveryException("Interrupted while waiting to retry batch.", error)
        }
    }

    companion object {
        const val DEFAULT_BASE_URL = "https://logged.oheo.site"
        const val VERSION = "0.1.0"
        const val MAX_EVENTS = 100
        const val MAX_REQUEST_BYTES = 256 * 1024
        private val ENVIRONMENTS = setOf("development", "staging", "production")
        private val RETRYABLE_STATUSES = setOf(408, 425, 429, 500, 502, 503, 504)

        private fun minDuration(first: Duration, second: Duration): Duration =
            if (first <= second) first else second

        internal fun validateBaseUrl(value: String) {
            val uri = try { URI(value) } catch (error: Exception) {
                throw IllegalArgumentException("baseUrl must be an absolute HTTP or HTTPS URL.", error)
            }
            require(uri.scheme in setOf("http", "https") && uri.host != null) {
                "baseUrl must be an absolute HTTP or HTTPS URL."
            }
            require(uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null) {
                "baseUrl must not contain credentials, query, or fragment."
            }
        }

        private fun endpointUri(baseUrl: String): URI {
            validateBaseUrl(baseUrl)
            val base = URI(baseUrl)
            val path = base.path.orEmpty().trimEnd('/') + "/api/v2/logs"
            return URI(base.scheme, null, base.host, base.port, path, null, null)
        }

        private fun serializeBatch(events: List<Map<String, Any?>>): ByteArray =
            Json.encode(linkedMapOf("events" to events)).toByteArray(Charsets.UTF_8)

        private fun normalizeEvent(input: Map<String, Any?>, configuredEnvironment: String?): Map<String, Any?> {
            val seen = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Any, Boolean>())
            val event = redactValue(input, seen) as? MutableMap<String, Any?>
                ?: throw ValidationException("Event must be a JSON object.")
            val level = event["level"] as? String
            if (level !in setOf("log", "debug", "info", "success", "warn", "error")) {
                throw ValidationException(
                    "Field 'level' must be one of log, debug, info, success, warn, or error.",
                    "INVALID_LOG_LEVEL", "level"
                )
            }
            val message = event["message"] as? String
            if (message.isNullOrEmpty()) {
                throw ValidationException("Field 'message' must be a non-empty string.", "INVALID_MESSAGE", "message")
            }
            checkString(message, "message", 10_240, true)
            if (event.containsKey("eventId")) {
                val it = event["eventId"]
                if (it !is String || it.isEmpty() || utf8Length(it) > 128) {
                    throw ValidationException("Field 'eventId' must be a non-empty string of at most 128 UTF-8 bytes.", "INVALID_EVENT_ID", "eventId")
                }
            }
            val now = Instant.now()
            val timestamp = event["timestamp"]
            val normalizedTimestamp = if (timestamp == null && !event.containsKey("timestamp")) {
                now
            } else {
                if (timestamp !is String) {
                    throw ValidationException("Field 'timestamp' must be a valid ISO-8601 timestamp.", "INVALID_TIMESTAMP", "timestamp")
                }
                val parsed = try {
                    if (!TIMESTAMP_PATTERN.matches(timestamp)) throw DateTimeParseException("Invalid timestamp", timestamp, 0)
                    OffsetDateTime.parse(timestamp, DateTimeFormatter.ISO_OFFSET_DATE_TIME).toInstant()
                } catch (_: Exception) {
                    throw ValidationException("Field 'timestamp' must be a valid ISO-8601 timestamp.", "INVALID_TIMESTAMP", "timestamp")
                }
                if (parsed > now.plusSeconds(5 * 60)) {
                    throw ValidationException("Field 'timestamp' must be no more than 5 minutes in the future.", "INVALID_TIMESTAMP", "timestamp")
                }
                parsed
            }
            if (!event.containsKey("eventId")) {
                event["eventId"] = "evt_${UUID.randomUUID().toString().replace("-", "")}"
            }
            event["timestamp"] = MILLIS_UTC.format(normalizedTimestamp.atOffset(ZoneOffset.UTC))

            if (event["environment"] == null && configuredEnvironment != null) event["environment"] = configuredEnvironment
            val environment = event["environment"]
            if (environment != null && (environment !is String || environment !in ENVIRONMENTS)) {
                throw ValidationException("Field 'environment' must be development, staging, or production.", "INVALID_ENVIRONMENT", "environment")
            }
            if (event["source"] == null) event["source"] = "server"
            val limits = mapOf(
                "source" to 64, "url" to 2048, "pathname" to 2048, "stack" to 51200,
                "release" to 256, "serverName" to 256, "traceId" to 256, "spanId" to 256,
                "transaction" to 256
            )
            for ((field, max) in limits) {
                val value = event[field] ?: continue
                if (value !is String) throw ValidationException("Field '$field' must be a string.", "INVALID_FIELD", field)
                checkString(value, field, max)
            }
            val objectLimits = mapOf("metadata" to 51200, "tags" to 16384, "contexts" to 16384, "exception" to 51200)
            for ((field, max) in objectLimits) {
                val value = event[field] ?: continue
                if (value !is Map<*, *>) {
                    throw ValidationException("Field '$field' must be a JSON object.", "INVALID_FIELD", field)
                }
                val bytes = try { Json.encode(value).toByteArray(Charsets.UTF_8).size } catch (error: Exception) {
                    throw ValidationException("Field '$field' must be serializable as JSON.", "INVALID_FIELD", field)
                }
                if (bytes > max) throw ValidationException("Field '$field' exceeds the $max byte serialized UTF-8 limit.", "FIELD_TOO_LARGE", field)
            }
            try { Json.encode(event) } catch (error: Exception) {
                throw ValidationException("Event cannot be encoded as JSON.", "INVALID_EVENT")
            }
            return event
        }

        private fun checkString(value: String, field: String, limit: Int, nonEmpty: Boolean = false) {
            if ((nonEmpty && value.isEmpty()) || utf8Length(value) > limit) {
                val code = if (field == "eventId") "INVALID_EVENT_ID" else "FIELD_TOO_LARGE"
                throw ValidationException("Field '$field' exceeds its UTF-8 limit or is empty.", code, field)
            }
        }

        private fun utf8Length(value: String): Int {
            if (value.any { Character.isSurrogate(it) } && !isWellFormedUtf16(value)) {
                throw ValidationException("String contains invalid Unicode.", "INVALID_FIELD")
            }
            return value.toByteArray(Charsets.UTF_8).size
        }

        private fun isWellFormedUtf16(value: String): Boolean {
            var index = 0
            while (index < value.length) {
                val char = value[index]
                if (Character.isHighSurrogate(char)) {
                    if (index + 1 >= value.length || !Character.isLowSurrogate(value[index + 1])) return false
                    index++
                } else if (Character.isLowSurrogate(char)) return false
                index++
            }
            return true
        }

        private val TIMESTAMP_PATTERN = Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$""")
        private val MILLIS_UTC = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'")
        private val SENSITIVE_KEY = Regex("(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)")
        private val TOKEN_PATTERNS = listOf(
            Regex("""(authorization\s*:\s*)(bearer\s*)?([A-Za-z0-9._~+/\-]{4,})""", RegexOption.IGNORE_CASE),
            Regex("""\bBearer\s+[A-Za-z0-9._~+/\-]{4,}""", RegexOption.IGNORE_CASE),
            Regex("""((?:api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\s:=]+)([A-Za-z0-9._~+/\-]+(?:-[A-Za-z0-9._~+/\-]+)*)""", RegexOption.IGNORE_CASE)
        )

        private fun redactValue(value: Any?, seen: MutableSet<Any>): Any? {
            return when (value) {
                is String -> {
                    var output = TOKEN_PATTERNS[0].replace(value) { "${it.groupValues[1]}[REDACTED]" }
                    output = TOKEN_PATTERNS[1].replace(output, "[REDACTED]")
                    TOKEN_PATTERNS[2].replace(output) { "${it.groupValues[1]}[REDACTED]" }
                }
                is Throwable -> linkedMapOf(
                    "name" to value.javaClass.simpleName,
                    "message" to (redactValue(value.message ?: "", seen) as String),
                    "stack" to (redactValue(value.stackTraceToString(), seen) as String)
                )
                is Map<*, *> -> {
                    if (!seen.add(value)) return "[Circular]"
                    val output = LinkedHashMap<String, Any?>()
                    try {
                        for ((key, nested) in value) {
                            if (key !is String) throw ValidationException("Event keys must be strings.", "INVALID_FIELD")
                            val normalizedKey = key.lowercase().replace(Regex("[^a-z0-9]"), "")
                            output[key] = if (SENSITIVE_KEY.containsMatchIn(normalizedKey)) "[REDACTED]" else redactValue(nested, seen)
                        }
                    } finally {
                        seen.remove(value)
                    }
                    output
                }
                is Iterable<*> -> {
                    if (!seen.add(value)) return "[Circular]"
                    try { value.map { redactValue(it, seen) } } finally { seen.remove(value) }
                }
                is Array<*> -> {
                    if (!seen.add(value)) return "[Circular]"
                    try { value.map { redactValue(it, seen) } } finally { seen.remove(value) }
                }
                else -> value
            }
        }
    }
}
