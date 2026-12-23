using System.Xml.Linq;

namespace AmpleMigration;

/// <summary>
/// Where a read is, for the window: the step (one of <see cref="Steps"/>), what it's on now,
/// and how far through the whole read it is (0 to 1).
/// </summary>
public sealed record ReadStatus(string Step, int StepNumber, int Steps, string Detail, double Fraction);

/// <summary>What to read, and from when for sales.</summary>
public sealed record ReadOptions(bool Items, bool Customers, bool Vendors, bool Sales, DateOnly SalesFrom, DateOnly SalesTo, string Version = QbposXml.DefaultVersion);

/// <summary>
/// Reads a QuickBooks POS company through the SDK, in pieces small enough for
/// QuickBooks POS to answer: it runs out of memory building one huge answer.
/// <list type="bullet">
/// <item>Items, customers and vendors are read a year at a time by when they were
/// created, asking only for the fields the Assistant uses.</item>
/// <item>Sales are read a week at a time, asking only for the fields the Assistant uses.</item>
/// <item>When QuickBooks POS runs out of memory, the Assistant starts a new session (which
/// frees it) and splits the piece in half; it also starts a new session every so often.</item>
/// <item>If this QuickBooks POS refuses a filter, the list is read whole, as before.</item>
/// </list>
/// </summary>
public sealed class QbposReader(IQbposConnection connection, Diagnostics? diagnostics = null, Func<DateTime>? clock = null)
{
    /// <summary>Lists are read from this date; earlier records are in the first piece.</summary>
    public static readonly DateTime ListsFrom = new(1990, 1, 1);

    /// <summary>How many times one piece (a year of a list, a week of sales) may be split before giving up.</summary>
    public const int MaxSplitsPerPiece = 8;

    /// <summary>How many splits a whole read may make (a lost connection fails every piece).</summary>
    public const int MaxSplits = 200;

    /// <summary>Failures in a row before giving up: QuickBooks POS isn't recovering (or the connection is gone).</summary>
    public const int MaxFailuresInARow = 6;

    /// <summary>Requests between fresh sessions while reading sales: QuickBooks POS holds on to memory within a session.</summary>
    public const int RequestsPerSession = 25;

    /// <summary>Sales are read this many days at a time.</summary>
    public const int SalesDaysPerPiece = 7;

    // Only what QbposXml.Parse* reads. QuickBooks POS sends far more per record otherwise.
    public static readonly string[] ItemFields =
    {
        "ListID", "ItemNumber", "Desc1", "Desc2", "Attribute", "Size", "DepartmentListID", "Price1", "Price2", "Price3", "Price4", "Price5",
        "Cost", "UPC", "ALU", "QuantityOnHand", "VendorListID", "OrderCost", "ReorderPoint", "ReorderPointStore01",
    };
    public static readonly string[] CustomerFields =
    {
        "ListID", "FirstName", "LastName", "CompanyName", "EMail", "Phone", "Notes", "StoreCredit", "AccountBalance", "AccountLimit",
        "PriceLevelNumber", "CustomerDiscPercent",
    };
    public static readonly string[] VendorFields = { "ListID", "CompanyName", "FirstName", "LastName", "EMail", "Phone" };
    public static readonly string[] SalesFields =
    {
        "TxnID", "SalesReceiptNumber", "TxnDate", "CustomerListID", "SalesReceiptType", "TxnState", "TaxAmount", "SalesReceiptItemRet",
        "Cashier", "TenderAccountRet", "TenderCashRet", "TenderCheckRet", "TenderCreditCardRet", "TenderDebitCardRet", "TenderDepositRet",
        "TenderGiftRet", "TenderGiftCardRet",
    };

    private readonly HashSet<string> fieldsRefused = new();
    private int splits;
    private int sessionRequests;
    private IProgress<ReadStatus>? status;
    private readonly List<string> steps = new();
    private int stepIndex;
    private string currentDetail = "";

    /// <summary>Reports the step, what it's on, and how far through this step it is (0 to 1).</summary>
    private void Status(string detail, double stepFraction)
    {
        currentDetail = detail;
        CurrentStepFraction = stepFraction;
        if (status is null || steps.Count == 0) return;
        var overall = (stepIndex + Math.Clamp(stepFraction, 0, 1)) / steps.Count;
        status.Report(new ReadStatus(steps[stepIndex], stepIndex + 1, steps.Count, detail, overall));
    }

    private double CurrentStepFraction { get; set; }

    private void BeginStep(string name)
    {
        stepIndex = steps.IndexOf(name);
        Status("Starting…", 0);
    }
    private int failuresInARow;

