using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Logged;

public sealed class LoggedClient : IAsyncDisposable, IDisposable
{
    private const int MaxRequestBytes = 256 * 1024;
    private static readonly HashSet<int> RetryableStatuses = [408, 425, 429, 500, 502, 503, 504];
    private readonly LoggedClientOptions _options;
    private readonly HttpClient _http;
    private readonly bool _ownsHttp;
    private readonly Uri _endpoint;
    private readonly object _gate = new();
    private readonly SemaphoreSlim _flushLock = new(1, 1);
    private readonly List<JsonObject> _queue = [];
    private PendingBatch? _pending;
    private CancellationTokenSource? _timerCancellation;
    private bool _closing;
    private bool _closed;

    public LoggedClient(LoggedClientOptions options, HttpMessageHandler? handler = null)
    {
        _options = ValidateOptions(options);
        _endpoint = BuildEndpoint(_options.BaseUrl);
        if (handler is null)
        {
            var safeHandler = new HttpClientHandler { AllowAutoRedirect = false };
            _http = new HttpClient(safeHandler, disposeHandler: true);
            _ownsHttp = true;
        }
        else
        {
            _http = new HttpClient(handler, disposeHandler: true);
            _ownsHttp = true;
        }
        _http.Timeout = _options.Timeout;
    }

    public int BufferedCount
    {
        get { lock (_gate) return _queue.Count; }
    }

    public Task LogAsync(LoggedEvent logEvent, CancellationToken cancellationToken = default) =>
        EnqueueAsync(logEvent, cancellationToken);

    public Task LogAsync(string level, string message, object? metadata = null, CancellationToken cancellationToken = default) =>
        EnqueueAsync(new LoggedEvent { Level = level, Message = message, Metadata = metadata }, cancellationToken);

    public Task DebugAsync(string message, object? metadata = null, CancellationToken cancellationToken = default) => LogAsync("debug", message, metadata, cancellationToken);
    public Task InfoAsync(string message, object? metadata = null, CancellationToken cancellationToken = default) => LogAsync("info", message, metadata, cancellationToken);
    public Task SuccessAsync(string message, object? metadata = null, CancellationToken cancellationToken = default) => LogAsync("success", message, metadata, cancellationToken);
    public Task WarnAsync(string message, object? metadata = null, CancellationToken cancellationToken = default) => LogAsync("warn", message, metadata, cancellationToken);
    public Task ErrorAsync(string message, object? metadata = null, CancellationToken cancellationToken = default) => LogAsync("error", message, metadata, cancellationToken);

    public Task CaptureExceptionAsync(Exception exception, object? metadata = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(exception);
        var stack = exception.ToString();
        return EnqueueAsync(new LoggedEvent
        {
            Level = "error",
            Message = exception.Message,
            Stack = stack,
            Exception = new Dictionary<string, object?>
            {
                ["name"] = exception.GetType().FullName ?? exception.GetType().Name,
                ["message"] = exception.Message,
                ["stack"] = stack
            },
            Metadata = metadata
        }, cancellationToken);
    }

