using System.Net;
using System.Text;
using AmpleMigration;
using Xunit;

namespace AmpleMigration.Tests;

/// <summary>
/// A part that can't be previewed (Ample POS restarting for an update, say) is sent
/// again, and is never left out quietly when importing everything.
/// </summary>
public class PreviewRetryTests
{
    private sealed class Answers(params (HttpStatusCode Status, string Body)[] answers) : HttpMessageHandler
    {
        private readonly Queue<(HttpStatusCode, string)> queue = new(answers);
        public List<string> Asked { get; } = new();

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            Asked.Add($"{request.Method} {request.RequestUri!.AbsolutePath}");
            var (status, body) = queue.Dequeue();
            return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    private sealed class SyncProgress(List<string> log) : IProgress<string>
    {
        public void Report(string value) => log.Add(value);
    }

    private static AmpleClient Client(Answers answers) =>
        new("https://amplepos.net", "key", answers) { CheckEvery = TimeSpan.FromMilliseconds(1), RetryDelay = TimeSpan.FromMilliseconds(1) };

    private static string Previewed(string id) => $$$"""{"batch":{"id":"{{{id}}}"},"counts":{"rows":2,"create":2,"update":0,"error":0}}""";
    private const string Committed = """{"created":2,"updated":0,"failed":0,"failures":[]}""";
    private static ImportFile Sales(int part) => new("sales", $"QuickBooks POS sales (part {part} of 2)", "csv", 2);

    [Fact]
    public async Task A_preview_that_meets_a_bad_gateway_is_sent_again()
    {
        var answers = new Answers((HttpStatusCode.BadGateway, "<html>502</html>"), (HttpStatusCode.ServiceUnavailable, ""), (HttpStatusCode.Created, Previewed("b1")));
        using var client = Client(answers);
        var preview = await client.StartImportAsync(Sales(1), "loc");
        Assert.Equal("b1", preview.BatchId);
        Assert.Equal(3, answers.Asked.Count);
    }

    [Fact]
    public async Task A_real_error_is_not_sent_again()
    {
        var answers = new Answers((HttpStatusCode.BadRequest, """{"message":"Choose a location"}"""));
        using var client = Client(answers);
        var e = await Assert.ThrowsAsync<AmpleException>(() => client.StartImportAsync(Sales(1), null));
        Assert.Equal("Choose a location", e.Message);
        Assert.Single(answers.Asked);
    }

    [Fact]
    public async Task A_part_that_could_not_be_previewed_is_logged_and_sent_again_by_import_everything()
    {
        // Part 2's preview fails four times (Ample POS restarting), so it has no preview.
        var answers = new Answers(
            (HttpStatusCode.Created, Previewed("b1")),
            (HttpStatusCode.BadGateway, ""),
            (HttpStatusCode.BadGateway, ""),
            (HttpStatusCode.BadGateway, ""),
            (HttpStatusCode.BadGateway, ""),
            // Import everything: part 1, then part 2 sent again and imported.
            (HttpStatusCode.OK, Committed),
            (HttpStatusCode.Created, Previewed("b2")),
            (HttpStatusCode.OK, Committed));
        using var client = Client(answers);
        var migration = new Migration(client);
        var log = new List<string>();
        var uploaded = await migration.PreviewAsync([Sales(1), Sales(2)], "loc", new SyncProgress(log));
        Assert.Contains(log, l => l.StartsWith("QuickBooks POS sales (part 2 of 2): couldn’t be previewed (Ample POS answered 502"));
        Assert.Equal(["QuickBooks POS sales (part 2 of 2)"], Migration.NotPreviewed(uploaded).Select(u => u.File.Name));
        Assert.True(Migration.CanImport(uploaded));

        await migration.CommitAsync(uploaded, new SyncProgress(log));
        Assert.All(uploaded, u => Assert.NotNull(u.Result));
        Assert.All(uploaded, u => Assert.Null(u.Error));
        Assert.Contains(log, l => l == "Sending QuickBooks POS sales (part 2 of 2) again (2 rows)…");
        Assert.Equal(["POST /api/imports/b1/commit", "POST /api/imports", "POST /api/imports/b2/commit"], answers.Asked.Skip(5));
        Assert.False(Migration.CanImport(uploaded));
    }
}
