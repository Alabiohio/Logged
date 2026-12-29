<?php

declare(strict_types=1);

namespace Logged\Sdk;

use DateTimeImmutable;
use DateTimeZone;
use Throwable;

class LoggedClient
{
    public const DEFAULT_BASE_URL = 'https://logged.oheo.site';
    public const VERSION = '0.1.0';
    private const MAX_EVENTS = 100;
    private const MAX_REQUEST_BYTES = 262144;
    private const RETRYABLE_STATUSES = [408, 425, 429, 500, 502, 503, 504];
    private const STRING_LIMITS = [
        'source' => 64,
        'url' => 2048,
        'pathname' => 2048,
        'stack' => 51200,
        'release' => 256,
        'serverName' => 256,
        'traceId' => 256,
        'spanId' => 256,
        'transaction' => 256,
    ];
    private const OBJECT_LIMITS = [
        'metadata' => 51200,
        'tags' => 16384,
        'contexts' => 16384,
        'exception' => 51200,
    ];
    private const LOG_LEVELS = ['log', 'debug', 'info', 'success', 'warn', 'error'];
    private const ENVIRONMENTS = ['development', 'staging', 'production'];
    private const SENSITIVE_KEY = '/(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)/i';
    private const TOKEN_PATTERNS = [
        '/(authorization\s*:\s*)(?:bearer\s*)?([A-Za-z0-9._~+\/-]{4,})/i',
        '/\bBearer\s+[A-Za-z0-9._~+\/-]{4,}/i',
        '/((?:api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\s:=]+)([A-Za-z0-9._~+\/-]+(?:-[A-Za-z0-9._~+\/-]+)*)/i',
    ];

    private string $endpoint;
    private string $apiKey;
    private ?string $environment;
    private float $timeout;
    private int $batchSize;
    private int $maxBatchBytes;
    private int $maxQueueSize;
    private float $flushInterval;
    private int $maxRetries;
    private float $retryBaseDelay;
    private float $retryMaxDelay;
    /** @var list<array<string, mixed>> */
    private array $queue = [];
    /** @var array{body: string, key: string, count: int}|null */
    private ?array $pending = null;
    private ?float $partialBatchStartedAt = null;
    private bool $closed = false;

    /**
     * @param array{
     *   base_url?: string, environment?: ?string, timeout?: float,
     *   batch_size?: int, max_batch_bytes?: int, max_queue_size?: int,
     *   flush_interval?: float, max_retries?: int, retry_base_delay?: float,
     *   retry_max_delay?: float
     * } $options
     */
    public function __construct(string $apiKey, array $options = [])
    {
        if (trim($apiKey) === '' || preg_match('/[\r\n]/', $apiKey) === 1) {
            throw new \InvalidArgumentException('api_key must be non-empty and contain no line breaks.');
        }

        $environment = $options['environment'] ?? null;
        if ($environment !== null && !in_array($environment, self::ENVIRONMENTS, true)) {
            throw new \InvalidArgumentException('environment must be development, staging, or production.');
        }

        $baseUrl = $options['base_url'] ?? self::DEFAULT_BASE_URL;
        $parts = parse_url($baseUrl);
        if (
            !is_array($parts)
            || !isset($parts['scheme'], $parts['host'])
            || !in_array(strtolower($parts['scheme']), ['http', 'https'], true)
            || isset($parts['user'])
            || isset($parts['pass'])
            || isset($parts['query'])
            || isset($parts['fragment'])
        ) {
            throw new \InvalidArgumentException('base_url must be an absolute HTTP(S) URL without credentials, query, or fragment.');
        }

        $timeout = (float) ($options['timeout'] ?? 10.0);
        $batchSize = (int) ($options['batch_size'] ?? self::MAX_EVENTS);
        $maxBatchBytes = (int) ($options['max_batch_bytes'] ?? self::MAX_REQUEST_BYTES);
        $maxQueueSize = (int) ($options['max_queue_size'] ?? 1000);
        $flushInterval = (float) ($options['flush_interval'] ?? 0.1);
        $maxRetries = (int) ($options['max_retries'] ?? 3);
        $retryBaseDelay = (float) ($options['retry_base_delay'] ?? 0.25);
        $retryMaxDelay = (float) ($options['retry_max_delay'] ?? 5.0);
        if (
            !is_finite($timeout) || !is_finite($flushInterval)
            || !is_finite($retryBaseDelay) || !is_finite($retryMaxDelay)
            || $timeout <= 0
            || $batchSize < 1 || $batchSize > self::MAX_EVENTS
            || $maxBatchBytes < 1 || $maxBatchBytes > self::MAX_REQUEST_BYTES
            || $maxQueueSize < 1
            || $flushInterval < 0
            || $maxRetries < 0 || $maxRetries > 10
            || $retryBaseDelay < 0 || $retryMaxDelay < 0
        ) {
            throw new \InvalidArgumentException('Client configuration contains an out-of-range value.');
        }

        $this->endpoint = rtrim($baseUrl, '/') . '/api/v2/logs';
        $this->apiKey = $apiKey;
        $this->environment = $environment;
        $this->timeout = $timeout;
        $this->batchSize = $batchSize;
        $this->maxBatchBytes = $maxBatchBytes;
        $this->maxQueueSize = $maxQueueSize;
        $this->flushInterval = $flushInterval;
        $this->maxRetries = $maxRetries;
        $this->retryBaseDelay = $retryBaseDelay;
        $this->retryMaxDelay = $retryMaxDelay;
    }

