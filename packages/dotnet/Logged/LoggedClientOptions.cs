namespace Logged;

public sealed class LoggedClientOptions
{
    public const string DefaultBaseUrl = "https://logged.oheo.site";

    public required string ApiKey { get; init; }
    public string BaseUrl { get; init; } = DefaultBaseUrl;
    public string? Environment { get; init; }
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(10);
    public int BatchSize { get; init; } = 100;
    public int MaxBatchBytes { get; init; } = 256 * 1024;
    public int MaxQueueSize { get; init; } = 1000;
    public TimeSpan FlushInterval { get; init; } = TimeSpan.FromMilliseconds(100);
    public int MaxRetries { get; init; } = 3;
    public TimeSpan RetryBaseDelay { get; init; } = TimeSpan.FromMilliseconds(250);
    public TimeSpan RetryMaxDelay { get; init; } = TimeSpan.FromSeconds(5);
    public Action<Exception>? OnError { get; init; }

    public static LoggedClientOptions FromEnvironment()
    {
        var apiKey = System.Environment.GetEnvironmentVariable("LOGGED_API_KEY");
        if (string.IsNullOrWhiteSpace(apiKey))
            throw new InvalidOperationException("Set LOGGED_API_KEY before creating the Logged client.");

        var timeout = TimeSpan.FromSeconds(10);
        var timeoutText = System.Environment.GetEnvironmentVariable("LOGGED_TIMEOUT_MS");
        if (!string.IsNullOrWhiteSpace(timeoutText) &&
            (!int.TryParse(timeoutText, out var milliseconds) || milliseconds <= 0))
            throw new ArgumentException("LOGGED_TIMEOUT_MS must be a positive integer.");
        else if (!string.IsNullOrWhiteSpace(timeoutText))
            timeout = TimeSpan.FromMilliseconds(int.Parse(timeoutText));

        return new LoggedClientOptions
        {
            ApiKey = apiKey,
            BaseUrl = System.Environment.GetEnvironmentVariable("LOGGED_BASE_URL") ?? DefaultBaseUrl,
            Environment = System.Environment.GetEnvironmentVariable("LOGGED_ENVIRONMENT"),
            Timeout = timeout
        };
    }
}