    public QbposData Read(ReadOptions options, IProgress<string>? progress = null, CancellationToken cancel = default, IProgress<ReadStatus>? status = null)
    {
        this.status = status;
        steps.Clear();
        if (options.Items) steps.Add("Reading items and stock");
        if (options.Customers || options.Sales) steps.Add("Reading customers");
        if (options.Vendors || options.Items) steps.Add("Reading vendors");
        if (options.Sales) steps.Add("Reading sales history");
        var data = new QbposData();
        if (options.Items)
        {
            BeginStep("Reading items and stock");
            progress?.Report("Reading departments…");
            Status("Departments", 0);
            data.Departments.AddRange(Query("DepartmentQuery", "DepartmentRet", options.Version).Select(QbposXml.ParseDepartment));
            cancel.ThrowIfCancellationRequested();
            progress?.Report("Reading items and stock…");
            data.Items.AddRange(ReadList("ItemInventoryQuery", "ItemInventoryRet", ItemFields, options.Version, "items", progress, cancel).Select(QbposXml.ParseItem));
            progress?.Report($"Read {data.Items.Count:N0} items.");
        }
        cancel.ThrowIfCancellationRequested();
        // Customers are needed to name the customer on past sales, too.
        if (options.Customers || options.Sales)
        {
            BeginStep("Reading customers");
            progress?.Report("Reading customers…");
            data.Customers.AddRange(ReadList("CustomerQuery", "CustomerRet", CustomerFields, options.Version, "customers", progress, cancel).Select(QbposXml.ParseCustomer));
            progress?.Report($"Read {data.Customers.Count:N0} customers.");
        }
        cancel.ThrowIfCancellationRequested();
        // Vendors are needed to name each item's vendor, too.
        if (options.Vendors || options.Items)
        {
            BeginStep("Reading vendors");
            progress?.Report("Reading vendors…");
            data.Vendors.AddRange(ReadList("VendorQuery", "VendorRet", VendorFields, options.Version, "vendors", progress, cancel).Select(QbposXml.ParseVendor));
            progress?.Report($"Read {data.Vendors.Count:N0} vendors.");
        }
        if (options.Sales)
        {
            BeginStep("Reading sales history");
            ReadSales(data, options, progress, cancel);
        }
        if (steps.Count > 0)
        {
            stepIndex = steps.Count - 1;
            Status("Done", 1);
        }
        return data;
    }

    // Lists ------------------------------------------------------------------------

    /// <summary>A whole list, a year of creation dates at a time.</summary>
    private List<XElement> ReadList(string query, string ret, string[] fields, string version, string noun, IProgress<string>? progress, CancellationToken cancel)
    {
        var records = new List<XElement>();
        var seen = new HashSet<string>();
        void Keep(IEnumerable<XElement> found)
        {
            foreach (var r in found)
            {
                if (seen.Add(QbposXml.Text(r, "ListID") ?? Guid.NewGuid().ToString())) records.Add(r);
            }
        }

        var end = (clock?.Invoke() ?? DateTime.Now).Date.AddDays(2);
        var first = true;
        var years = end.Year - ListsFrom.Year + 1;
        for (var from = ListsFrom; from < end; from = from.AddYears(1))
        {
            cancel.ThrowIfCancellationRequested();
            var to = from.AddYears(1) < end ? from.AddYears(1) : end;
            Status($"Created in {from.Year} · {records.Count:N0} {noun} so far", (double)(from.Year - ListsFrom.Year) / years);
            try
            {
                ReadRange(query, ret, fields, version, from, to, Keep, cancel, 0);
            }
            catch (QbposException e) when (first && e.StatusCode is not null)
            {
                // This version doesn't take the date filter: read the list whole, as before.
                diagnostics?.Note($"{query} creation-date filter was refused ({e.Message}); read the whole list instead.");
                progress?.Report($"Reading all {noun} at once…");
                Status($"All {noun} at once (this version can’t read them in pieces)", 0.5);
                Keep(QueryWithFields(query, ret, fields, version, null));
                return records;
            }
            first = false;
            if (records.Count > 0) progress?.Report($"Reading {noun}… {records.Count:N0} so far");
        }
        return records;
    }