    /** @param array<string, mixed> $event */
    public function logEvent(array $event): void
    {
        $this->ensureOpen();
        $this->flushPartialBatchIfDue();
        $normalized = $this->normalizeEvent($event);
        $singleBody = $this->encodeBatch([$normalized]);
        if (strlen($singleBody) > $this->maxBatchBytes) {
            throw new ValidationException(
                sprintf('Event exceeds the %d byte batch request limit.', $this->maxBatchBytes),
                'REQUEST_TOO_LARGE',
            );
        }
        if (count($this->queue) >= $this->maxQueueSize) {
            throw new QueueFullException(sprintf(
                'Local event queue is full (%d); flush the client before adding more events.',
                $this->maxQueueSize,
            ));
        }

        if ($this->queue !== [] && strlen($this->encodeBatch([...$this->queue, $normalized])) > $this->maxBatchBytes) {
            $this->flush();
        }
        if (count($this->queue) >= $this->maxQueueSize) {
            throw new QueueFullException(sprintf('Local event queue is full (%d).', $this->maxQueueSize));
        }

        $this->queue[] = $normalized;
        if ($this->partialBatchStartedAt === null) {
            $this->partialBatchStartedAt = microtime(true);
        }
        if (count($this->queue) >= $this->batchSize) {
            $this->flush();
        }
    }

