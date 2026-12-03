using System.Net;
using System.Text;
using AmpleMigration;
using Xunit;

namespace AmpleMigration.Tests;

/// <summary>A big import runs on Ample POS in the background; the Assistant checks back until it's done.</summary>
public class BackgroundImportTests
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

    private static AmpleClient Client(Answers answers) => new("https://amplepos.net", "key", answers) { CheckEvery = TimeSpan.FromMilliseconds(1) };

    [Fact]
    public async Task A_small_import_answers_straight_away()
    {
        var answers = new Answers((HttpStatusCode.OK, """{"created":3,"updated":1,"failed":0,"failures":[]}"""));
        using var client = Client(answers);
        Assert.Equal(new CommitResult(3, 1, 0), await client.CommitAsync("b1"));
        Assert.Single(answers.Asked);
    }

    [Fact]
    public async Task A_big_import_is_checked_on_until_done_through_a_lost_answer()
    {
        var answers = new Answers(
            (HttpStatusCode.Accepted, """{"status":"running","id":"b1"}"""),
            (HttpStatusCode.OK, """{"status":"running"}"""),
            (HttpStatusCode.BadGateway, "{}"),
            (HttpStatusCode.OK, """{"status":"committed","result":{"created":20000,"updated":0,"failed":2,"failures":[]}}"""));
        using var client = Client(answers);
        Assert.Equal(new CommitResult(20000, 0, 2), await client.CommitAsync("b1"));
        Assert.Equal(new[] { "POST /api/imports/b1/commit", "GET /api/imports/b1/status", "GET /api/imports/b1/status", "GET /api/imports/b1/status" }, answers.Asked);
    }

    [Fact]
    public async Task A_run_that_stopped_says_why()
    {
        var answers = new Answers(
            (HttpStatusCode.Accepted, """{"status":"running","id":"b1"}"""),
            (HttpStatusCode.OK, """{"status":"preview","error":"Turn on Inventory first."}"""));
        using var client = Client(answers);
        var e = await Assert.ThrowsAsync<AmpleException>(() => client.CommitAsync("b1"));
        Assert.Equal("Turn on Inventory first. Nothing from it was saved.", e.Message);
    }
}
