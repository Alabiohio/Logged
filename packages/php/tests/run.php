<?php

declare(strict_types=1);

use Logged\Sdk\ApiException;
use Logged\Sdk\ClientClosedException;
use Logged\Sdk\DeliveryException;
use Logged\Sdk\LoggedClient;
use Logged\Sdk\PartialBatchException;
use Logged\Sdk\QueueFullException;
use Logged\Sdk\ValidationException;

require_once __DIR__ . '/../src/Exceptions.php';
require_once __DIR__ . '/../src/LoggedClient.php';

final class FakeLoggedClient extends LoggedClient
{
    /** @var list<array{status: int, headers: array<string, string>, body: string}|Throwable> */
    public array $responses = [];
    /** @var list<array{body: string, key: string}> */
    public array $requests = [];

    protected function performHttpRequest(string $body, string $idempotencyKey): array
    {
        $this->requests[] = ['body' => $body, 'key' => $idempotencyKey];
        $next = array_shift($this->responses);
        if ($next instanceof Throwable) {
            throw $next;
        }
        if (!is_array($next)) {
            throw new RuntimeException('No fake HTTP response configured.');
        }
        return $next;
    }

    /** @return list<string> */
    public function exposedHeaders(string $key): array
    {
        return $this->requestHeaders($key);
    }

    public function exposedContextOptions(string $body, string $key): array
    {
        return $this->requestContextOptions($body, $key);
    }

    public function exposedEndpoint(): string
    {
        return $this->endpointUrl();
    }
}

function assertTrue(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

function expectException(string $className, callable $callable, ?string $codeName = null): Throwable
{
    try {
        $callable();
    } catch (Throwable $exception) {
        assertTrue($exception instanceof $className, 'Expected ' . $className . ', got ' . get_class($exception));
        if ($codeName !== null) {
            assertTrue(
                $exception instanceof ValidationException && $exception->codeName === $codeName,
                'Expected validation code ' . $codeName,
            );
        }
        return $exception;
    }
    throw new RuntimeException('Expected exception ' . $className . ' was not thrown.');
}

function successResponse(int $count, array $rejected = []): array
{
    return [
        'status' => 202,
        'headers' => [],
        'body' => json_encode([
            'success' => true,
            'accepted' => $count - count($rejected),
            'queued' => $count - count($rejected),
            'rejected' => count($rejected),
            'rejectedEvents' => $rejected,
            'events' => [],
            'requestId' => 'req_test',
        ], JSON_THROW_ON_ERROR),
    ];
}

function makeClient(array $options = []): FakeLoggedClient
{
    return new FakeLoggedClient('test-api-key', array_merge(['flush_interval' => 0], $options));
}

function testSharedFixtures(): void
{
    $root = dirname(__DIR__, 3) . DIRECTORY_SEPARATOR . 'conformance' . DIRECTORY_SEPARATOR . 'v2';
    $files = [];
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS),
    );
    foreach ($iterator as $file) {
        if ($file->isFile() && strtolower($file->getExtension()) === 'json') {
            $files[] = $file->getPathname();
        }
    }
    assertTrue($files !== [], 'No shared v2 JSON fixtures were found.');
    foreach ($files as $file) {
        assertTrue(is_array(json_decode((string) file_get_contents($file), true)), 'Fixture is not valid JSON: ' . $file);
    }

    $client = makeClient();
    $single = json_decode((string) file_get_contents($root . '/valid/single-event.json'), true, 512, JSON_THROW_ON_ERROR);
    $client->logEvent($single);
    $batch = json_decode((string) file_get_contents($root . '/valid/batch.json'), true, 512, JSON_THROW_ON_ERROR);
    foreach ($batch['events'] as $event) {
        $client->logEvent($event);
    }
    $client->responses = [successResponse(3)];
    $client->flush();
    $outgoing = json_decode($client->requests[0]['body'], true, 512, JSON_THROW_ON_ERROR);
    assertTrue(count($outgoing['events']) === 3, 'Shared valid fixture events were not enveloped as a batch.');
    assertTrue($outgoing['events'][0]['eventId'] === 'evt_checkout_01', 'Fixture event ID changed.');

    $partial = json_decode((string) file_get_contents($root . '/invalid/partial-batch.json'), true, 512, JSON_THROW_ON_ERROR);
    $client->logEvent($partial['events'][0]);
    expectException(ValidationException::class, fn () => $client->logEvent($partial['events'][1]), 'INVALID_LOG_LEVEL');
    $client->responses = [successResponse(1)];
    $client->flush();

    $client->responses = [successResponse(1)];
    $client->logEvent([
        'level' => 'info',
        'message' => 'offset timestamp',
        'timestamp' => '2026-12-26T19:00:00+02:30',
    ]);
    $client->flush();
    $offsetEvent = json_decode($client->requests[2]['body'], true, 512, JSON_THROW_ON_ERROR)['events'][0];
    assertTrue($offsetEvent['timestamp'] === '2026-12-26T16:30:00.000Z', 'Valid offset timestamp was not normalized to UTC.');

    $timestamp = json_decode((string) file_get_contents($root . '/invalid/invalid-timestamp.json'), true, 512, JSON_THROW_ON_ERROR);
    expectException(ValidationException::class, fn () => $client->logEvent($timestamp), 'INVALID_TIMESTAMP');
}