    /// <summary>Records created in [from, to); halves the range when QuickBooks POS can't answer it.</summary>
    private void ReadRange(string query, string ret, string[] fields, string version, DateTime from, DateTime to, Action<IEnumerable<XElement>> keep, CancellationToken cancel, int depth)
    {
        cancel.ThrowIfCancellationRequested();
        try
        {
            keep(QueryWithFields(query, ret, fields, version, CreatedFilter(from, to)));
        }
        catch (QbposException e) when (e.StatusCode is null && to - from > TimeSpan.FromHours(1) && depth < MaxSplitsPerPiece && splits < MaxSplits && failuresInARow < MaxFailuresInARow)
        {
            splits++;
            var mid = from + TimeSpan.FromTicks((to - from).Ticks / 2);
            diagnostics?.Note($"{query} for {from:yyyy-MM-dd HH:mm} to {to:yyyy-MM-dd HH:mm} failed ({e.Message}); starting a new session and reading it in two halves.");
            FreshSession();
            ReadRange(query, ret, fields, version, from, mid, keep, cancel, depth + 1);
            ReadRange(query, ret, fields, version, mid, to, keep, cancel, depth + 1);
        }
    }

    /// <summary>Ends the session and starts a new one, if the connection can; QuickBooks POS frees the memory it held.</summary>
    private void FreshSession()
    {
        sessionRequests = 0;
        if (connection is not IQbposReconnect reconnect) return;
        var was = currentDetail;
        Status($"Reconnecting to QuickBooks POS to free its memory… ({was})", CurrentStepFraction);
        try
        {
            reconnect.Reconnect();
            diagnostics?.Note("Started a new QuickBooks POS session.");
            Status(was, CurrentStepFraction);
        }
        catch (QbposException e)
        {
            diagnostics?.Note($"Couldn’t start a new QuickBooks POS session ({e.Message}).");
            throw;
        }
    }

    /// <summary>The creation-date filter for list queries: [from, to).</summary>
    public static IEnumerable<XElement> CreatedFilter(DateTime from, DateTime to) =>
        new[]
        {
            new XElement("TimeCreatedRangeFilter",
                new XElement("FromTimeCreated", from.ToString("yyyy-MM-ddTHH:mm:ss")),
                new XElement("ToTimeCreated", to.AddSeconds(-1).ToString("yyyy-MM-ddTHH:mm:ss"))),
        };

    /// <summary>Asks for just these fields; if QuickBooks POS refuses that, asks for whole records from then on.</summary>
    private IReadOnlyList<XElement> QueryWithFields(string query, string ret, string[] fields, string version, IEnumerable<XElement>? filter)
    {
        var parts = filter?.ToList() ?? new List<XElement>();
        if (fieldsRefused.Contains(query)) return Query(query, ret, version, parts);
        try
        {
            return Query(query, ret, version, parts.Concat(fields.Select(f => new XElement("IncludeRetElement", f))).ToList());
        }
        catch (QbposException e) when (e.StatusCode is not null)
        {
            // Try once without the field list: if that works, the field list was the problem.
            var records = Query(query, ret, version, parts);
            fieldsRefused.Add(query);
            diagnostics?.Note($"{query} refused IncludeRetElement ({e.Message}); reading whole records.");
            return records;
        }
    }

    // Sales ------------------------------------------------------------------------

    private void ReadSales(QbposData data, ReadOptions options, IProgress<string>? progress, CancellationToken cancel)
    {
        var seen = new HashSet<string>();
        void Keep(IEnumerable<XElement> found)
        {
            foreach (var r in found.Select(QbposXml.ParseSalesReceipt))
            {
                if (seen.Add(r.TxnId)) data.SalesReceipts.Add(r);
            }
        }
        // A fresh session first: reading the lists has used QuickBooks POS's memory.
        FreshSession();
        var first = true;
        var reported = "";
        var weeks = (options.SalesTo.DayNumber - options.SalesFrom.DayNumber) / SalesDaysPerPiece + 1;
        var week = 0;
        for (var from = options.SalesFrom; from <= options.SalesTo; from = from.AddDays(SalesDaysPerPiece))
        {
            cancel.ThrowIfCancellationRequested();
            var to = from.AddDays(SalesDaysPerPiece - 1);
            if (to > options.SalesTo) to = options.SalesTo;
            week++;
            Status($"Week of {from:d MMM yyyy} · {data.SalesReceipts.Count:N0} receipts so far · week {week} of {weeks}", (double)(week - 1) / weeks);
            var month = $"{from:MMMM yyyy}";
            if (month != reported)
            {
                progress?.Report($"Reading sales for {month}… {data.SalesReceipts.Count:N0} receipts so far");
                reported = month;
            }
            if (sessionRequests >= RequestsPerSession) FreshSession();
            try
            {
                ReadSalesRange(from, to, options.Version, Keep, cancel, 0);
            }
            catch (QbposException e) when (first && e.StatusCode is not null)
            {
                // This version doesn't take the date filter: read every receipt once and keep the chosen dates.
                progress?.Report("Reading all sales (this version doesn’t filter by date)…");
                Status("All sales at once (this version can’t read them by date)", 0.5);
                diagnostics?.Note("SalesReceiptQuery date filter was refused; read all receipts instead.");
                foreach (var r in Query("SalesReceiptQuery", "SalesReceiptRet", options.Version).Select(QbposXml.ParseSalesReceipt))
                {
                    if (r.Date is { } d && d >= options.SalesFrom && d <= options.SalesTo && seen.Add(r.TxnId)) data.SalesReceipts.Add(r);
                }
                progress?.Report($"Read {data.SalesReceipts.Count:N0} receipts.");
                return;
            }
            first = false;
        }
        progress?.Report($"Read {data.SalesReceipts.Count:N0} receipts.");
    }

