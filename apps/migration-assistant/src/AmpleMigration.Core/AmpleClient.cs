using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AmpleMigration;

public class AmpleException(string message, HttpStatusCode? status = null) : Exception(message)
{
    public HttpStatusCode? Status { get; } = status;
}

public sealed record Pairing(string ApiKey, string TenantId, string BusinessName);
public sealed record Location(string Id, string Name, DateTime? ArchivedAt);
public sealed record PreviewCounts(int Rows, int Create, int Update, int Error);
public sealed record Preview(string BatchId, PreviewCounts Counts);
/// <summary>Ample POS restarted while the import ran (an update, for example): nothing was saved, and it can be run again.</summary>
public sealed class ImportInterruptedException(string message) : AmpleException(message);

public sealed record CommitResult(int Created, int Updated, int Failed)
{
    /// <summary>How long Ample POS took, in seconds.</summary>
    public double? Seconds { get; init; }

    /// <summary>What Ample POS noted while importing (timings, groups it had to split), for the diagnostics.</summary>
    public string[]? Notes { get; init; }
}
public sealed record ReconciliationSummary(int Imports, int Checks, int Matching, int Differences);

/// <summary>
/// Ample POS's API, at the site's address plus /api. The Assistant pairs with a
/// one-time code and then uses an import-only API key for the business.
/// </summary>
public sealed class AmpleClient : IDisposable
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
    private readonly HttpClient http;

    public AmpleClient(string siteAddress, string? apiKey = null, HttpMessageHandler? handler = null)
    {
        SiteAddress = NormalizeSite(siteAddress);
        http = handler is null ? new HttpClient() : new HttpClient(handler);
        http.BaseAddress = new Uri(SiteAddress + "/api/");
        http.Timeout = TimeSpan.FromMinutes(10);
        http.DefaultRequestHeaders.UserAgent.ParseAdd("AmplePOS-MigrationAssistant/1.0");
        if (apiKey is not null) http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
    }

    public string SiteAddress { get; }

    /// <summary>"ample-pos.onrender.com" or "https://…/" become "https://ample-pos.onrender.com".</summary>
    public static string NormalizeSite(string address)
    {
        var a = address.Trim().TrimEnd('/');
        if (!a.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !a.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) a = "https://" + a;
        if (!Uri.TryCreate(a, UriKind.Absolute, out var uri)) throw new AmpleException("That doesn’t look like a web address.");
        if (uri.AbsolutePath.EndsWith("/api", StringComparison.OrdinalIgnoreCase)) a = a[..^4];
        return a;
    }

    public async Task<Pairing> PairAsync(string code, string computer, CancellationToken cancel = default)
    {
        var res = await Send(HttpMethod.Post, "migration/assistant/pair", new { code, computer }, cancel);
        return await Read<Pairing>(res, cancel);
    }

    public async Task<IReadOnlyList<Location>> LocationsAsync(CancellationToken cancel = default)
    {
        var list = await Read<List<Location>>(await Send(HttpMethod.Get, "locations", null, cancel), cancel);
        return list.Where(l => l.ArchivedAt is null).ToList();
    }

    /// <summary>How long to wait before sending a part again when Ample POS was briefly unavailable; doubled each time.</summary>
    public TimeSpan RetryDelay { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>How many times a preview is sent again after Ample POS was briefly unavailable.</summary>
    public int PreviewRetries { get; init; } = 3;

    /// <summary>Unreachable, or a gateway answering for it (502, 503, 504): Ample POS restarting for an update, usually.</summary>
    private static bool Unavailable(AmpleException e) =>
        e.Status is null or HttpStatusCode.BadGateway or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout;

    public async Task<Preview> StartImportAsync(ImportFile file, string? locationId, CancellationToken cancel = default)
    {
        var body = new { kind = file.Kind, source = "qbpos", fileName = file.Name, csv = file.Csv, locationId };
        HttpResponseMessage res;
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                res = await Send(HttpMethod.Post, "imports", body, cancel);
                break;
            }
            catch (AmpleException e) when (Unavailable(e) && attempt < PreviewRetries)
            {
                // A preview changes nothing in Ample POS, so sending it again is safe.
                await Task.Delay(RetryDelay * Math.Pow(2, attempt), cancel);
            }
        }
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(cancel));
        var root = doc.RootElement;
        var counts = root.GetProperty("counts");
        int N(string name) => counts.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : 0;
        return new Preview(root.GetProperty("batch").GetProperty("id").GetString()!, new PreviewCounts(N("rows"), N("create"), N("update"), N("error")));
    }

    /// <summary>How often to ask whether a big import, running in the background, is done.</summary>
    public TimeSpan CheckEvery { get; init; } = TimeSpan.FromSeconds(5);

    /// <summary>How long one "is it done yet?" check may take before it counts as a missed answer.</summary>
    public TimeSpan CheckWait { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary>
    /// Runs the import. A small one answers with its result; a big one runs in the
    /// background (202) and its status is checked until it's done or stopped.
    /// </summary>
    public async Task<CommitResult> CommitAsync(string batchId, IProgress<TimeSpan>? running = null, CancellationToken cancel = default)
    {
        HttpResponseMessage res;
        AmpleException? notStarted = null;
        try
        {
            res = await Send(HttpMethod.Post, $"imports/{batchId}/commit", null, cancel);
            if (res.StatusCode != HttpStatusCode.Accepted) return await Read<CommitResult>(res, cancel);
        }
        catch (Exception e) when (!cancel.IsCancellationRequested && (e is OperationCanceledException || e is AmpleException { Status: null } || e is AmpleException { Status: >= (HttpStatusCode)500 } || e is AmpleException { Status: HttpStatusCode.Conflict }))
        {
            // The website can give up waiting while Ample POS has started the import, and an
            // earlier try may have run it already: ask how it's doing before calling it failed.
            notStarted = e as AmpleException ?? new AmpleException("Ample POS didn’t answer.");
        }
        var started = DateTime.UtcNow;
        var first = notStarted is not null;
        var missed = 0;
        while (true)
        {
            if (!first)
            {
                await Task.Delay(CheckEvery, cancel);
                running?.Report(DateTime.UtcNow - started);
            }
            first = false;
            string body;
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            wait.CancelAfter(CheckWait);
            try
            {
                body = await (await Send(HttpMethod.Get, $"imports/{batchId}/status", null, wait.Token)).Content.ReadAsStringAsync(wait.Token);
                missed = 0;
            }
            catch (Exception e) when (!cancel.IsCancellationRequested && (e is OperationCanceledException || e is AmpleException { Status: null } || e is AmpleException { Status: >= (HttpStatusCode)500 }))
            {
                // The import carries on without us; a blip in the connection, or a check that
                // gets no answer, isn't the end of it. Only Stop ends the wait.
                if (++missed >= 12)
                {
                    var why = e is OperationCanceledException ? "no answer" : e.Message;
                    throw new AmpleException($"Lost touch with Ample POS while the import was running ({why}). Check Import & export on the website to see whether it finished.");
                }
                continue;
            }
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            switch (root.GetProperty("status").GetString())
            {
                case "committed":
                    return root.GetProperty("result").Deserialize<CommitResult>(Json)!;
                case "running":
                    continue;
                case "preview" when notStarted is not null && !(root.TryGetProperty("error", out var pe) && pe.ValueKind == JsonValueKind.String):
                    // It never started: the first answer was the real one.
                    throw notStarted;
                default:
                    var error = root.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;
                    var why = (error ?? "The import stopped before it finished.").TrimEnd();
                    if (!why.EndsWith('.') && !why.EndsWith('!') && !why.EndsWith('?')) why += ".";
                    if (root.TryGetProperty("interrupted", out var cut) && cut.ValueKind == JsonValueKind.True) throw new ImportInterruptedException(why);
                    throw new AmpleException(why.Contains("Nothing from it was saved", StringComparison.Ordinal) ? why : $"{why} Nothing from it was saved.");
            }
        }
    }

    public async Task<ReconciliationSummary> ReconciliationAsync(CancellationToken cancel = default)
    {
        using var doc = JsonDocument.Parse(await (await Send(HttpMethod.Get, "migration/reconciliation", null, cancel)).Content.ReadAsStringAsync(cancel));
        return doc.RootElement.GetProperty("summary").Deserialize<ReconciliationSummary>(Json)!;
    }

    private async Task<HttpResponseMessage> Send(HttpMethod method, string path, object? body, CancellationToken cancel)
    {
        using var req = new HttpRequestMessage(method, path);
        if (body is not null) req.Content = JsonContent.Create(body, options: Json);
        HttpResponseMessage res;
        try
        {
            res = await http.SendAsync(req, cancel);
        }
        catch (HttpRequestException e)
        {
            throw new AmpleException($"Couldn’t reach Ample POS at {SiteAddress}: {e.Message}");
        }
        if (res.IsSuccessStatusCode) return res;
        var text = await res.Content.ReadAsStringAsync(cancel);
        string? message = null;
        try
        {
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.TryGetProperty("message", out var m))
                message = m.ValueKind == JsonValueKind.Array ? string.Join("; ", m.EnumerateArray().Select(x => x.ToString())) : m.ToString();
        }
        catch (JsonException)
        {
        }
        throw new AmpleException(res.StatusCode switch
        {
            HttpStatusCode.Unauthorized when path.EndsWith("pair", StringComparison.Ordinal) => message ?? "That code didn’t work.",
            HttpStatusCode.Unauthorized => "Ample POS no longer accepts this Assistant (it may have been removed). Connect again with a new code.",
            _ => message ?? $"Ample POS answered {(int)res.StatusCode} {res.ReasonPhrase}",
        }, res.StatusCode);
    }

    private static async Task<T> Read<T>(HttpResponseMessage res, CancellationToken cancel) =>
        (await res.Content.ReadFromJsonAsync<T>(Json, cancel)) ?? throw new AmpleException("Ample POS sent an empty answer.");

    public void Dispose() => http.Dispose();
}