function testBatchHeadersAndBasePath(): void
{
    $client = makeClient(['base_url' => 'https://collector.example/prefix/', 'batch_size' => 2]);
    $client->responses = [successResponse(2)];
    $client->info('started', ['traceId' => 'trace-1']);
    $client->info('finished');
    assertTrue(count($client->requests) === 1, 'Expected one request for a full batch.');
    $body = json_decode($client->requests[0]['body'], true, 512, JSON_THROW_ON_ERROR);
    assertTrue(count($body['events']) === 2, 'Batch envelope event count is incorrect.');
    assertTrue($body['events'][0]['traceId'] === 'trace-1', 'Event fields were not serialized.');
    assertTrue(str_contains($client->exposedHeaders($client->requests[0]['key'])[0], 'Bearer test-api-key'), 'API key header missing.');
    assertTrue($client->exposedHeaders($client->requests[0]['key'])[3] === 'Idempotency-Key: ' . $client->requests[0]['key'], 'Idempotency header missing.');
    assertTrue($client->exposedHeaders($client->requests[0]['key'])[4] === 'X-Logged-SDK: logged-sdk-php', 'SDK identification header missing.');
    assertTrue($client->exposedHeaders($client->requests[0]['key'])[5] === 'X-Logged-SDK-Version: ' . LoggedClient::VERSION, 'SDK version header missing.');
    assertTrue($client->exposedEndpoint() === 'https://collector.example/prefix/api/v2/logs', 'Custom base URL path was not appended.');
    $context = $client->exposedContextOptions('body', $client->requests[0]['key']);
    assertTrue($context['follow_location'] === 0 && $context['max_redirects'] === 0, 'HTTP redirects must not receive the API key.');
    assertTrue(LoggedClient::DEFAULT_BASE_URL === 'https://logged.oheo.site', 'Default API URL changed.');
    $client->close();
    expectException(ClientClosedException::class, fn () => $client->info('after close'));

    $closeFlush = makeClient();
    $closeFlush->responses = [successResponse(1)];
    $closeFlush->info('close flushes partial batch');
    $closeFlush->close();
    assertTrue($closeFlush->bufferedCount() === 0 && count($closeFlush->requests) === 1, 'Close did not flush a partial batch.');
}

function testRetryKeepsBodyAndIdempotencyKey(): void
{
    $client = makeClient([
        'max_retries' => 1,
        'retry_base_delay' => 0,
        'retry_max_delay' => 0,
    ]);
    $client->responses = [
        ['status' => 503, 'headers' => ['retry-after' => '0'], 'body' => '{"error":{"code":"UNAVAILABLE","message":"retry"}}'],
        successResponse(1),
    ];
    $client->info('retry me');
    $client->flush();
    assertTrue(count($client->requests) === 2, 'Retryable HTTP response was not retried.');
    assertTrue($client->requests[0]['key'] === $client->requests[1]['key'], 'Retry changed the idempotency key.');
    assertTrue($client->requests[0]['body'] === $client->requests[1]['body'], 'Retry changed the serialized body.');

    $network = makeClient(['max_retries' => 0]);
    $network->responses = [new DeliveryException('network down')];
    $network->info('retain batch');
    expectException(DeliveryException::class, fn () => $network->flush());
    assertTrue($network->bufferedCount() === 1, 'Network failure dropped the pending batch.');

    $permanent = makeClient(['max_retries' => 3]);
    $permanent->responses = [[
        'status' => 401,
        'headers' => [],
        'body' => '{"error":{"code":"INVALID_API_KEY","message":"invalid"}}',
    ]];
    $permanent->info('discard and report');
    $apiError = expectException(ApiException::class, fn () => $permanent->flush());
    assertTrue($apiError instanceof ApiException && $apiError->status === 401, 'Permanent API failure was not surfaced.');
    assertTrue(count($apiError->droppedEvents) === 1 && $permanent->bufferedCount() === 0, 'Permanent failure did not report discarded events.');
}

