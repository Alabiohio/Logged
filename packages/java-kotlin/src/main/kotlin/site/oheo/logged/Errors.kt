package site.oheo.logged

open class LoggedSdkException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)

class ValidationException(
    message: String,
    val code: String = "INVALID_EVENT",
    val field: String? = null
) : LoggedSdkException(message)

class QueueFullException(message: String) : LoggedSdkException(message)

class ClientClosedException : LoggedSdkException("Logged client is closed.")

class DeliveryException(message: String, cause: Throwable? = null) : LoggedSdkException(message, cause)

class ProtocolException(message: String) : LoggedSdkException("Invalid response from Logged: $message")

class ApiException(
    val status: Int,
    val code: String?,
    val apiMessage: String,
    val retryable: Boolean,
    val droppedEvents: List<Map<String, Any?>> = emptyList(),
    val requestId: String? = null
) : LoggedSdkException(
    if (code.isNullOrEmpty()) "Logged API returned HTTP $status: $apiMessage"
    else "Logged API returned HTTP $status ($code): $apiMessage"
)

data class RejectedEvent(
    val index: Int,
    val code: String?,
    val message: String?,
    val requestId: String?
)

class PartialBatchException(val rejectedEvents: List<RejectedEvent>) :
    LoggedSdkException("Logged rejected ${rejectedEvents.size} event(s) from a partially accepted batch.")