    /// <summary>Receipts dated from..to. When QuickBooks POS runs out of memory: a new session, then the two halves, down to a day.</summary>
    private void ReadSalesRange(DateOnly from, DateOnly to, string version, Action<IEnumerable<XElement>> keep, CancellationToken cancel, int depth)
    {
        cancel.ThrowIfCancellationRequested();
        try
        {
            keep(QuerySales(from, to, version));
        }
        catch (QbposException e) when (e.StatusCode is null && depth < MaxSplitsPerPiece && splits < MaxSplits && failuresInARow < MaxFailuresInARow)
        {
            splits++;
            FreshSession();
            if (to == from)
            {
                // One day: try it once more in the new session, then give up with a clear message.
                diagnostics?.Note($"SalesReceiptQuery for {from:yyyy-MM-dd} failed ({e.Message}); trying it again in a new session.");
                try
                {
                    keep(QuerySales(from, to, version));
                    return;
                }
                catch (QbposException again) when (again.StatusCode is null)
                {
                    throw new QbposException(
                        $"QuickBooks POS ran out of memory reading the sales of {from:d MMMM yyyy}, even on their own. Restart QuickBooks POS (and the computer it runs on, if you can), then run the Assistant again. ({again.Message})");
                }
            }
            var mid = from.AddDays((to.DayNumber - from.DayNumber) / 2);
            diagnostics?.Note($"SalesReceiptQuery for {from:yyyy-MM-dd} to {to:yyyy-MM-dd} failed ({e.Message}); started a new session and reading it in two halves.");
            ReadSalesRange(from, mid, version, keep, cancel, depth + 1);
            ReadSalesRange(mid.AddDays(1), to, version, keep, cancel, depth + 1);
        }
    }

    /// <summary>
    /// Receipts dated from..to, with just the fields the Assistant uses. If QuickBooks POS leaves the
    /// lines out when asked that way, it asks for whole receipts from then on.
    /// </summary>
    private IReadOnlyList<XElement> QuerySales(DateOnly from, DateOnly to, string version)
    {
        const string query = "SalesReceiptQuery";
        var records = QueryWithFields(query, "SalesReceiptRet", SalesFields, version, DateFilter(from, to));
        if (!fieldsRefused.Contains(query) && records.Count > 0 && !records.Any(r => r.Elements("SalesReceiptItemRet").Any()))
        {
            fieldsRefused.Add(query);
            diagnostics?.Note("SalesReceiptQuery left the receipt lines out when asked for selected fields; reading whole receipts.");
            records = Query(query, "SalesReceiptRet", version, DateFilter(from, to));
        }
        return records;
    }

    /// <summary>The date filter for SalesReceiptQueryRq.</summary>
    public static IEnumerable<XElement> DateFilter(DateOnly from, DateOnly to) =>
        new[]
        {
            new XElement("TxnDateRangeFilter",
                new XElement("FromTxnDate", from.ToString("yyyy-MM-dd")),
                new XElement("ToTxnDate", to.ToString("yyyy-MM-dd"))),
        };

    private IReadOnlyList<XElement> Query(string query, string ret, string version, IEnumerable<XElement>? filter = null)
    {
        sessionRequests++;
        var request = QbposXml.Request(query, version, filter);
        string response;
        try
        {
            response = connection.ProcessRequest(request);
            failuresInARow = 0;
        }
        catch (Exception e) when (e is not QbposException)
        {
            failuresInARow++;
            diagnostics?.Record(query, request, null, e.Message);
            throw new QbposException($"QuickBooks POS couldn’t answer {query}: {e.Message}");
        }
        catch (QbposException e)
        {
            failuresInARow++;
            diagnostics?.Record(query, request, null, e.Message);
            throw;
        }
        try
        {
            var records = QbposXml.Records(response, query, ret);
            diagnostics?.Record(query, request, response, null);
            return records;
        }
        catch (QbposException e)
        {
            diagnostics?.Record(query, request, response, e.Message);
            throw;
        }
    }
}