    public async Task FlushAsync(CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            if (_closed || _closing) throw new LoggedClientClosedException();
            CancelTimerLocked();
        }
        await DrainAsync(allowClosing: false, cancellationToken).ConfigureAwait(false);
    }

    public async Task CloseAsync(CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            if (_closed) return;
            if (_closing) throw new LoggedClientClosedException();
            _closing = true;
            CancelTimerLocked();
        }

        try
        {
            await DrainAsync(allowClosing: true, cancellationToken).ConfigureAwait(false);
            lock (_gate)
            {
                _closed = true;
                _closing = false;
            }
            if (_ownsHttp) _http.Dispose();
        }
        catch
        {
            lock (_gate)
            {
                _closing = false;
                if (_queue.Count > 0) ScheduleTimerLocked();
            }
            throw;
        }
    }

    public void Dispose()
    {
        CloseAsync().GetAwaiter().GetResult();
        _flushLock.Dispose();
        _timerCancellation?.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        await CloseAsync().ConfigureAwait(false);
        _flushLock.Dispose();
        _timerCancellation?.Dispose();
    }

    private async Task EnqueueAsync(LoggedEvent logEvent, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var normalized = LoggedEventNormalizer.Normalize(logEvent, _options.Environment);
        if (LoggedEventNormalizer.SerializeBatch([normalized]).Length > _options.MaxBatchBytes)
            throw new LoggedValidationException("REQUEST_TOO_LARGE", $"Event exceeds the {_options.MaxBatchBytes} byte batch request limit.");

        bool flushNow;
        lock (_gate)
        {
            if (_closed || _closing) throw new LoggedClientClosedException();
            if (_queue.Count >= _options.MaxQueueSize) throw new LoggedQueueFullException(_options.MaxQueueSize);
            _queue.Add(normalized);
            flushNow = ShouldFlushLocked();
            if (flushNow) CancelTimerLocked();
            else ScheduleTimerLocked();
        }
        if (flushNow) await DrainAsync(allowClosing: false, cancellationToken).ConfigureAwait(false);
    }

    private bool ShouldFlushLocked()
    {
        if (_queue.Count >= _options.BatchSize) return true;
        var selected = SelectBatchLocked();
        if (selected.Count < _queue.Count) return true;
        return selected.Count > 0 &&
            LoggedEventNormalizer.SerializeBatch(selected).Length >= _options.MaxBatchBytes;
    }

    private List<JsonObject> SelectBatchLocked()
    {
        var selected = new List<JsonObject>(Math.Min(_options.BatchSize, _queue.Count));
        foreach (var item in _queue)
        {
            if (selected.Count >= _options.BatchSize) break;
            selected.Add(item);
            if (LoggedEventNormalizer.SerializeBatch(selected).Length > _options.MaxBatchBytes)
            {
                selected.RemoveAt(selected.Count - 1);
                break;
            }
        }
        return selected;
    }

    private async Task DrainAsync(bool allowClosing, CancellationToken cancellationToken)
    {
        await _flushLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var allRejected = new List<RejectedEvent>();
            while (true)
            {
                PendingBatch? batch;
                lock (_gate)
                {
                    if (_closed || (_closing && !allowClosing)) throw new LoggedClientClosedException();
                    if (_queue.Count == 0)
                    {
                        if (_timerCancellation is null && !_closing) ScheduleTimerLocked();
                        batch = null;
                    }
                    else
                    {
                        _pending ??= CreatePendingLocked();
                        batch = _pending;
                    }
                }

                if (batch is null)
                {
                    if (allRejected.Count > 0) throw new LoggedPartialBatchException(allRejected);
                    return;
                }

                LoggedResponse response;
                try
                {
                    response = await SendBatchAsync(batch, cancellationToken).ConfigureAwait(false);
                }
                catch (LoggedApiException exception) when (!exception.Retryable)
                {
                    LoggedApiException reportedException;
                    lock (_gate)
                    {
                        reportedException = new LoggedApiException(
                            exception.StatusCode, exception.Code, exception.ApiMessage, false, batch.Events.Select(ToPublicEvent).ToArray());
                        AcknowledgeLocked(batch.Events.Count);
                        if (_queue.Count > 0 && !allowClosing) ScheduleTimerLocked();
                    }
                    throw reportedException;
                }

                ValidateResponse(response, batch.Events.Count);
                lock (_gate) AcknowledgeLocked(batch.Events.Count);
                allRejected.AddRange(response.RejectedEvents);
            }
        }
        finally
        {
            _flushLock.Release();
        }
    }

    private PendingBatch CreatePendingLocked()
    {
        var events = SelectBatchLocked();
        if (events.Count == 0)
            throw new LoggedValidationException("REQUEST_TOO_LARGE", "A buffered event cannot fit within the request size limit.");
        var bytes = LoggedEventNormalizer.SerializeBatch(events);
        return new PendingBatch(bytes, "req_" + Guid.NewGuid().ToString("N"), events.ToArray());
    }

    private async Task<LoggedResponse> SendBatchAsync(PendingBatch batch, CancellationToken cancellationToken)
    {
        for (var attempt = 0; attempt <= _options.MaxRetries; attempt++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, _endpoint);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _options.ApiKey);
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            request.Headers.TryAddWithoutValidation("Idempotency-Key", batch.IdempotencyKey);
            request.Headers.TryAddWithoutValidation("X-Logged-SDK", "logged-sdk-dotnet");
            request.Headers.TryAddWithoutValidation("X-Logged-SDK-Version", "0.1.0");
            request.Content = new ByteArrayContent(batch.Body);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");

            HttpResponseMessage response;
            try
            {
                response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is HttpRequestException ||
                                              exception is TaskCanceledException && !cancellationToken.IsCancellationRequested)
            {
                if (attempt >= _options.MaxRetries)
                    throw new LoggedDeliveryException($"Unable to deliver batch after {attempt + 1} attempt(s).", exception);
                await Task.Delay(Backoff(attempt, null), cancellationToken).ConfigureAwait(false);
                continue;
            }

            using (response)
            {
                byte[] responseBytes;
                try
                {
                    responseBytes = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (Exception exception) when (exception is HttpRequestException ||
                                                  exception is IOException ||
                                                  exception is TaskCanceledException && !cancellationToken.IsCancellationRequested)
                {
                    if (attempt >= _options.MaxRetries)
                        throw new LoggedDeliveryException($"Unable to read ingestion response after {attempt + 1} attempt(s).", exception);
                    await Task.Delay(Backoff(attempt, null), cancellationToken).ConfigureAwait(false);
                    continue;
                }
                if ((int)response.StatusCode is >= 200 and < 300)
                    return ParseSuccess(responseBytes);

                var retryable = RetryableStatuses.Contains((int)response.StatusCode);
                var apiError = ParseApiError((int)response.StatusCode, responseBytes, retryable);
                if (!retryable || attempt >= _options.MaxRetries) throw apiError;
                await Task.Delay(Backoff(attempt, response.Headers.RetryAfter), cancellationToken).ConfigureAwait(false);
            }
        }
        throw new LoggedDeliveryException("Unable to deliver batch after exhausting retries.");
    }

    private LoggedResponse ParseSuccess(byte[] content)
    {
        JsonDocument document;
        try { document = JsonDocument.Parse(content); }
        catch (JsonException exception) { throw new LoggedProtocolException($"Successful response was not valid JSON ({exception.Message})."); }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("success", out var success) ||
                success.ValueKind != JsonValueKind.True)
                throw new LoggedProtocolException("Successful HTTP response did not contain success=true.");

            var accepted = ReadNonNegativeInt(root, "accepted");
            var queued = ReadNonNegativeInt(root, "queued");
            var rejected = ReadNonNegativeInt(root, "rejected");
            if (!root.TryGetProperty("rejectedEvents", out var rejectedElement) || rejectedElement.ValueKind != JsonValueKind.Array)
                throw new LoggedProtocolException("Successful response did not contain a rejectedEvents array.");
            var rejectedEvents = new List<RejectedEvent>();
            foreach (var item in rejectedElement.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("index", out var indexElement) ||
                    !indexElement.TryGetInt32(out var itemIndex) ||
                    !item.TryGetProperty("error", out var error) || error.ValueKind != JsonValueKind.Object)
                    throw new LoggedProtocolException("Rejected event details are malformed.");
                rejectedEvents.Add(new RejectedEvent(
                    itemIndex,
                    OptionalString(error, "code"),
                    OptionalString(error, "message"),
                    OptionalString(error, "requestId")));
            }
            return new LoggedResponse(accepted, queued, rejected, rejectedEvents, OptionalString(root, "requestId"));
        }
    }

    private static int ReadNonNegativeInt(JsonElement root, string property)
    {
        if (!root.TryGetProperty(property, out var value) || !value.TryGetInt32(out var result) || result < 0)
            throw new LoggedProtocolException($"Successful response contained an invalid '{property}' count.");
        return result;
    }

    private static string? OptionalString(JsonElement obj, string property) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static void ValidateResponse(LoggedResponse response, int batchCount)
    {
        if (response.Queued > response.Accepted || response.Rejected != response.RejectedEvents.Count ||
            response.Accepted + response.Rejected != batchCount)
            throw new LoggedProtocolException("Event counts do not match the submitted batch.");
        var indexes = new HashSet<int>();
        if (response.RejectedEvents.Any(item => item.Index < 0 || item.Index >= batchCount ||
                                                string.IsNullOrEmpty(item.Code) || string.IsNullOrEmpty(item.Message) ||
                                                !indexes.Add(item.Index)))
            throw new LoggedProtocolException("Rejected event details do not match the submitted batch.");
    }

    private static LoggedApiException ParseApiError(int status, byte[] content, bool retryable)
    {
        try
        {
            using var doc = JsonDocument.Parse(content);
            if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("error", out var error))
                return new LoggedApiException(status, OptionalString(error, "code"),
                    OptionalString(error, "message") ?? $"Logged returned HTTP {status}.", retryable);
        }
        catch (JsonException) { }
        return new LoggedApiException(status, null, $"Logged returned HTTP {status}.", retryable);
    }

    private TimeSpan Backoff(int attempt, RetryConditionHeaderValue? retryAfter)
    {
        if (retryAfter?.Delta is TimeSpan delta) return Clamp(delta);
        if (retryAfter?.Date is DateTimeOffset date) return Clamp(date - DateTimeOffset.UtcNow);
        var exponentialTicks = _options.RetryBaseDelay.Ticks;
        for (var index = 0; index < attempt && exponentialTicks < _options.RetryMaxDelay.Ticks; index++)
            exponentialTicks = exponentialTicks > _options.RetryMaxDelay.Ticks / 2
                ? _options.RetryMaxDelay.Ticks
                : exponentialTicks * 2;
        var jitterMax = Math.Max(0, exponentialTicks / 4);
        var jitter = jitterMax == 0 ? 0 : Random.Shared.NextInt64(jitterMax + 1);
        var maxTicks = _options.RetryMaxDelay.Ticks;
        var delayedTicks = jitter > maxTicks - exponentialTicks ? maxTicks : exponentialTicks + jitter;
        return TimeSpan.FromTicks(delayedTicks);
    }

    private TimeSpan Clamp(TimeSpan delay) =>
        delay < TimeSpan.Zero ? TimeSpan.Zero : delay > _options.RetryMaxDelay ? _options.RetryMaxDelay : delay;

    private void AcknowledgeLocked(int count)
    {
        _queue.RemoveRange(0, Math.Min(count, _queue.Count));
        _pending = null;
    }

    private void ScheduleTimerLocked()
    {
        if (_options.FlushInterval <= TimeSpan.Zero || _queue.Count == 0 ||
            _timerCancellation is not null || _closed || _closing) return;
        var cancellation = new CancellationTokenSource();
        _timerCancellation = cancellation;
        _ = FlushAfterDelayAsync(cancellation);
    }

    private async Task FlushAfterDelayAsync(CancellationTokenSource cancellation)
    {
        try
        {
            await Task.Delay(_options.FlushInterval, cancellation.Token).ConfigureAwait(false);
            lock (_gate)
            {
                if (!ReferenceEquals(_timerCancellation, cancellation)) return;
                _timerCancellation = null;
            }
            await FlushAsync(cancellation.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { }
        catch (LoggedClientClosedException) { }
        catch (Exception exception)
        {
            try { _options.OnError?.Invoke(exception); } catch { }
            lock (_gate)
            {
                if (ReferenceEquals(_timerCancellation, cancellation)) _timerCancellation = null;
                if (_queue.Count > 0 && !_closing && !_closed) ScheduleTimerLocked();
            }
        }
        finally { cancellation.Dispose(); }
    }

    private void CancelTimerLocked()
    {
        var timer = _timerCancellation;
        _timerCancellation = null;
        timer?.Cancel();
    }

    private static LoggedEvent ToPublicEvent(JsonObject value) =>
        JsonSerializer.Deserialize<LoggedEvent>(value.ToJsonString(LoggedEventNormalizer.JsonOptions), LoggedEventNormalizer.JsonOptions)!;

    private static LoggedClientOptions ValidateOptions(LoggedClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (string.IsNullOrWhiteSpace(options.ApiKey) || options.ApiKey.Any(char.IsWhiteSpace))
            throw new ArgumentException("ApiKey must be non-empty and must not contain whitespace.", nameof(options));
        if (options.Environment is not null && options.Environment is not ("development" or "staging" or "production"))
            throw new ArgumentException("Environment must be development, staging, or production.", nameof(options));
        if (options.Timeout <= TimeSpan.Zero || options.Timeout == Timeout.InfiniteTimeSpan ||
            options.BatchSize is < 1 or > 100 || options.MaxBatchBytes is < 1 or > MaxRequestBytes ||
            options.MaxQueueSize < 1 || options.FlushInterval < TimeSpan.Zero ||
            options.MaxRetries is < 0 or > 10 || options.RetryBaseDelay < TimeSpan.Zero ||
            options.RetryMaxDelay < TimeSpan.Zero || options.RetryBaseDelay > options.RetryMaxDelay)
            throw new ArgumentOutOfRangeException(nameof(options), "Client configuration contains an out-of-range value.");
        _ = BuildEndpoint(options.BaseUrl);
        return options;
    }

    private static Uri BuildEndpoint(string baseUrl)
    {
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
            !string.IsNullOrEmpty(uri.UserInfo) || !string.IsNullOrEmpty(uri.Query) ||
            !string.IsNullOrEmpty(uri.Fragment))
            throw new ArgumentException("BaseUrl must be an absolute HTTP(S) URL without credentials, query, or fragment.", nameof(baseUrl));
        var builder = new UriBuilder(uri)
        {
            Path = uri.AbsolutePath.TrimEnd('/') + "/api/v2/logs",
            Query = "",
            Fragment = ""
        };
        return builder.Uri;
    }

    private sealed record PendingBatch(byte[] Body, string IdempotencyKey, JsonObject[] Events);
}