function testQueueAndPartialRejection(): void
{
    $client = makeClient(['batch_size' => 100, 'max_queue_size' => 1]);
    $client->info('kept');
    expectException(QueueFullException::class, fn () => $client->info('overflow'));
    assertTrue($client->bufferedCount() === 1, 'Queue-full handling dropped an existing event.');
    $client->responses = [successResponse(1)];
    $client->flush();
    $client->close();

    $partial = makeClient(['batch_size' => 2]);
    $partial->responses = [successResponse(2, [[
        'index' => 1,
        'error' => ['code' => 'INVALID_LOG_LEVEL', 'message' => 'invalid'],
    ]])];
    $partial->info('accepted');
    expectException(PartialBatchException::class, fn () => $partial->info('server rejects this'));
    assertTrue($partial->bufferedCount() === 0, 'Partially rejected batch was not acknowledged.');

    $malformed = makeClient();
    $malformed->info('must remain queued');
    $malformed->responses = [successResponse(1, [[
        'index' => 1,
        'error' => ['code' => 'INVALID_LOG_LEVEL', 'message' => 'invalid'],
    ]])];
    expectException(Logged\Sdk\ProtocolException::class, fn () => $malformed->flush());
    assertTrue($malformed->bufferedCount() === 1, 'Malformed rejection details acknowledged the batch.');
}

function testRedactionExceptionCaptureAndByteSplit(): void
{
    $client = makeClient(['batch_size' => 100, 'max_batch_bytes' => 400]);
    $client->responses = [successResponse(1), successResponse(1)];
    $client->info('access_token=secret-value', [
        'metadata' => ['nested' => ['password' => 'do-not-send']],
    ]);
    $client->info(str_repeat('b', 200));
    assertTrue(count($client->requests) === 2, 'Batch did not split at the configured byte limit.');
    $first = json_decode($client->requests[0]['body'], true, 512, JSON_THROW_ON_ERROR)['events'][0];
    assertTrue($first['message'] === 'access_token=[REDACTED]', 'Message token was not redacted.');
    assertTrue($first['metadata']['nested']['password'] === '[REDACTED]', 'Nested secret was not redacted.');
    assertTrue(strlen($first['timestamp']) === 24 && str_ends_with($first['timestamp'], 'Z'), 'Timestamp is not UTC with milliseconds.');
    assertTrue(str_starts_with($first['eventId'], 'evt_'), 'Generated event ID missing.');

    $capture = makeClient();
    $capture->responses = [successResponse(1)];
    try {
        throw new RuntimeException('payment failed');
    } catch (Throwable $exception) {
        $capture->captureException($exception);
    }
    $capture->flush();
    $captured = json_decode($capture->requests[0]['body'], true, 512, JSON_THROW_ON_ERROR)['events'][0];
    assertTrue($captured['exception']['message'] === 'payment failed', 'Throwable message was not captured.');
    assertTrue(isset($captured['exception']['stack']) && isset($captured['stack']), 'Throwable trace was not captured.');

    $limits = makeClient();
    expectException(ValidationException::class, fn () => $limits->info(str_repeat('😀', 2561)), 'FIELD_TOO_LARGE');
    expectException(ValidationException::class, fn () => $limits->logEvent([
        'level' => 'info',
        'message' => 'invalid environment',
        'environment' => 'qa',
    ]), 'INVALID_ENVIRONMENT');
}

function testTimedPartialBatching(): void
{
    $client = makeClient(['flush_interval' => 0.001]);
    $client->responses = [successResponse(1), successResponse(1)];
    $client->info('first');
    usleep(10000);
    $client->info('second');
    assertTrue(count($client->requests) === 1, 'Elapsed partial batch was not flushed on the next SDK call.');
    $client->flush();
    assertTrue(count($client->requests) === 2, 'The newly queued event was not retained for the next flush.');
}

$tests = [
    'shared fixtures' => 'testSharedFixtures',
    'batch headers and base path' => 'testBatchHeadersAndBasePath',
    'stable retry' => 'testRetryKeepsBodyAndIdempotencyKey',
    'queue and partial rejection' => 'testQueueAndPartialRejection',
    'redaction, exception, and byte split' => 'testRedactionExceptionCaptureAndByteSplit',
    'timed partial batching' => 'testTimedPartialBatching',
];

$failures = 0;
foreach ($tests as $name => $test) {
    try {
        $test();
        fwrite(STDOUT, "PASS $name\n");
    } catch (Throwable $exception) {
        $failures++;
        fwrite(STDERR, "FAIL $name: {$exception->getMessage()}\n");
    }
}
exit($failures === 0 ? 0 : 1);
