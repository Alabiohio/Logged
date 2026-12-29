<?php

declare(strict_types=1);

namespace Logged\Sdk;

use RuntimeException;
use Throwable;

class LoggedException extends RuntimeException
{
}

class ValidationException extends LoggedException
{
    public function __construct(string $message, public readonly string $codeName = 'INVALID_EVENT')
    {
        parent::__construct($message);
    }
}

class QueueFullException extends LoggedException
{
}

class ClientClosedException extends LoggedException
{
}

class DeliveryException extends LoggedException
{
    public function __construct(string $message, ?Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
    }
}

class ApiException extends LoggedException
{
    /** @param array<string, mixed>|null $body
     *  @param list<array<string, mixed>> $droppedEvents
     */
    public function __construct(
        string $message,
        public readonly int $status,
        public readonly ?string $apiCode = null,
        public readonly ?array $body = null,
        public readonly bool $retryable = false,
        public readonly array $droppedEvents = [],
    ) {
        parent::__construct($message);
    }
}

class ProtocolException extends LoggedException
{
}

class PartialBatchException extends LoggedException
{
    /** @param list<array<string, mixed>> $rejectedEvents */
    public function __construct(public readonly array $rejectedEvents)
    {
        parent::__construct(sprintf('Logged rejected %d event(s) from a partially accepted batch.', count($rejectedEvents)));
    }
}
