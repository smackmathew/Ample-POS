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
            // A check that never gets an answer: it waits until it is called off.
            if (body == "no answer") return Task.Delay(Timeout.Infinite, cancel).ContinueWith(_ => new HttpResponseMessage(status), TaskContinuationOptions.OnlyOnRanToCompletion);
            return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    private static AmpleClient Client(Answers answers) =>
        new("https://amplepos.net", "key", answers) { CheckEvery = TimeSpan.FromMilliseconds(1), CheckWait = TimeSpan.FromMilliseconds(50) };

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
    public async Task A_check_that_gets_no_answer_is_tried_again_not_taken_as_stop()
    {
        var answers = new Answers(
            (HttpStatusCode.Accepted, """{"status":"running","id":"b1"}"""),
            (HttpStatusCode.OK, "no answer"),
            (HttpStatusCode.OK, "no answer"),
            (HttpStatusCode.OK, """{"status":"committed","result":{"created":20000,"updated":0,"failed":0,"failures":[]}}"""));
        using var client = Client(answers);
        Assert.Equal(new CommitResult(20000, 0, 0), await client.CommitAsync("b1"));
        Assert.Equal(4, answers.Asked.Count);
    }

    [Fact]
    public async Task Stop_still_stops_while_waiting_on_a_check()
    {
        var answers = new Answers((HttpStatusCode.Accepted, """{"status":"running","id":"b1"}"""), (HttpStatusCode.OK, "no answer"));
        using var client = new AmpleClient("https://amplepos.net", "key", answers) { CheckEvery = TimeSpan.FromMilliseconds(1), CheckWait = TimeSpan.FromMinutes(5) };
        using var stop = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => client.CommitAsync("b1", null, stop.Token));
    }

    [Fact]
    public async Task When_the_website_gives_up_on_Import_the_Assistant_asks_how_it_went()
    {
        var answers = new Answers(
            (HttpStatusCode.InternalServerError, "{}"),
            (HttpStatusCode.OK, """{"status":"running"}"""),
            (HttpStatusCode.OK, """{"status":"committed","result":{"created":11671,"updated":0,"failed":0,"seconds":41.5,"notes":["Saved in one go"],"failures":[]}}"""));
        using var client = Client(answers);
        var result = await client.CommitAsync("b1");
        Assert.Equal(new CommitResult(11671, 0, 0), result with { Seconds = null, Notes = null });
        Assert.Equal(41.5, result.Seconds);
        Assert.Equal(new[] { "Saved in one go" }, result.Notes);
        Assert.Equal(new[] { "POST /api/imports/b1/commit", "GET /api/imports/b1/status", "GET /api/imports/b1/status" }, answers.Asked);
    }

    [Fact]
    public async Task An_import_run_before_is_picked_up_not_failed()
    {
        var answers = new Answers(
            (HttpStatusCode.Conflict, """{"message":"This import has already been run"}"""),
            (HttpStatusCode.OK, """{"status":"committed","result":{"created":5,"updated":0,"failed":0,"failures":[]}}"""));
        using var client = Client(answers);
        Assert.Equal(new CommitResult(5, 0, 0), await client.CommitAsync("b1"));
    }

    [Fact]
    public async Task An_import_that_never_started_reports_the_first_answer()
    {
        var answers = new Answers((HttpStatusCode.BadGateway, "{}"), (HttpStatusCode.OK, """{"status":"preview","error":null}"""));
        using var client = Client(answers);
        var e = await Assert.ThrowsAsync<AmpleException>(() => client.CommitAsync("b1"));
        Assert.Equal("Ample POS answered 502 Bad Gateway", e.Message);
    }

    [Fact]
    public async Task A_run_that_stopped_says_why()
    {
        var answers = new Answers(
            (HttpStatusCode.Accepted, """{"status":"running","id":"b1"}"""),
            (HttpStatusCode.OK, """{"status":"preview","error":"Turn on Inventory in Tools first"}"""));
        using var client = Client(answers);
        var e = await Assert.ThrowsAsync<AmpleException>(() => client.CommitAsync("b1"));
        Assert.Equal("Turn on Inventory in Tools first. Nothing from it was saved.", e.Message);
    }
}
