namespace AmpleMigration;

/// <summary>One file sent to Ample POS, and what happened to it.</summary>
public sealed class UploadedFile(ImportFile file)
{
    public ImportFile File { get; } = file;
    public Preview? Preview { get; set; }
    public CommitResult? Result { get; set; }
    public string? Error { get; set; }
}

/// <summary>
/// The migration: builds the import files from what was read, uploads them for
/// preview (nothing changes in Ample POS yet), then imports them in an order
/// where each step finds what it needs (departments travel with items; vendors
/// and customers before sales history).
/// </summary>
public sealed class Migration(AmpleClient ample)
{
    /// <summary>True when something has a preview and hasn't been imported yet: what "Import everything" would import.</summary>
    public static bool CanImport(IReadOnlyList<UploadedFile>? uploaded) => uploaded?.Any(u => u.Preview is not null && u.Result is null) == true;

    public static IReadOnlyList<ImportFile> Files(QbposData data, ReadOptions options)
    {
        var files = new List<ImportFile>();
        if (options.Items) files.AddRange(ImportFiles.Items(data));
        if (options.Vendors) files.AddRange(ImportFiles.Vendors(data));
        if (options.Customers) files.AddRange(ImportFiles.Customers(data));
        if (options.Sales) files.AddRange(ImportFiles.Sales(data));
        return files;
    }

    public async Task<IReadOnlyList<UploadedFile>> PreviewAsync(IEnumerable<ImportFile> files, string? itemsLocationId, IProgress<string>? progress = null, CancellationToken cancel = default)
    {
        var uploaded = new List<UploadedFile>();
        foreach (var file in files)
        {
            cancel.ThrowIfCancellationRequested();
            var u = new UploadedFile(file);
            uploaded.Add(u);
            progress?.Report($"Sending {file.Name} ({file.Rows:N0} rows)…");
            try
            {
                // Stock is set at the chosen store; sales history is recorded there too.
                var location = file.Kind is "products" or "sales" ? itemsLocationId : null;
                u.Preview = await ample.StartImportAsync(file, location, cancel);
            }
            catch (AmpleException e)
            {
                u.Error = e.Message;
            }
        }
        return uploaded;
    }

    private static string Elapsed(TimeSpan t) => t.TotalMinutes >= 1 ? $"{(int)t.TotalMinutes} min {t.Seconds} s" : $"{(int)t.TotalSeconds} s";

    /// <summary>How many times a part is started again after Ample POS restarted under it.</summary>
    public int MaxRestarts { get; init; } = 2;

    public async Task CommitAsync(IEnumerable<UploadedFile> files, IProgress<string>? progress = null, CancellationToken cancel = default)
    {
        foreach (var u in files.Where(f => f.Preview is not null && f.Result is null))
        {
            cancel.ThrowIfCancellationRequested();
            progress?.Report($"Importing {u.File.Name}…");
            try
            {
                // A big file runs on Ample POS for a few minutes; say it's still going.
                var name = u.File.Name;
                var running = new Progress<TimeSpan>(t => progress?.Report($"Importing {name}… still working ({Elapsed(t)}). Big files take a few minutes."));
                // Ample POS restarting (an update, for example) cuts a run off without saving
                // anything; start that part again, a couple of times at most.
                for (var restarts = 0; ; restarts++)
                {
                    try
                    {
                        u.Result = await ample.CommitAsync(u.Preview!.BatchId, running, cancel);
                        break;
                    }
                    catch (ImportInterruptedException) when (restarts < MaxRestarts)
                    {
                        progress?.Report($"{name}: Ample POS restarted while this ran (nothing was saved). Starting it again…");
                    }
                }
                if (u.Result.Seconds is { } seconds) progress?.Report($"{name}: done in {Elapsed(TimeSpan.FromSeconds(seconds))} on Ample POS.");
                foreach (var note in u.Result.Notes ?? []) progress?.Report($"{name}: {note}");
            }
            catch (AmpleException e)
            {
                u.Error = e.Message;
                // Later steps depend on earlier ones (sales need items); stop here.
                throw new AmpleException($"{u.File.Name}: {e.Message}");
            }
        }
    }
}
