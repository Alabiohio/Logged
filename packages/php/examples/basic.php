<?php

declare(strict_types=1);

require_once __DIR__ . '/../src/Exceptions.php';
require_once __DIR__ . '/../src/LoggedClient.php';

use Logged\Sdk\LoggedClient;

$apiKey = getenv('LOGGED_API_KEY');
if ($apiKey === false || $apiKey === '') {
    throw new RuntimeException('Set LOGGED_API_KEY before running this example.');
}

$logger = new LoggedClient($apiKey, ['environment' => 'production']);
try {
    $logger->info('Application started', [
        'metadata' => ['service' => 'checkout'],
    ]);

    try {
        processPayment();
    } catch (Throwable $exception) {
        $logger->captureException($exception, [
            'metadata' => ['operation' => 'payment'],
        ]);
    }
} finally {
    $logger->close();
}

function processPayment(): void
{
    // Replace with application work.
}