    /** @param array<string, mixed> $fields */
    public function log(string $message, array $fields = []): void
    {
        $this->logLevel('log', $message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function debug(string $message, array $fields = []): void
    {
        $this->logLevel('debug', $message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function info(string $message, array $fields = []): void
    {
        $this->logLevel('info', $message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function success(string $message, array $fields = []): void
    {
        $this->logLevel('success', $message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function warn(string $message, array $fields = []): void
    {
        $this->logLevel('warn', $message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function warning(string $message, array $fields = []): void
    {
        $this->warn($message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function error(string $message, array $fields = []): void
    {
        $this->logLevel('error', $message, $fields);
    }

    /** @param array<string, mixed> $fields */
    public function captureException(Throwable $exception, array $fields = []): void
    {
        $trace = $exception->getTraceAsString();
        $event = $fields;
        $event['level'] = 'error';
        $event['message'] = $exception->getMessage() !== '' ? $exception->getMessage() : get_class($exception);
        $event['stack'] = $trace;
        $event['exception'] = [
            'name' => get_class($exception),
            'message' => $exception->getMessage(),
            'stack' => $trace,
        ];
        $this->logEvent($event);
    }

    public function flush(): void
    {
        $this->ensureOpen();
        $this->drain();
    }

    public function close(): void
    {
        if ($this->closed) {
            return;
        }
        $this->drain();
        $this->closed = true;
    }

    public function bufferedCount(): int
    {
        return count($this->queue);
    }

    /**
     * Send one request. Protected to make the standalone test suite able to
     * provide deterministic HTTP responses without a web-server dependency.
     *
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    protected function performHttpRequest(string $body, string $idempotencyKey): array
    {
        $context = stream_context_create(['http' => $this->requestContextOptions($body, $idempotencyKey)]);

        $handle = @fopen($this->endpointUrl(), 'rb', false, $context);
        if ($handle === false) {
            throw new DeliveryException('Unable to connect to the Logged ingestion endpoint.');
        }

        $responseBody = stream_get_contents($handle, 1048577);
        fclose($handle);
        if ($responseBody === false) {
            throw new DeliveryException('Could not read the Logged response.');
        }
        if (strlen($responseBody) > 1048576) {
            throw new ProtocolException('response body exceeds the 1 MiB SDK limit.');
        }

        $responseHeaders = [];
        $status = 0;
        /** @var list<string> $http_response_header */
        foreach ($http_response_header ?? [] as $headerLine) {
            if (preg_match('/^HTTP\/\S+\s+(\d{3})/', $headerLine, $match) === 1) {
                $status = (int) $match[1];
                $responseHeaders = [];
            } elseif (str_contains($headerLine, ':')) {
                [$name, $value] = explode(':', $headerLine, 2);
                $responseHeaders[strtolower(trim($name))] = trim($value);
            }
        }
        if ($status === 0) {
            throw new DeliveryException('The Logged endpoint returned no valid HTTP status.');
        }
        return ['status' => $status, 'headers' => $responseHeaders, 'body' => $responseBody];
    }

    /** @return list<string> */
    protected function requestHeaders(string $idempotencyKey): array
    {
        return [
            'Authorization: Bearer ' . $this->apiKey,
            'Content-Type: application/json',
            'Accept: application/json',
            'Idempotency-Key: ' . $idempotencyKey,
            'X-Logged-SDK: logged-sdk-php',
            'X-Logged-SDK-Version: ' . self::VERSION,
        ];
    }

    /** @return array<string, mixed> */
    protected function requestContextOptions(string $body, string $idempotencyKey): array
    {
        return [
            'method' => 'POST',
            'header' => implode("\r\n", $this->requestHeaders($idempotencyKey)),
            'content' => $body,
            'timeout' => $this->timeout,
            'ignore_errors' => true,
            'follow_location' => 0,
            'max_redirects' => 0,
            'protocol_version' => 1.1,
        ];
    }

    protected function endpointUrl(): string
    {
        return $this->endpoint;
    }

    /** @param array<string, mixed> $fields */
    private function logLevel(string $level, string $message, array $fields): void
    {
        $fields['level'] = $level;
        $fields['message'] = $message;
        $this->logEvent($fields);
    }

    private function ensureOpen(): void
    {
        if ($this->closed) {
            throw new ClientClosedException('Logged client is closed.');
        }
    }

    private function flushPartialBatchIfDue(): void
    {
        if (
            $this->flushInterval > 0
            && $this->queue !== []
            && $this->partialBatchStartedAt !== null
            && microtime(true) - $this->partialBatchStartedAt >= $this->flushInterval
        ) {
            $this->flush();
        }
    }

    /** @param array<string, mixed> $event
     *  @return array<string, mixed>
     */
    private function normalizeEvent(array $event): array
    {
        $event = $this->redactValue($event);
        $level = $event['level'] ?? null;
        if (!is_string($level) || !in_array($level, self::LOG_LEVELS, true)) {
            throw new ValidationException("Field 'level' must be one of log, debug, info, success, warn, or error.", 'INVALID_LOG_LEVEL');
        }
        $message = $event['message'] ?? null;
        if (!is_string($message) || $message === '') {
            throw new ValidationException("Field 'message' must be a non-empty string.", 'INVALID_MESSAGE');
        }
        $this->validateString($message, 10240, 'message', 'FIELD_TOO_LARGE');

        if (array_key_exists('eventId', $event)) {
            if (!is_string($event['eventId']) || $event['eventId'] === '' || !$this->isValidUtf8($event['eventId']) || strlen($event['eventId']) > 128) {
                throw new ValidationException("Field 'eventId' must be a non-empty string of at most 128 UTF-8 bytes.", 'INVALID_EVENT_ID');
            }
        } else {
            $event['eventId'] = 'evt_' . bin2hex(random_bytes(16));
        }

        $now = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        if (array_key_exists('timestamp', $event)) {
            if (!is_string($event['timestamp'])) {
                throw new ValidationException("Field 'timestamp' must be a valid ISO-8601 timestamp.", 'INVALID_TIMESTAMP');
            }
            $timestamp = $this->normalizeTimestamp($event['timestamp'], $now);
        } else {
            $timestamp = $now->format('Y-m-d\TH:i:s.v\Z');
        }
        $event['timestamp'] = $timestamp;

        if (!array_key_exists('environment', $event) || $event['environment'] === null) {
            if ($this->environment !== null) {
                $event['environment'] = $this->environment;
            }
        }
        if (isset($event['environment']) && (!is_string($event['environment']) || !in_array($event['environment'], self::ENVIRONMENTS, true))) {
            throw new ValidationException("Field 'environment' must be development, staging, or production.", 'INVALID_ENVIRONMENT');
        }

        if (!array_key_exists('source', $event) || $event['source'] === null) {
            $event['source'] = 'server';
        }
        foreach (self::STRING_LIMITS as $field => $limit) {
            if (!array_key_exists($field, $event) || $event[$field] === null) {
                continue;
            }
            if (!is_string($event[$field])) {
                throw new ValidationException("Field '$field' must be a string.", 'INVALID_FIELD');
            }
            $this->validateString($event[$field], $limit, $field);
        }

        foreach (self::OBJECT_LIMITS as $field => $limit) {
            if (!array_key_exists($field, $event) || $event[$field] === null) {
                continue;
            }
            $value = $event[$field];
            if (is_array($value)) {
                if ($value !== [] && array_is_list($value)) {
                    throw new ValidationException("Field '$field' must be a JSON object.", 'INVALID_FIELD');
                }
                if ($value === []) {
                    $value = new \stdClass();
                }
            } elseif (!$value instanceof \stdClass) {
                throw new ValidationException("Field '$field' must be a JSON object.", 'INVALID_FIELD');
            }
            $event[$field] = $value;
            $encoded = $this->encodeJson($value, "Field '$field' cannot be encoded as JSON.");
            if (strlen($encoded) > $limit) {
                throw new ValidationException("Field '$field' exceeds the $limit byte serialized UTF-8 limit.", 'FIELD_TOO_LARGE');
            }
        }
        $this->encodeJson($event, 'Event cannot be encoded as JSON.');
        return $event;
    }

    private function normalizeTimestamp(string $value, DateTimeImmutable $now): string
    {
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/', $value, $match) !== 1) {
            throw new ValidationException("Field 'timestamp' must be a valid ISO-8601 timestamp.", 'INVALID_TIMESTAMP');
        }
        $year = (int) $match[1];
        $month = (int) $match[2];
        $day = (int) $match[3];
        $hour = (int) $match[4];
        $minute = (int) $match[5];
        $second = (int) $match[6];
        if (
            !checkdate($month, $day, $year)
            || $hour > 23 || $minute > 59 || $second > 59
            || ($match[7] !== 'Z' && ((int) $match[9] > 23 || (int) $match[10] > 59))
        ) {
            throw new ValidationException("Field 'timestamp' must be a valid ISO-8601 timestamp.", 'INVALID_TIMESTAMP');
        }
        try {
            $parsed = new DateTimeImmutable($value);
        } catch (\Exception) {
            throw new ValidationException("Field 'timestamp' must be a valid ISO-8601 timestamp.", 'INVALID_TIMESTAMP');
        }
        if ($parsed > $now->modify('+5 minutes')) {
            throw new ValidationException("Field 'timestamp' must be no more than 5 minutes in the future.", 'INVALID_TIMESTAMP');
        }
        return $parsed->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    private function validateString(string $value, int $limit, string $field, string $code = 'FIELD_TOO_LARGE'): void
    {
        if (!$this->isValidUtf8($value)) {
            throw new ValidationException("Field '$field' contains invalid UTF-8.", 'INVALID_FIELD');
        }
        if (strlen($value) > $limit) {
            $limitLabel = $field === 'message' ? '10 KB' : "$limit byte";
            throw new ValidationException("Field '$field' exceeds the $limitLabel UTF-8 limit.", $code);
        }
    }

    private function isValidUtf8(string $value): bool
    {
        return preg_match('//u', $value) === 1;
    }

    /** @param list<array<string, mixed>> $events */
    private function encodeBatch(array $events): string
    {
        return $this->encodeJson(['events' => $events], 'Batch cannot be encoded as JSON.');
    }

    private function encodeJson(mixed $value, string $message): string
    {
        try {
            return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        } catch (\JsonException $exception) {
            throw new ValidationException($message, 'INVALID_EVENT');
        }
    }

    private function redactValue(mixed $value): mixed
    {
        if (is_string($value)) {
            $value = preg_replace(self::TOKEN_PATTERNS[0], '$1[REDACTED]', $value) ?? $value;
            $value = preg_replace(self::TOKEN_PATTERNS[1], '[REDACTED]', $value) ?? $value;
            return preg_replace(self::TOKEN_PATTERNS[2], '$1[REDACTED]', $value) ?? $value;
        }
        if ($value instanceof \stdClass) {
            $result = new \stdClass();
            foreach (get_object_vars($value) as $key => $nested) {
                $normalizedKey = preg_replace('/[^a-z0-9]/i', '', strtolower((string) $key)) ?? '';
                $result->{$key} = preg_match(self::SENSITIVE_KEY, $normalizedKey) === 1
                    ? '[REDACTED]'
                    : $this->redactValue($nested);
            }
            return $result;
        }
        if (is_array($value)) {
            $result = [];
            foreach ($value as $key => $nested) {
                if (is_string($key)) {
                    $normalizedKey = preg_replace('/[^a-z0-9]/i', '', strtolower($key)) ?? '';
                    $result[$key] = preg_match(self::SENSITIVE_KEY, $normalizedKey) === 1
                        ? '[REDACTED]'
                        : $this->redactValue($nested);
                } else {
                    $result[$key] = $this->redactValue($nested);
                }
            }
            return $result;
        }
        return $value;
    }

    private function drain(): void
    {
        $allRejected = [];
        while ($this->queue !== []) {
            if ($this->pending === null) {
                $events = [];
                foreach (array_slice($this->queue, 0, $this->batchSize) as $event) {
                    $candidate = [...$events, $event];
                    if (strlen($this->encodeBatch($candidate)) > $this->maxBatchBytes) {
                        break;
                    }
                    $events = $candidate;
                }
                if ($events === []) {
                    throw new ValidationException('Buffered events cannot fit within the configured request size.', 'REQUEST_TOO_LARGE');
                }
                $body = $this->encodeBatch($events);
                $this->pending = [
                    'body' => $body,
                    'key' => 'php_' . bin2hex(random_bytes(16)),
                    'count' => count($events),
                ];
            }

            $batch = $this->pending;
            try {
                $response = $this->sendBatch($batch);
            } catch (ApiException $exception) {
                if (!$exception->retryable) {
                    $dropped = array_slice($this->queue, 0, $batch['count']);
                    $this->acknowledge($batch['count']);
                    throw new ApiException(
                        $exception->getMessage(),
                        $exception->status,
                        $exception->apiCode,
                        $exception->body,
                        false,
                        $dropped,
                    );
                }
                throw $exception;
            }

            $accepted = $response['accepted'] ?? null;
            $queued = $response['queued'] ?? null;
            $rejected = $response['rejectedEvents'] ?? null;
            $rejectedCount = $response['rejected'] ?? null;
            if (
                !is_int($accepted) || !is_int($queued) || !is_int($rejectedCount)
                || !is_array($rejected) || $accepted < 0 || $queued < 0
                || $queued > $accepted || $rejectedCount !== count($rejected)
                || $accepted + $rejectedCount !== $batch['count']
            ) {
                throw new ProtocolException('Event counts do not match the submitted batch.');
            }
            $rejectedIndexes = [];
            foreach ($rejected as $item) {
                if (
                    !is_array($item) || !isset($item['index'], $item['error'])
                    || !is_int($item['index']) || $item['index'] < 0 || $item['index'] >= $batch['count']
                    || !is_array($item['error'])
                    || !is_string($item['error']['code'] ?? null) || $item['error']['code'] === ''
                    || !is_string($item['error']['message'] ?? null) || $item['error']['message'] === ''
                ) {
                    throw new ProtocolException('Rejected event details are not valid.');
                }
                if (isset($rejectedIndexes[$item['index']])) {
                    throw new ProtocolException('Rejected event indexes must be unique.');
                }
                $rejectedIndexes[$item['index']] = true;
            }
            $this->acknowledge($batch['count']);
            array_push($allRejected, ...$rejected);
        }
        if ($allRejected !== []) {
            throw new PartialBatchException($allRejected);
        }
    }

    private function acknowledge(int $count): void
    {
        $this->queue = array_slice($this->queue, $count);
        $this->pending = null;
        $this->partialBatchStartedAt = $this->queue === [] ? null : microtime(true);
    }

    /**
     * @param array{body: string, key: string, count: int} $batch
     * @return array<string, mixed>
     */
    private function sendBatch(array $batch): array
    {
        for ($attempt = 0; ; $attempt++) {
            try {
                $result = $this->performHttpRequest($batch['body'], $batch['key']);
            } catch (DeliveryException $exception) {
                if ($attempt >= $this->maxRetries) {
                    throw $exception;
                }
                $this->sleepFor($this->backoff($attempt, null));
                continue;
            }

            if ($result['status'] >= 200 && $result['status'] < 300) {
                try {
                    $response = json_decode($result['body'], true, 512, JSON_THROW_ON_ERROR);
                } catch (\JsonException) {
                    throw new ProtocolException('Successful HTTP response is not valid JSON.');
                }
                if (!is_array($response) || ($response['success'] ?? false) !== true) {
                    throw new ProtocolException('Successful HTTP response is not a valid v2 response.');
                }
                return $response;
            }

            $retryable = in_array($result['status'], self::RETRYABLE_STATUSES, true);
            $apiException = $this->makeApiException($result['status'], $result['body'], $retryable);
            if (!$retryable || $attempt >= $this->maxRetries) {
                throw $apiException;
            }
            $this->sleepFor($this->backoff($attempt, $result['headers']['retry-after'] ?? null));
        }
    }

    private function makeApiException(int $status, string $body, bool $retryable): ApiException
    {
        $decoded = json_decode($body, true);
        $details = is_array($decoded) && is_array($decoded['error'] ?? null) ? $decoded['error'] : [];
        $message = is_string($details['message'] ?? null) && $details['message'] !== ''
            ? $details['message']
            : "Request failed with HTTP $status.";
        $code = is_string($details['code'] ?? null) ? $details['code'] : null;
        return new ApiException($message, $status, $code, is_array($decoded) ? $decoded : null, $retryable);
    }

    private function backoff(int $attempt, ?string $retryAfter): float
    {
        if ($retryAfter !== null) {
            if (is_numeric($retryAfter)) {
                return min($this->retryMaxDelay, max(0.0, (float) $retryAfter));
            }
            $retryAt = strtotime($retryAfter);
            if ($retryAt !== false) {
                return min($this->retryMaxDelay, max(0.0, $retryAt - microtime(true)));
            }
        }
        $delay = min($this->retryMaxDelay, $this->retryBaseDelay * (2 ** min($attempt, 30)));
        if ($delay <= 0) {
            return 0;
        }
        return min($this->retryMaxDelay, $delay * (0.75 + random_int(0, 5000) / 10000));
    }

    private function sleepFor(float $seconds): void
    {
        if ($seconds > 0) {
            usleep((int) min(PHP_INT_MAX, round($seconds * 1000000)));
        }
    }
}
