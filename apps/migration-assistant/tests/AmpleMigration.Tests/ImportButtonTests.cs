using AmpleMigration;
using Xunit;

namespace AmpleMigration.Tests;

/// <summary>When "Import everything" is available: something previewed, or that failed to preview, and not yet imported.</summary>
public class ImportButtonTests
{
    private static UploadedFile File(bool previewed, bool imported, string? error = null) => new(new ImportFile("customers", "Customers", "", 1))
    {
        Preview = previewed ? new Preview("b1", new PreviewCounts(1, 1, 0, 0)) : null,
        Result = imported ? new CommitResult(1, 0, 0) : null,
        Error = error,
    };

    [Fact]
    public void Available_once_something_is_previewed_and_until_it_is_imported()
    {
        Assert.False(Migration.CanImport(null));
        Assert.False(Migration.CanImport(new[] { File(false, false) }));
        Assert.True(Migration.CanImport(new[] { File(true, false) }));
        // One file failed to preview, another is ready: the ready one can still be imported.
        Assert.True(Migration.CanImport(new[] { File(false, false, "Bad file"), File(true, false) }));
        // A file that failed to preview is sent again by Import everything.
        Assert.True(Migration.CanImport(new[] { File(false, false, "Ample POS answered 502 Bad Gateway") }));
        Assert.False(Migration.CanImport(new[] { File(true, true), File(true, true) }));
    }
}
