using System.Diagnostics;
using System.Drawing;
using System.Text;

namespace AmpleMigration.App;

/// <summary>
/// The Assistant's window: four steps, one page each, with Back and Next.
/// 1. Connect Ample POS to QB POS (pairing code), 2. Connect to QuickBooks POS,
/// 3. Choose what to bring over and read it, 4. Check and import.
/// </summary>
public sealed class MainForm : Form
{
    /// <summary>Ample POS lives here. (AMPLE_POS_SITE overrides it for testing against another copy.)</summary>
    public static string AmpleSite =>
        Environment.GetEnvironmentVariable("AMPLE_POS_SITE") is { Length: > 0 } site ? AmpleClient.NormalizeSite(site) : "https://amplepos.net";

    private const int PageWidth = 1100;

    private readonly Settings settings = Settings.Load();
    private readonly Diagnostics diagnostics = new();
    private CancellationTokenSource? cancel;
    private QbposData? data;
    private ReadOptions? readOptions;
    private IReadOnlyList<UploadedFile>? uploaded;
    private int page;
    private bool connected;
    private bool readDone;

    // Frame
    private readonly StepBar steps = new("Connect", "QuickBooks POS", "Choose", "Import");
    private readonly Card card = new() { Dock = DockStyle.Fill };
    private readonly Panel[] pages = new Panel[4];
    private readonly Panel[] frames = new Panel[4];
    private readonly RoundButton back = new("Back", primary: false);
    private readonly RoundButton next = new("Next");
    private readonly LinkLabel showDetails = Link("Show details");
    private readonly LinkLabel saveDiagnostics = Link("Save diagnostic file…");

    // Page 1: Ample POS
    private readonly TextBox code = new() { CharacterCasing = CharacterCasing.Upper, PlaceholderText = "ABCD-EFGH" };
    private readonly RoundButton connectAmple = new("Connect");
    private readonly ConnectionIcon plug = new();
    private readonly Label connection = Theme.Label("Not connected", Theme.Big, Theme.Muted);
    private readonly Label business = Theme.Label("", Theme.Body, Theme.Muted);
    private readonly LinkLabel disconnect = Link("Connect a different business");

    // Page 2: QuickBooks POS
    private readonly TextBox computer = new();
    private readonly TextBox company = new() { PlaceholderText = "the company data name" };
    private readonly ComboBox version = new() { DropDownStyle = ComboBoxStyle.DropDownList };

    // Page 3: what to bring over
    private readonly CheckBox items = Check("Items, departments and stock");
    private readonly ComboBox location = new() { DropDownStyle = ComboBoxStyle.DropDownList };
    private readonly CheckBox customers = Check("Customers");
    private readonly CheckBox vendors = Check("Vendors (suppliers)");
    private readonly CheckBox sales = Check("Sales history since");
    private readonly DateTimePicker salesFrom = new() { Format = DateTimePickerFormat.Short };
    private readonly RoundButton read = new("Read from QuickBooks POS");

    // Page 4: check and import
    private readonly ListView results = new() { View = View.Details, FullRowSelect = true, HeaderStyle = ColumnHeaderStyle.Nonclickable, BorderStyle = BorderStyle.FixedSingle };
    // The preview runs by itself on the way to this page; "Preview again" re-runs it. Import turns green once it can run.
    private readonly RoundButton preview = new("Preview again", primary: false) { Enabled = false };
    private readonly RoundButton import = new("Import everything") { Enabled = false, Green = true };
    private readonly LinkLabel report = Link("Open the migration report in Ample POS");

