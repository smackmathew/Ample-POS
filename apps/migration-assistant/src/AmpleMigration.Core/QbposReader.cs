using System.Xml.Linq;

namespace AmpleMigration;

/// <summary>What to read, and from when for sales.</summary>
public sealed record ReadOptions(bool Items, bool Customers, bool Vendors, bool Sales, DateOnly SalesFrom, DateOnly SalesTo, string Version = QbposXml.DefaultVersion);

/// <summary>
/// Reads a QuickBooks POS company through the SDK, in pieces small enough for
/// QuickBooks POS to answer: it runs out of memory building one huge answer.
/// <list type="bullet">
/// <item>Items, customers and vendors are read a year at a time by when they were
/// created, asking only for the fields the Assistant uses.</item>
/// <item>Sales are read a month at a time.</item>
/// <item>A piece QuickBooks POS still can't answer is split in half until it can.</item>
/// <item>If this QuickBooks POS refuses a filter, the list is read whole, as before.</item>
/// </list>
/// </summary>
public sealed class QbposReader(IQbposConnection connection, Diagnostics? diagnostics = null, Func<DateTime>? clock = null)
{
    /// <summary>Lists are read from this date; earlier records are in the first piece.</summary>
    public static readonly DateTime ListsFrom = new(1990, 1, 1);

    /// <summary>How many failed pieces to split before giving up (a lost connection fails every piece).</summary>
    public const int MaxSplits = 16;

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

    private readonly HashSet<string> fieldsRefused = new();
    private int splits;

    public QbposData Read(ReadOptions options, IProgress<string>? progress = null, CancellationToken cancel = default)
    {
        var data = new QbposData();
        if (options.Items)
        {
            progress?.Report("Reading departments…");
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
            progress?.Report("Reading customers…");
            data.Customers.AddRange(ReadList("CustomerQuery", "CustomerRet", CustomerFields, options.Version, "customers", progress, cancel).Select(QbposXml.ParseCustomer));
            progress?.Report($"Read {data.Customers.Count:N0} customers.");
        }
        cancel.ThrowIfCancellationRequested();
        // Vendors are needed to name each item's vendor, too.
        if (options.Vendors || options.Items)
        {
            progress?.Report("Reading vendors…");
            data.Vendors.AddRange(ReadList("VendorQuery", "VendorRet", VendorFields, options.Version, "vendors", progress, cancel).Select(QbposXml.ParseVendor));
            progress?.Report($"Read {data.Vendors.Count:N0} vendors.");
        }
        if (options.Sales) ReadSales(data, options, progress, cancel);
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
        for (var from = ListsFrom; from < end; from = from.AddYears(1))
        {
            cancel.ThrowIfCancellationRequested();
            var to = from.AddYears(1) < end ? from.AddYears(1) : end;
            try
            {
                ReadRange(query, ret, fields, version, from, to, Keep, cancel);
            }
            catch (QbposException e) when (first && e.StatusCode is not null)
            {
                // This version doesn't take the date filter: read the list whole, as before.
                diagnostics?.Note($"{query} creation-date filter was refused ({e.Message}); read the whole list instead.");
                progress?.Report($"Reading all {noun} at once…");
                Keep(QueryWithFields(query, ret, fields, version, null));
                return records;
            }
            first = false;
            if (records.Count > 0) progress?.Report($"Reading {noun}… {records.Count:N0} so far");
        }
        return records;
    }

    /// <summary>Records created in [from, to); halves the range when QuickBooks POS can't answer it.</summary>
    private void ReadRange(string query, string ret, string[] fields, string version, DateTime from, DateTime to, Action<IEnumerable<XElement>> keep, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        try
        {
            keep(QueryWithFields(query, ret, fields, version, CreatedFilter(from, to)));
        }
        catch (QbposException e) when (e.StatusCode is null && to - from > TimeSpan.FromHours(1) && splits < MaxSplits)
        {
            splits++;
            var mid = from + TimeSpan.FromTicks((to - from).Ticks / 2);
            diagnostics?.Note($"{query} for {from:yyyy-MM-dd HH:mm} to {to:yyyy-MM-dd HH:mm} failed ({e.Message}); reading it in two halves.");
            ReadRange(query, ret, fields, version, from, mid, keep, cancel);
            ReadRange(query, ret, fields, version, mid, to, keep, cancel);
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
        var month = new DateOnly(options.SalesFrom.Year, options.SalesFrom.Month, 1);
        var first = true;
        while (month <= options.SalesTo)
        {
            cancel.ThrowIfCancellationRequested();
            var from = month < options.SalesFrom ? options.SalesFrom : month;
            var to = month.AddMonths(1).AddDays(-1);
            if (to > options.SalesTo) to = options.SalesTo;
            progress?.Report($"Reading sales for {month:MMMM yyyy}…");
            try
            {
                ReadSalesRange(from, to, options.Version, Keep, cancel);
            }
            catch (QbposException e) when (first && e.StatusCode is not null)
            {
                // This version doesn't take the date filter: read every receipt once and keep the chosen dates.
                progress?.Report("Reading all sales (this version doesn’t filter by date)…");
                diagnostics?.Note("SalesReceiptQuery date filter was refused; read all receipts instead.");
                foreach (var r in Query("SalesReceiptQuery", "SalesReceiptRet", options.Version).Select(QbposXml.ParseSalesReceipt))
                {
                    if (r.Date is { } d && d >= options.SalesFrom && d <= options.SalesTo && seen.Add(r.TxnId)) data.SalesReceipts.Add(r);
                }
                progress?.Report($"Read {data.SalesReceipts.Count:N0} receipts.");
                return;
            }
            first = false;
            month = month.AddMonths(1);
        }
        progress?.Report($"Read {data.SalesReceipts.Count:N0} receipts.");
    }

    /// <summary>Receipts dated from..to; a busy stretch QuickBooks POS can't answer is split in half, down to a day.</summary>
    private void ReadSalesRange(DateOnly from, DateOnly to, string version, Action<IEnumerable<XElement>> keep, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        try
        {
            keep(Query("SalesReceiptQuery", "SalesReceiptRet", version, DateFilter(from, to)));
        }
        catch (QbposException e) when (e.StatusCode is null && to > from && splits < MaxSplits)
        {
            splits++;
            var mid = from.AddDays((to.DayNumber - from.DayNumber) / 2);
            diagnostics?.Note($"SalesReceiptQuery for {from:yyyy-MM-dd} to {to:yyyy-MM-dd} failed ({e.Message}); reading it in two halves.");
            ReadSalesRange(from, mid, version, keep, cancel);
            ReadSalesRange(mid.AddDays(1), to, version, keep, cancel);
        }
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
        var request = QbposXml.Request(query, version, filter);
        string response;
        try
        {
            response = connection.ProcessRequest(request);
        }
        catch (Exception e) when (e is not QbposException)
        {
            diagnostics?.Record(query, request, null, e.Message);
            throw new QbposException($"QuickBooks POS couldn’t answer {query}: {e.Message}");
        }
        catch (QbposException e)
        {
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
