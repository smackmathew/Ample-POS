namespace AmpleMigration;

/// <summary>One file sent to Ample POS, and what happened to it.</summary>
public sealed class UploadedFile(ImportFile file)
{
    public ImportFile File { get; } = file;
    public Preview? Preview { get; set; }
    public CommitResult? Result { get; set; }
    public string? Error { get; set; }
    /// <summary>The store the part was previewed for, to send it again with.</summary>
    public string? LocationId { get; set; }
}

/// <summary>
/// The migration: builds the import files from what was read, uploads them for
/// preview (nothing changes in Ample POS yet), then imports them in an order
/// where each step finds what it needs (departments travel with items; vendors
/// and customers before sales history).
/// </summary>
public sealed class Migration(AmpleClient ample)
{
    /// <summary>
    /// True when something hasn't been imported yet and has a preview, or failed to preview
    /// (it's sent again first): what "Import everything" would import.
    /// </summary>
    public static bool CanImport(IReadOnlyList<UploadedFile>? uploaded) => uploaded?.Any(ToImport) == true;

    private static bool ToImport(UploadedFile u) => u.Result is null && (u.Preview is not null || u.Error is not null);

    /// <summary>Parts that couldn't be previewed.</summary>
    public static IReadOnlyList<UploadedFile> NotPreviewed(IReadOnlyList<UploadedFile>? uploaded) =>
        uploaded?.Where(u => u.Preview is null && u.Error is not null).ToList() ?? [];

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
            // Stock is set at the chosen store; sales history is recorded there too.
            var u = new UploadedFile(file) { LocationId = file.Kind is "products" or "sales" ? itemsLocationId : null };
            uploaded.Add(u);
            progress?.Report($"Sending {file.Name} ({file.Rows:N0} rows)…");
            try
            {
                u.Preview = await ample.StartImportAsync(file, u.LocationId, cancel);
            }
            catch (AmpleException e)
            {
                u.Error = e.Message;
                progress?.Report($"{file.Name}: couldn’t be previewed ({e.Message}). Import everything sends it again first.");
            }
        }
        return uploaded;
    }

    private static string Elapsed(TimeSpan t) => t.TotalMinutes >= 1 ? $"{(int)t.TotalMinutes} min {t.Seconds} s" : $"{(int)t.TotalSeconds} s";

    /// <summary>How many times a part is started again after Ample POS restarted under it.</summary>
    public int MaxRestarts { get; init; } = 2;

    public async Task CommitAsync(IEnumerable<UploadedFile> files, IProgress<string>? progress = null, CancellationToken cancel = default)
    {
        foreach (var u in files.Where(ToImport))
        {
            cancel.ThrowIfCancellationRequested();
            try
            {
                // A part that couldn't be previewed (Ample POS was restarting, say) is sent again
                // first, so nothing is left out quietly.
                if (u.Preview is null)
                {
                    progress?.Report($"Sending {u.File.Name} again ({u.File.Rows:N0} rows)…");
                    u.Preview = await ample.StartImportAsync(u.File, u.LocationId, cancel);
                    u.Error = null;
                }
                progress?.Report($"Importing {u.File.Name}…");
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