    // Progress (shown on pages 3 and 4): what it's doing now, how far through, and that it's still alive.
    private readonly Panel progressBox = new() { Width = PageWidth, Height = 150, Visible = false };
    private readonly Label statusStep = Theme.Label("", Theme.Strong, Theme.Navy);
    private readonly Label statusDetail = Theme.Label("", Theme.Body, Theme.Text, PageWidth);
    private readonly ProgressBar bar = new() { Width = 760, Height = 14, Minimum = 0, Maximum = 1000, Style = ProgressBarStyle.Continuous };
    private readonly Label statusTime = Theme.Label("", Theme.Small, Theme.Muted);
    private readonly RoundButton stop = new("Stop", primary: false) { Visible = false };
    private readonly System.Windows.Forms.Timer clock = new() { Interval = 1000 };
    private DateTime startedAt;
    private DateTime lastUpdateAt;
    private bool busy;

    // The log, kept out of the way: "Show details" opens it.
    private readonly StringBuilder logText = new();
    private Form? detailsWindow;
    private TextBox? detailsBox;

    public MainForm()
    {
        // The version in the title bar: easy to check which copy is running.
        Text = $"Ample POS Migration Assistant {Application.ProductVersion.Split('+')[0]}";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Font = Theme.Body;
        // Half again the original 1240 × 760 (1860 × 1140), smaller if the screen is: never past its edges.
        var screen = Screen.FromPoint(Cursor.Position).WorkingArea;
        var width = Math.Min(1860, (int)(screen.Width * 0.94));
        var height = Math.Min(1140, (int)(screen.Height * 0.94));
        MinimumSize = new Size(Math.Min(1180, width), Math.Min(720, height));
        Size = new Size(width, height);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Theme.Page;

        version.Items.AddRange(new object[] { "19", "18", "12", "11" });
        computer.Text = settings.Computer;
        company.Text = settings.CompanyData;
        version.SelectedItem = version.Items.Contains(settings.Version) ? settings.Version : "19";
        salesFrom.Value = DateTime.Today.AddYears(-2);
        results.Font = Theme.Body;
        results.Columns.Add("What", 300);
        results.Columns.Add("Rows", 100, HorizontalAlignment.Right);
        results.Columns.Add("New", 100, HorizontalAlignment.Right);
        results.Columns.Add("Update", 100, HorizontalAlignment.Right);
        results.Columns.Add("Skipped", 100, HorizontalAlignment.Right);
        results.Columns.Add("Status", 340);
        report.Visible = false;

        pages[0] = ConnectPage();
        pages[1] = QuickBooksPage();
        pages[2] = ChoosePage();
        pages[3] = ImportPage();
        BuildProgressBox();

        // Header: title and the step bar. Footer: details links on the left, Back and Next on the right.
        var header = new Panel { Dock = DockStyle.Top, Height = 124 };
        var title = Theme.Label("Move from QuickBooks POS to Ample POS", Theme.Title, Theme.Navy);
        steps.Height = 44;
        header.Controls.Add(title);
        header.Controls.Add(steps);
        // Title and step bar centered over the page.
        void CenterHeader()
        {
            title.Location = new Point(Math.Max(32, (header.Width - title.Width) / 2), 22);
            steps.Width = steps.PreferredWidth + 8;
            steps.Location = new Point(Math.Max(32, (header.Width - steps.Width) / 2), 72);
        }
        header.Resize += (_, _) => CenterHeader();
        steps.Invalidated += (_, _) => { if (steps.Width != steps.PreferredWidth + 8) CenterHeader(); };

        var footer = new Panel { Dock = DockStyle.Bottom, Height = 76, Padding = new Padding(32, 14, 32, 18) };
        var links = new FlowLayoutPanel { Dock = DockStyle.Left, AutoSize = true, WrapContents = false, Padding = new Padding(0, 12, 0, 0) };
        links.Controls.Add(showDetails);
        links.Controls.Add(saveDiagnostics);
        var nav = new FlowLayoutPanel { Dock = DockStyle.Right, AutoSize = true, WrapContents = false, FlowDirection = FlowDirection.LeftToRight };
        nav.Controls.Add(back);
        nav.Controls.Add(next);
        next.Margin = new Padding(0);
        footer.Controls.Add(links);
        footer.Controls.Add(nav);

        var body = new Panel { Dock = DockStyle.Fill, Padding = new Padding(32, 8, 32, 0) };
        // Each page sits centered in its own frame; the frame scrolls only if the screen is too small for it.
        for (var i = 0; i < pages.Length; i++)
        {
            var flow = (FlowLayoutPanel)pages[i];
            var frame = new Panel { Dock = DockStyle.Fill, AutoScroll = true, BackColor = Color.White, Visible = false };
            frame.Controls.Add(flow);
            void Center() => flow.Location = new Point(Math.Max(0, (frame.ClientSize.Width - flow.Width) / 2) + frame.AutoScrollPosition.X,
                Math.Max(0, (frame.ClientSize.Height - flow.Height) / 2) + frame.AutoScrollPosition.Y);
            frame.Resize += (_, _) => Center();
            flow.SizeChanged += (_, _) => Center();
            frames[i] = frame;
            card.Controls.Add(frame);
        }
        body.Controls.Add(card);

        Controls.Add(body);
        Controls.Add(footer);
        Controls.Add(header);

        connectAmple.Click += async (_, _) => await Busy(ConnectAmple, "Connecting to Ample POS");
        code.KeyDown += async (_, e) =>
        {
            if (e.KeyCode != Keys.Enter) return;
            e.SuppressKeyPress = true;
            await Busy(ConnectAmple, "Connecting to Ample POS");
        };
        disconnect.LinkClicked += (_, _) => Disconnect();
        read.Click += async (_, _) => await Busy(ReadQbpos, "Reading from QuickBooks POS");
        preview.Click += async (_, _) => await Busy(SendPreview, "Sending for preview");
        import.Click += async (_, _) => await Busy(ImportAll, "Importing into Ample POS");
        back.Click += (_, _) => ShowPage(page - 1);
        next.Click += (_, _) => GoNext();
        stop.Click += (_, _) => cancel?.Cancel();
        clock.Tick += (_, _) => ShowTime();
        report.LinkClicked += (_, _) => Open($"{AmpleSite}/b/{settings.TenantId}/import/reconciliation");
        showDetails.LinkClicked += (_, _) => ShowDetails();
        saveDiagnostics.LinkClicked += (_, _) => SaveDiagnostics();
        items.CheckedChanged += (_, _) => location.Enabled = items.Checked;
        sales.CheckedChanged += (_, _) => salesFrom.Enabled = sales.Checked;
        computer.TextChanged += (_, _) => UpdateNav();
        company.TextChanged += (_, _) => UpdateNav();
        Shown += async (_, _) => await Busy(Resume, "Connecting to Ample POS");

        SetConnected(false);
        ShowPage(0);
    }

