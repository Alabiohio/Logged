using Logged;

var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var logged = new LoggedClient(LoggedClientOptions.FromEnvironment());

app.MapGet("/", async () =>
{
    await logged.InfoAsync("ASP.NET Core service started", new { service = "example" });
    return Results.Ok(new { status = "ok" });
});

app.MapPost("/sample-error", async () =>
{
    try
    {
        throw new InvalidOperationException("Sample operation failed.");
    }
    catch (Exception exception)
    {
        await logged.CaptureExceptionAsync(exception, new { operation = "sample-error" });
        return Results.Problem(exception.Message);
    }
});

try
{
    await app.RunAsync();
}
finally
{
    await logged.CloseAsync();
}