    // --- pages -----------------------------------------------------------------

    private Panel ConnectPage()
    {
        var p = Page("Connect Ample POS to QB POS",
            "In Ample POS, open Import & export and choose “Make a pairing code”. Type the code here. You only do this once on this computer.");
        var left = Column(560);
        left.Controls.Add(Caption("Ample POS address"));
        // Always amplepos.net: shown, not edited.
        var site = Theme.Label(AmpleSite, Theme.Strong, Theme.Navy);
        site.Margin = new Padding(0, 0, 0, 18);
        left.Controls.Add(site);
        left.Controls.Add(Caption("Pairing code"));
        left.Controls.Add(Row(new Field(code, 240) { Margin = new Padding(0, 0, 12, 0) }, connectAmple));

        var right = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, Margin = new Padding(60, 0, 0, 0) };
        plug.Margin = new Padding(0, 0, 0, 8);
        right.Controls.Add(plug);
        right.Controls.Add(connection);
        right.Controls.Add(business);
        right.Controls.Add(disconnect);

        var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
        row.Controls.Add(left);
        row.Controls.Add(right);
        p.Controls.Add(row);
        return p;
    }

    private Panel QuickBooksPage()
    {
        var p = Page("Connect to QuickBooks POS",
            "Run this with QuickBooks POS open and signed in as an administrator. The first time, QuickBooks POS asks whether to allow the Assistant: choose yes.");
        var col = Column(PageWidth);
        col.Controls.Add(Caption("Computer name"));
        col.Controls.Add(Hint("The computer that holds the company data (the server workstation), which may not be this one."));
        col.Controls.Add(new Field(computer, 360));
        col.Controls.Add(Caption("Company data"));
        col.Controls.Add(Hint("The name you open in QuickBooks POS."));
        col.Controls.Add(new Field(company, 360));
        col.Controls.Add(Caption("QuickBooks POS version"));
        col.Controls.Add(new Field(version, 140));
        p.Controls.Add(col);
        return p;
    }

    private Panel ChoosePage()
    {
        var p = Page("Choose what to bring over", "Nothing changes in QuickBooks POS: the Assistant only reads. Untick anything you’ve already brought over.");
        var col = Column(PageWidth);
        var stockAt = Theme.Label("stock at", Theme.Body, Theme.Muted);
        stockAt.Margin = new Padding(16, 10, 10, 0);
        col.Controls.Add(Row(items, stockAt, new Field(location, 280) { Margin = new Padding(0) }));
        col.Controls.Add(Row(customers));
        col.Controls.Add(Row(vendors));
        col.Controls.Add(Row(sales, new Field(salesFrom, 200) { Margin = new Padding(8, 0, 0, 0) }));
        read.Margin = new Padding(0, 10, 0, 0);
        col.Controls.Add(read);
        p.Controls.Add(col);
        return p;
    }

    private Panel ImportPage()
    {
        var p = Page("Check and import",
            "“Send for preview” shows what will be added or updated: nothing is saved yet. Then import. You can undo an import in Ample POS under Import & export.");
        var col = Column(PageWidth);
        results.Size = new Size(PageWidth - 60, 170);
        results.Margin = new Padding(0, 0, 0, 14);
        col.Controls.Add(results);
        report.Margin = new Padding(16, 12, 0, 0);
        col.Controls.Add(Row(preview, import, report));
        p.Controls.Add(col);
        return p;
    }

    private void BuildProgressBox()
    {
        var col = Column(PageWidth);
        col.Margin = new Padding(0);
        col.Controls.Add(statusStep);
        col.Controls.Add(statusDetail);
        bar.Margin = new Padding(0, 4, 16, 0);
        stop.Height = 36;
        col.Controls.Add(Row(bar, stop));
        statusTime.Margin = new Padding(0, 6, 0, 0);
        col.Controls.Add(statusTime);
        var divider = new Panel { Height = 1, Width = PageWidth - 60, BackColor = Theme.Line, Margin = new Padding(0, 6, 0, 14) };
        progressBox.Controls.Add(col);
        col.Location = new Point(0, 16);
        divider.Location = new Point(0, 0);
        progressBox.Controls.Add(divider);
    }

    // --- navigation -----------------------------------------------------------

    private void ShowPage(int index)
    {
        page = Math.Clamp(index, 0, pages.Length - 1);
        for (var i = 0; i < pages.Length; i++) frames[i].Visible = i == page;
        steps.Current = page;
        // The progress box follows the read (page 3) and the import (page 4).
        if (page >= 2)
        {
            pages[page].Controls.Add(progressBox);
        }
        UpdateNav();
    }

    private void UpdateNav()
    {
        back.Visible = page > 0;
        next.Visible = page < pages.Length - 1;
        next.Text = page switch
        {
            2 => "Next: check and import",
            _ => "Next",
        };
        next.Enabled = !busy && page switch
        {
            0 => connected,
            1 => !string.IsNullOrWhiteSpace(company.Text) && !string.IsNullOrWhiteSpace(computer.Text),
            2 => readDone,
            _ => false,
        };
        back.Enabled = !busy;
    }

    private void GoNext()
    {
        if (page == 1)
        {
            settings.Computer = computer.Text.Trim();
            settings.CompanyData = company.Text.Trim();
            settings.Version = (string)version.SelectedItem!;
            settings.Save();
        }
        ShowPage(page + 1);
        // Arriving at "Check and import" after a read: send the preview straight away (it saves nothing).
        if (page == 3 && readDone && uploaded is null && data is not null)
        {
            BeginInvoke(async () => await Busy(SendPreview, "Sending for preview"));
        }
    }

    private void SetConnected(bool on)
    {
        connected = on;
        plug.Connected = on;
        connection.Text = on ? "Connected" : "Not connected";
        connection.ForeColor = on ? Theme.Brand : Theme.Muted;
        business.Text = on ? $"to {settings.BusinessName}" : "Type the pairing code to connect.";
        disconnect.Visible = on;
        UpdateNav();
    }

    private void Disconnect()
    {
        settings.ApiKey = null;
        settings.TenantId = null;
        settings.BusinessName = null;
        settings.Save();
        location.Items.Clear();
        SetConnected(false);
        code.Focus();
    }

    // --- steps -----------------------------------------------------------------

    private async Task Resume(CancellationToken token)
    {
        // A key saved for another address (a test copy) doesn't count here.
        if (settings.ApiKey is null || settings.BusinessName is null || AmpleClient.NormalizeSite(settings.Site) != AmpleSite) return;
        SetConnected(true);
        await LoadLocations(token);
    }

    private async Task ConnectAmple(CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(code.Text)) throw new AmpleException("Type the pairing code from Ample POS.");
        using var client = new AmpleClient(AmpleSite);
        var pairing = await client.PairAsync(code.Text, computer.Text, token);
        settings.Site = client.SiteAddress;
        settings.TenantId = pairing.TenantId;
        settings.BusinessName = pairing.BusinessName;
        settings.ApiKey = pairing.ApiKey;
        settings.Save();
        code.Text = "";
        SetConnected(true);
        Log($"Connected to {pairing.BusinessName} at {client.SiteAddress}.");
        await LoadLocations(token);
    }

    private async Task LoadLocations(CancellationToken token)
    {
        using var client = Ample();
        var locations = await client.LocationsAsync(token);
        location.Items.Clear();
        foreach (var l in locations) location.Items.Add(new Choice(l.Id, l.Name));
        if (location.Items.Count > 0) location.SelectedIndex = 0;
        else Log("Add a location (store) in Ample POS first: stock and sales history are recorded there.");
    }

    private async Task ReadQbpos(CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(settings.CompanyData)) throw new QbposException("Type the company data name you open in QuickBooks POS (step 2).");
        readDone = false;
        readOptions = new ReadOptions(items.Checked, customers.Checked, vendors.Checked, sales.Checked, DateOnly.FromDateTime(salesFrom.Value), DateOnly.FromDateTime(DateTime.Today));
        var connectionString = QbposComConnection.ConnectionString(settings.Computer, settings.CompanyData, settings.Version);
        Log($"Connecting to QuickBooks POS ({connectionString})…");
        var progress = new Progress<string>(Log);
        var status = new Progress<ReadStatus>(ShowStatus);
        var options = readOptions;
        statusDetail.Text = $"{settings.CompanyData} on {settings.Computer}. The first connection can take half a minute.";
        data = await StaWorker.Run(() =>
        {
            using var qb = new QbposComConnection(connectionString);
            return new QbposReader(qb, diagnostics).Read(options, progress, token, status);
        });
        var files = Migration.Files(data, options);
        results.Items.Clear();
        foreach (var f in files) results.Items.Add(new ListViewItem(new[] { f.Name, f.Rows.ToString("N0"), "", "", "", "Read" }));
        uploaded = null;
        preview.Enabled = files.Count > 0;
        import.Enabled = false;
        readDone = true;
        var summary = $"Read {data.Items.Count:N0} items, {data.Customers.Count:N0} customers, {data.Vendors.Count:N0} vendors and {data.SalesReceipts.Count:N0} receipts.";
        Log(summary);
        statusDetail.Text = summary + " Choose “Next: check and import”.";
    }

    private async Task SendPreview(CancellationToken token)
    {
        if (data is null || readOptions is null) return;
        if ((readOptions.Items || readOptions.Sales) && location.SelectedItem is not Choice)
        {
            throw new AmpleException("Choose the store (location) for stock and sales history, on the “Choose” step.");
        }
        using var client = Ample();
        uploaded = await new Migration(client).PreviewAsync(Migration.Files(data, readOptions), (location.SelectedItem as Choice)?.Id, new Progress<string>(Log), token);
        ShowResults();
        import.Enabled = Migration.CanImport(uploaded);
        var missing = Migration.NotPreviewed(uploaded);
        if (missing.Count == 0)
        {
            Log("Previews are ready. Check the numbers, then choose Import everything.");
            statusDetail.Text = "Previews are ready. Check the numbers, then choose the green Import everything.";
        }
        else
        {
            var names = string.Join(", ", missing.Select(m => m.File.Name));
            Log($"{missing.Count} of {uploaded.Count} parts couldn’t be previewed: {names}. Import everything sends them again first.");
            statusDetail.Text = $"{missing.Count} part(s) couldn’t be previewed (in red below). Import everything sends them again before importing them.";
        }
    }

    private async Task ImportAll(CancellationToken token)
    {
        if (uploaded is null) return;
        var answer = MessageBox.Show(this, "Import everything into Ample POS now? You can undo each import afterwards in Ample POS, under Import & export.",
            Text, MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
        if (answer != DialogResult.OK) return;
        using var client = Ample();
        try
        {
            await new Migration(client).CommitAsync(uploaded, new Progress<string>(Log), token);
        }
        finally
        {
            ShowResults();
        }
        import.Enabled = false;
        try
        {
            var summary = await client.ReconciliationAsync(token);
            Log(summary.Checks == summary.Matching
                ? $"Done. The migration report shows all {summary.Checks} checks matching."
                : $"Done. The migration report shows {summary.Checks - summary.Matching} of {summary.Checks} checks differing; open it to see where.");
        }
        catch (Exception e) when (e is AmpleException or System.Net.Http.HttpRequestException || (e is OperationCanceledException && !token.IsCancellationRequested))
        {
            // Everything is imported; only the summary didn't come back.
            Log($"Done: everything is imported. The migration report didn’t load here ({e.Message}); open it on the website.");
        }
        report.Visible = true;
        steps.SetDone(3, true);
    }

    private void ShowResults()
    {
        if (uploaded is null) return;
        results.Items.Clear();
        foreach (var u in uploaded)
        {
            var c = u.Preview?.Counts;
            var status = u.Error ?? (u.Result is { } r ? $"Imported: {r.Created:N0} new, {r.Updated:N0} updated" : u.Preview is not null ? "Ready to import" : "");
            results.Items.Add(new ListViewItem(new[]
            {
                u.File.Name, u.File.Rows.ToString("N0"), c?.Create.ToString("N0") ?? "", c?.Update.ToString("N0") ?? "", c?.Error.ToString("N0") ?? "", status,
            }) { ForeColor = u.Error is null ? Theme.Text : Theme.Danger });
        }
    }

    // --- running ---------------------------------------------------------------

    private AmpleClient Ample()
    {
        var key = settings.ApiKey ?? throw new AmpleException("Connect Ample POS first (step 1).");
        return new AmpleClient(AmpleSite, key);
    }

    private async Task Busy(Func<CancellationToken, Task> work, string title)
    {
        cancel = new CancellationTokenSource();
        UseWaitCursor = true;
        busy = true;
        foreach (var b in new Button[] { connectAmple, read, preview, import }) b.Enabled = false;
        UpdateNav();
        startedAt = lastUpdateAt = DateTime.Now;
        // The progress box shows on the read and import pages.
        var showProgress = page >= 2;
        progressBox.Visible = showProgress;
        stop.Visible = showProgress;
        statusStep.Text = title;
        statusStep.ForeColor = Theme.Navy;
        statusDetail.Text = "";
        // Moving until there's a real measure of progress (reading QuickBooks POS reports one).
        bar.Style = ProgressBarStyle.Marquee;
        bar.MarqueeAnimationSpeed = 30;
        ShowTime();
        clock.Start();
        var failed = false;
        try
        {
            await work(cancel.Token);
        }
        catch (OperationCanceledException)
        {
            failed = true;
            Log("Stopped.");
        }
        catch (Exception e) when (e is QbposException or AmpleException)
        {
            failed = true;
            Log(e.Message);
            MessageBox.Show(this, e.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        catch (Exception e)
        {
            failed = true;
            diagnostics.Note(e.ToString());
            Log($"Something went wrong: {e.Message}");
            MessageBox.Show(this, $"Something went wrong: {e.Message}\n\nSave a diagnostic file (bottom left) and send it to Ample POS support.", Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        finally
        {
            // Each button from what's ready now (not from before the work: the preview is what makes Import possible).
            UpdateActions();
            busy = false;
            stop.Visible = false;
            UseWaitCursor = false;
            clock.Stop();
            bar.Style = ProgressBarStyle.Continuous;
            bar.Value = failed ? bar.Value : bar.Maximum;
            statusStep.Text = failed ? $"{title}: stopped" : $"{title}: done";
            statusStep.ForeColor = failed ? Theme.Danger : Theme.Brand;
            statusTime.Text = $"Took {Elapsed(DateTime.Now - startedAt)}.";
            UpdateNav();
        }
    }

    private void UpdateActions()
    {
        connectAmple.Enabled = read.Enabled = true;
        preview.Enabled = data is not null && readOptions is not null && Migration.Files(data, readOptions).Count > 0;
        import.Enabled = Migration.CanImport(uploaded);
    }

    /// <summary>Where the read is: step, what it's on, and the bar for the whole read.</summary>
    private void ShowStatus(ReadStatus s)
    {
        lastUpdateAt = DateTime.Now;
        statusStep.Text = $"{s.Step} (step {s.StepNumber} of {s.Steps})";
        statusDetail.Text = s.Detail;
        if (bar.Style != ProgressBarStyle.Continuous) bar.Style = ProgressBarStyle.Continuous;
        bar.Value = Math.Clamp((int)Math.Round(s.Fraction * bar.Maximum), 0, bar.Maximum);
        ShowTime();
    }

    /// <summary>The clock: how long it's been running, and how long since the last news (QuickBooks POS answers some pieces slowly).</summary>
    private void ShowTime()
    {
        if (!busy) return;
        var now = DateTime.Now;
        var quiet = now - lastUpdateAt;
        statusTime.Text = quiet.TotalSeconds >= 10
            ? $"Running {Elapsed(now - startedAt)} · still working on this piece ({Elapsed(quiet)})"
            : $"Running {Elapsed(now - startedAt)}";
    }

    private static string Elapsed(TimeSpan t) => t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss") : t.ToString(@"m\:ss");

    // --- details and diagnostics -----------------------------------------------

    private void Log(string line)
    {
        var entry = $"{DateTime.Now:HH:mm:ss}  {line}{Environment.NewLine}";
        logText.Append(entry);
        detailsBox?.AppendText(entry);
        // While sending or importing, the latest step is the status too.
        if (busy && bar.Style == ProgressBarStyle.Marquee)
        {
            statusDetail.Text = line;
            lastUpdateAt = DateTime.Now;
        }
    }

    private void ShowDetails()
    {
        if (detailsWindow is { IsDisposed: false })
        {
            detailsWindow.Activate();
            return;
        }
        detailsBox = new TextBox { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill, Font = new Font("Consolas", 10f), BackColor = Color.White };
        detailsBox.Text = logText.ToString();
        detailsWindow = new Form { Text = "Details", Size = new Size(820, 480), StartPosition = FormStartPosition.CenterParent, Icon = Icon, Padding = new Padding(8) };
        detailsWindow.Controls.Add(detailsBox);
        detailsWindow.FormClosed += (_, _) => detailsBox = null;
        detailsWindow.Show(this);
        detailsBox.SelectionStart = detailsBox.TextLength;
        detailsBox.ScrollToCaret();
    }

    private void SaveDiagnostics()
    {
        using var dialog = new SaveFileDialog { FileName = $"ample-migration-diagnostics-{DateTime.Now:yyyyMMdd-HHmm}.txt", Filter = "Text file|*.txt" };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        var header = $"Ample POS Migration Assistant {Application.ProductVersion.Split('+')[0]}\nQuickBooks POS version {settings.Version}\nWindows {Environment.OSVersion}\n" +
            "Names, emails, phone numbers and addresses are masked.\n\n--- log\n" + logText;
        File.WriteAllText(dialog.FileName, diagnostics.Report(header));
        Log($"Saved {dialog.FileName}");
    }

    private static void Open(string url) => Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });

    // --- building blocks -------------------------------------------------------

    /// <summary>
    /// A page: big title, a line of help, then its content. The page is the flow itself, so
    /// whatever the page adds goes below the help (not behind it).
    /// </summary>
    private static FlowLayoutPanel Page(string title, string help)
    {
        var flow = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            BackColor = Color.White,
            Padding = new Padding(0, 24, 0, 24),
        };
        var t = Theme.Label(title, Theme.Title, Theme.Navy);
        t.Margin = new Padding(0, 0, 0, 8);
        flow.Controls.Add(t);
        flow.Controls.Add(Theme.Label(help, Theme.Body, Theme.Muted, PageWidth - 40));
        flow.Controls[^1].Margin = new Padding(0, 0, 0, 32);
        return flow;
    }

    private static FlowLayoutPanel Column(int width) => new()
    {
        FlowDirection = FlowDirection.TopDown,
        WrapContents = false,
        AutoSize = true,
        MinimumSize = new Size(Math.Min(width, PageWidth), 0),
        Margin = new Padding(0),
        BackColor = Color.White,
    };

    private static FlowLayoutPanel Row(params Control[] controls)
    {
        var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = new Padding(0, 0, 0, 18), BackColor = Color.White };
        foreach (var c in controls) row.Controls.Add(c);
        return row;
    }

    private static Label Caption(string text)
    {
        var l = Theme.Label(text, Theme.Strong);
        l.Margin = new Padding(0, 4, 0, 6);
        return l;
    }

    private static Label Hint(string text)
    {
        var l = Theme.Label(text, Theme.Small, Theme.Muted, 700);
        l.Margin = new Padding(0, 0, 0, 6);
        return l;
    }

    private static CheckBox Check(string text) => new()
    {
        Text = text,
        Checked = true,
        AutoSize = true,
        Font = Theme.Body,
        ForeColor = Theme.Text,
        Margin = new Padding(0, 10, 0, 0),
        Padding = new Padding(2),
    };

    private static LinkLabel Link(string text) => new()
    {
        Text = text,
        AutoSize = true,
        Font = Theme.Body,
        LinkColor = Theme.Brand,
        ActiveLinkColor = Theme.Navy,
        LinkBehavior = LinkBehavior.HoverUnderline,
        Margin = new Padding(0, 0, 24, 0),
    };

    private sealed record Choice(string Id, string Name)
    {
        public override string ToString() => Name;
    }
}
