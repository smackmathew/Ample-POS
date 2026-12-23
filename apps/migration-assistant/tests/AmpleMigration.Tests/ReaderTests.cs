using System.Xml.Linq;
using AmpleMigration;
using Xunit;

namespace AmpleMigration.Tests;

public class ReaderTests
{
    private static FakeQbpos Store()
    {
        var qb = new FakeQbpos();
        qb.Answers["DepartmentQuery"] = _ => FakeQbpos.Ok("DepartmentQuery", new[]
        {
            new XElement("DepartmentRet", new XElement("ListID", "D1"), new XElement("DepartmentCode", "OUT"), new XElement("DepartmentName", "Outerwear")),
            new XElement("DepartmentRet", new XElement("ListID", "D2"), new XElement("DepartmentCode", "KIT"), new XElement("DepartmentName", "Kitchen")),
        });
        qb.Answers["ItemInventoryQuery"] = _ => FakeQbpos.Ok("ItemInventoryQuery", new[]
        {
            WithExtras(FakeQbpos.Item("I1", "1001", "Rain Jacket", "Navy", "L", "D1", "129.00", "54.25", "012345678905", "RJ-NAVY-L", "8")),
            FakeQbpos.Item("I2", "1002", "Rain Jacket", "Navy", "M", "D1", "129.00", "54.25", "012345678912", null, "3"),
            FakeQbpos.Item("I3", "1004", "Mug, \"large\"", null, null, "D2", "12.50", "2.10", null, null, "5"),
        });
        qb.Answers["CustomerQuery"] = _ => FakeQbpos.Ok("CustomerQuery", new[]
        {
            new XElement("CustomerRet", new XElement("ListID", "C1"), new XElement("FirstName", "Ana"), new XElement("LastName", "Lopez"),
                new XElement("EMail", "ana@example.com"), new XElement("Phone", "(312) 555-0199"), new XElement("Notes", "VIP"),
                new XElement("AccountBalance", "150.00"), new XElement("AccountLimit", "500.00"), new XElement("PriceLevelNumber", "2"),
                new XElement("CustomerDiscPercent", "10.00"), new XElement("StoreCredit", "25.00")),
            new XElement("CustomerRet", new XElement("ListID", "C2"), new XElement("CompanyName", "Harbor Rowing Club")),
        });
        qb.Answers["VendorQuery"] = _ => FakeQbpos.Ok("VendorQuery", new[]
        {
            new XElement("VendorRet", new XElement("ListID", "V1"), new XElement("CompanyName", "Acme Supply"), new XElement("FirstName", "Jo"),
                new XElement("LastName", "Park"), new XElement("EMail", "jo@acme.example"), new XElement("Phone", "555-123-4567")),
        });
        qb.Answers["SalesReceiptQuery"] = rq =>
        {
            var range = rq.Element("TxnDateRangeFilter");
            var receipts = new[]
            {
                Receipt("T1", "2001", "2024-03-14", "C1", "Sales", null, "20.88", Line("1001", "Rain Jacket", "2", "129.00", "258.00"), Line(null, "Gift wrap", "1", "3.00", "3.00")),
                Receipt("T2", "2002", "2024-03-15", null, "Return", null, "0.96", Line("1004", "Mug", "1", "12.00", "12.00")),
                Receipt("T3", "2003", "2024-04-02", null, "Sales", "Voided", "0", Line("1004", "Mug", "1", "12.00", "12.00")),
                Receipt("T4", "2004", "2024-04-20", "C2", "Sales", null, "0", Line("1004", "Mug", "3", "12.00", null)),
            };
            if (range is null) return FakeQbpos.Ok("SalesReceiptQuery", receipts);
            var from = DateOnly.Parse(range.Element("FromTxnDate")!.Value);
            var to = DateOnly.Parse(range.Element("ToTxnDate")!.Value);
            return FakeQbpos.Ok("SalesReceiptQuery", receipts.Where(r => DateOnly.Parse(r.Element("TxnDate")!.Value) is var d && d >= from && d <= to));
        };
        return qb;
    }

    private static XElement WithExtras(XElement item)
    {
        item.SetElementValue("Price2", "99.00");
        item.SetElementValue("Price5", "75.50");
        item.SetElementValue("VendorListID", "V1");
        item.SetElementValue("OrderCost", "52.00");
        item.SetElementValue("ReorderPoint", "4");
        return item;
    }

    private static XElement Receipt(string id, string number, string date, string? customer, string type, string? state, string tax, params XElement[] lines) =>
        new("SalesReceiptRet",
            new XElement("TxnID", id), new XElement("SalesReceiptNumber", number), new XElement("TxnDate", date),
            customer is null ? null : new XElement("CustomerListID", customer), new XElement("SalesReceiptType", type),
            state is null ? null : new XElement("TxnState", state), new XElement("TaxAmount", tax), lines);

    private static XElement Line(string? number, string name, string qty, string price, string? ext) =>
        new("SalesReceiptItemRet",
            number is null ? null : new XElement("ItemNumber", number), new XElement("Desc1", name), new XElement("Qty", qty),
            new XElement("Price", price), ext is null ? null : new XElement("ExtendedPrice", ext));

    private static readonly ReadOptions All = new(true, true, true, true, new DateOnly(2024, 3, 1), new DateOnly(2024, 4, 30));

    [Fact]
    public void Sales_receipts_carry_the_cashier_and_how_they_were_paid()
    {
        var receipt = Receipt("T9", "3001", "2024-05-01", null, "Sales", null, "1.00", Line(null, "Mug", "1", "12.00", "12.00"));
        receipt.Add(new XElement("Cashier", "Sam"),
            new XElement("TenderCreditCardRet", new XElement("CardName", "Visa"), new XElement("TenderAmount", "10.00")),
            new XElement("TenderCashRet", new XElement("TenderAmount", "2.00")),
            new XElement("TenderCreditCardRet", new XElement("TenderAmount", "1.00")),
            new XElement("TenderCashRet", new XElement("TenderAmount", "0.50")));
        var parsed = QbposXml.ParseSalesReceipt(receipt);
        Assert.Equal("Sam", parsed.Cashier);
        // Cash first, then cards and the rest; a card by its name when it has one; each named once.
        Assert.Equal("Cash, Visa, Credit card", parsed.PaidWith);
        // An older receipt with neither.
        var bare = QbposXml.ParseSalesReceipt(Receipt("T8", "3000", "2024-05-01", null, "Sales", null, "0", Line(null, "Mug", "1", "12.00", "12.00")));
        Assert.Null(bare.Cashier);
        Assert.Null(bare.PaidWith);
    }

    [Fact]
    public void Requests_are_qbposxml_3_0()
    {
        var request = QbposXml.Request("ItemInventoryQuery");
        Assert.StartsWith("<?xml version=\"1.0\"?>\n<?qbposxml version=\"3.0\"?>\n<QBPOSXML>", request);
        Assert.Contains("<QBPOSXMLMsgsRq onError=\"stopOnError\">", request);
        Assert.Contains("<ItemInventoryQueryRq requestID=\"1\" />", request);
    }

    [Fact]
    public void Reads_everything_and_sales_a_week_at_a_time()
    {
        var qb = Store();
        var data = new QbposReader(qb).Read(All);
        Assert.Equal(2, data.Departments.Count);
        Assert.Equal(3, data.Items.Count);
        var i1 = data.Items[0];
        Assert.Equal(
            ("I1", "1001", "Rain Jacket", "Rain Jacket description", "Navy", "L", "D1", (decimal?)129.00m, (decimal?)54.25m, "012345678905", "RJ-NAVY-L", (decimal?)8m),
            (i1.ListId, i1.ItemNumber, i1.Name, i1.Description, i1.Attribute, i1.Size, i1.DepartmentListId, i1.Price, i1.Cost, i1.Upc, i1.Alu, i1.QuantityOnHand));
        Assert.Null(data.Items[1].Alu);
        Assert.Equal(new decimal?[] { 99m, null, null, 75.5m }, data.Items[0].LevelPrices);
        Assert.Equal(("V1", 52m, 4m), (data.Items[0].VendorListId, data.Items[0].OrderCost, data.Items[0].ReorderPoint));
        Assert.Equal((25m, 150m, 500m, 2, 10m), (data.Customers[0].StoreCredit, data.Customers[0].AccountBalance, data.Customers[0].AccountLimit, data.Customers[0].PriceLevel, data.Customers[0].DiscountPercent));
        Assert.Null(data.Customers[1].PriceLevel);
        Assert.Equal("Ana Lopez", data.Customers[0].DisplayName);
        Assert.Equal("Harbor Rowing Club", data.Customers[1].DisplayName);
        Assert.Single(data.Vendors);
        Assert.Equal(4, data.SalesReceipts.Count);
        // 1 March to 30 April: 61 days, nine weeks.
        Assert.Equal(9, qb.Requests.Count(r => r.Contains("SalesReceiptQueryRq")));
        Assert.Contains("<FromTxnDate>2024-04-26</FromTxnDate>", qb.Requests.Last());
        Assert.Contains("<ToTxnDate>2024-04-30</ToTxnDate>", qb.Requests.Last());
        Assert.Contains("<IncludeRetElement>SalesReceiptItemRet</IncludeRetElement>", qb.Requests.Last());
        var ret = data.SalesReceipts.Single(r => r.TxnId == "T2");
        Assert.True(ret.IsReturn);
        Assert.True(data.SalesReceipts.Single(r => r.TxnId == "T3").IsVoided);
    }

    [Fact]
    public void Reads_all_sales_once_when_the_date_filter_is_refused()
    {
        var qb = Store();
        var inner = qb.Answers["SalesReceiptQuery"];
        qb.Answers["SalesReceiptQuery"] = rq => rq.Element("TxnDateRangeFilter") is null
            ? inner(rq)
            : FakeQbpos.Response("SalesReceiptQuery", "3120", "Error", "Element TxnDateRangeFilter not expected", Array.Empty<XElement>());
        var diagnostics = new Diagnostics();
        var data = new QbposReader(qb, diagnostics).Read(All with { SalesFrom = new DateOnly(2024, 3, 15) });
        // The 14 March receipt is before the chosen start; the rest are kept.
        Assert.Equal(new[] { "T2", "T3", "T4" }, data.SalesReceipts.Select(r => r.TxnId));
        Assert.Contains("date filter was refused", diagnostics.Report("x"));
    }

    /// <summary>Customers created over several years, answered by creation date; more than `limit` at once "runs out of memory".</summary>
    private static Func<XElement, string> CustomersByDate(int count, int limit, List<string>? seenFilters = null) => rq =>
    {
        var all = Enumerable.Range(0, count).Select(n => new XElement("CustomerRet",
            new XElement("ListID", $"C{n}"),
            new XElement("TimeCreated", new DateTime(2023, 1, 1).AddDays(n * 3).ToString("yyyy-MM-ddTHH:mm:ss")),
            new XElement("FirstName", $"Cust{n}")));
        var range = rq.Element("TimeCreatedRangeFilter");
        IEnumerable<XElement> hits = all;
        if (range is not null)
        {
            var from = DateTime.Parse(range.Element("FromTimeCreated")!.Value);
            var to = DateTime.Parse(range.Element("ToTimeCreated")!.Value);
            seenFilters?.Add($"{from:yyyy-MM-dd}..{to:yyyy-MM-dd}");
            hits = all.Where(c => DateTime.Parse(c.Element("TimeCreated")!.Value) is var t && t >= from && t <= to);
        }
        var list = hits.ToList();
        if (list.Count > limit) throw new QbposException("QuickBooks POS: Out of memory (0x8000FFFF).");
        return FakeQbpos.Ok("CustomerQuery", list);
    };

    private static readonly ReadOptions CustomersOnly = new(false, true, false, false, new DateOnly(2024, 1, 1), new DateOnly(2024, 1, 31));

    [Fact]
    public void Reads_lists_a_year_at_a_time_asking_only_for_the_fields_it_uses()
    {
        var qb = Store();
        qb.Answers["CustomerQuery"] = CustomersByDate(400, 1000);
        var data = new QbposReader(qb, clock: () => new DateTime(2026, 12, 1)).Read(CustomersOnly);
        Assert.Equal(400, data.Customers.Count);
        var requests = qb.Requests.Where(r => r.Contains("CustomerQueryRq")).ToList();
        // 1990 through 2026, a year each (the last one runs to two days after "today").
        Assert.Equal(2026 - 1990 + 1, requests.Count);
        Assert.Contains("<FromTimeCreated>2023-01-01T00:00:00</FromTimeCreated>", requests[33]);
        Assert.Contains("<ToTimeCreated>2023-12-31T23:59:59</ToTimeCreated>", requests[33]);
        Assert.Contains("<IncludeRetElement>CustomerDiscPercent</IncludeRetElement>", requests[0]);
        // The filter comes before the field list, as the schema requires.
        Assert.True(requests[0].IndexOf("TimeCreatedRangeFilter", StringComparison.Ordinal) < requests[0].IndexOf("IncludeRetElement", StringComparison.Ordinal));
    }

    [Fact]
    public void Splits_a_year_that_QuickBooks_POS_runs_out_of_memory_on()
    {
        var qb = Store();
        var filters = new List<string>();
        // 500 customers, 3 days apart, from 2023 into 2027; at most 50 per answer.
        qb.Answers["CustomerQuery"] = CustomersByDate(500, 50, filters);
        var diagnostics = new Diagnostics();
        var data = new QbposReader(qb, diagnostics, () => new DateTime(2027, 6, 1)).Read(CustomersOnly);
        Assert.Equal(500, data.Customers.Count);
        Assert.Equal(500, data.Customers.Select(c => c.ListId).Distinct().Count());
        Assert.Contains("reading it in two halves", diagnostics.Report("x"));
    }

    [Fact]
    public void Gives_up_after_a_limited_number_of_splits()
    {
        var qb = Store();
        qb.Answers["CustomerQuery"] = _ => throw new QbposException("QuickBooks POS: Out of memory (0x8000FFFF).");
        var e = Assert.Throws<QbposException>(() => new QbposReader(qb, clock: () => new DateTime(2026, 12, 1)).Read(CustomersOnly));
        Assert.Contains("Out of memory", e.Message);
        // Gives up after a few failures in a row, rather than splitting on and on.
        Assert.True(qb.Requests.Count <= QbposReader.MaxFailuresInARow + 1, $"{qb.Requests.Count} requests");
    }

    [Fact]
    public void Reads_the_whole_list_when_the_creation_date_filter_is_refused()
    {
        var qb = Store();
        var inner = CustomersByDate(40, 1000);
        qb.Answers["CustomerQuery"] = rq => rq.Element("TimeCreatedRangeFilter") is null
            ? inner(rq)
            : FakeQbpos.Response("CustomerQuery", "3120", "Error", "Element TimeCreatedRangeFilter not expected", Array.Empty<XElement>());
        var diagnostics = new Diagnostics();
        var data = new QbposReader(qb, diagnostics, () => new DateTime(2026, 12, 1)).Read(CustomersOnly);
        Assert.Equal(40, data.Customers.Count);
        Assert.Contains("creation-date filter was refused", diagnostics.Report("x"));
    }

    [Fact]
    public void Asks_for_whole_records_when_the_field_list_is_refused()
    {
        var qb = Store();
        var inner = CustomersByDate(40, 1000);
        qb.Answers["CustomerQuery"] = rq => rq.Element("IncludeRetElement") is not null
            ? FakeQbpos.Response("CustomerQuery", "3120", "Error", "Element IncludeRetElement not expected", Array.Empty<XElement>())
            : inner(rq);
        var diagnostics = new Diagnostics();
        var data = new QbposReader(qb, diagnostics, () => new DateTime(2026, 12, 1)).Read(CustomersOnly);
        Assert.Equal(40, data.Customers.Count);
        // Refused once, then never asked with a field list again.
        Assert.Single(qb.Requests, r => r.Contains("CustomerQueryRq") && r.Contains("IncludeRetElement"));
        Assert.Contains("refused IncludeRetElement", diagnostics.Report("x"));
    }

    [Fact]
    public void Splits_a_busy_sales_month()
    {
        var qb = Store();
        var inner = qb.Answers["SalesReceiptQuery"];
        // A week is too much; a few days are fine.
        qb.Answers["SalesReceiptQuery"] = rq =>
        {
            var range = rq.Element("TxnDateRangeFilter")!;
            var days = DateOnly.Parse(range.Element("ToTxnDate")!.Value).DayNumber - DateOnly.Parse(range.Element("FromTxnDate")!.Value).DayNumber;
            if (days > 3) throw new QbposException("QuickBooks POS: Out of memory (0x8000FFFF).");
            var from = DateOnly.Parse(range.Element("FromTxnDate")!.Value);
            var to = DateOnly.Parse(range.Element("ToTxnDate")!.Value);
            var all = XDocument.Parse(inner(new XElement("SalesReceiptQueryRq"))).Descendants("SalesReceiptRet")
                .Where(r => DateOnly.Parse(r.Element("TxnDate")!.Value) is var d && d >= from && d <= to);
            return FakeQbpos.Ok("SalesReceiptQuery", all);
        };
        var data = new QbposReader(qb, clock: () => new DateTime(2026, 12, 1)).Read(All with { Items = false, Customers = false, Vendors = false });
        Assert.Equal(new[] { "T1", "T2", "T3", "T4" }, data.SalesReceipts.Select(r => r.TxnId).OrderBy(x => x));
    }

    /// <summary>A store that "runs out of memory" once a session has answered too many sales requests, until it reconnects.</summary>
    private sealed class LeakyQbpos(FakeQbpos inner, int requestsPerSession) : IQbposConnection, IQbposReconnect
    {
        private int sinceConnect;
        public int Reconnects { get; private set; }

        public string ProcessRequest(string requestXml)
        {
            if (requestXml.Contains("SalesReceiptQueryRq") && ++sinceConnect > requestsPerSession) throw new QbposException("QuickBooks POS: Out of memory (0x8000FFFF).");
            return inner.ProcessRequest(requestXml);
        }

        public void Reconnect()
        {
            Reconnects++;
            sinceConnect = 0;
        }
    }

    [Fact]
    public void Starts_a_new_session_when_QuickBooks_POS_runs_out_of_memory()
    {
        var qb = Store();
        // Memory runs out after 3 sales requests in a session.
        var leaky = new LeakyQbpos(qb, 3);
        var diagnostics = new Diagnostics();
        var data = new QbposReader(leaky, diagnostics, () => new DateTime(2026, 12, 1)).Read(All with { Items = false, Customers = false, Vendors = false });
        Assert.Equal(new[] { "T1", "T2", "T3", "T4" }, data.SalesReceipts.Select(r => r.TxnId).OrderBy(x => x));
        Assert.True(leaky.Reconnects >= 3);
        Assert.Contains("Started a new QuickBooks POS session", diagnostics.Report("x"));
    }

    [Fact]
    public void Starts_a_new_session_every_so_often_while_reading_sales()
    {
        var qb = Store();
        var leaky = new LeakyQbpos(qb, 1000);
        // About a year of sales: 53 weeks, so at least two fresh sessions beyond the first.
        new QbposReader(leaky, clock: () => new DateTime(2026, 12, 1)).Read(All with { Items = false, Customers = false, Vendors = false, SalesFrom = new DateOnly(2024, 1, 1), SalesTo = new DateOnly(2024, 12, 31) });
        Assert.True(leaky.Reconnects >= 3, $"{leaky.Reconnects} reconnects");
    }

    [Fact]
    public void Reads_whole_receipts_when_selected_fields_leave_the_lines_out()
    {
        var qb = Store();
        var inner = qb.Answers["SalesReceiptQuery"];
        qb.Answers["SalesReceiptQuery"] = rq =>
        {
            var answer = XDocument.Parse(inner(rq));
            if (rq.Element("IncludeRetElement") is not null) answer.Descendants("SalesReceiptItemRet").Remove();
            return answer.ToString();
        };
        var diagnostics = new Diagnostics();
        var data = new QbposReader(qb, diagnostics, () => new DateTime(2026, 12, 1)).Read(All with { Items = false, Customers = false, Vendors = false });
        Assert.Equal(4, data.SalesReceipts.Count);
        Assert.All(data.SalesReceipts, r => Assert.NotEmpty(r.Lines));
        Assert.Contains("left the receipt lines out", diagnostics.Report("x"));
    }

    [Fact]
    public void Says_which_day_it_could_not_read()
    {
        var qb = Store();
        qb.Answers["SalesReceiptQuery"] = _ => throw new QbposException("QuickBooks POS: Out of memory (0x8000FFFF).");
        var e = Assert.Throws<QbposException>(() =>
            new QbposReader(qb, clock: () => new DateTime(2026, 12, 1)).Read(All with { Items = false, Customers = false, Vendors = false, SalesFrom = new DateOnly(2024, 3, 14), SalesTo = new DateOnly(2024, 3, 14) }));
        Assert.Contains("14 March 2024", e.Message);
        Assert.Contains("Restart QuickBooks POS", e.Message);
    }

    private sealed class Collect<T> : IProgress<T>
    {
        public List<T> Items { get; } = new();
        public void Report(T value) => Items.Add(value);
    }

    [Fact]
    public void Reports_each_step_and_how_far_through_the_read_it_is()
    {
        var qb = Store();
        var status = new Collect<ReadStatus>();
        new QbposReader(qb, clock: () => new DateTime(2026, 12, 1)).Read(All, null, default, status);
        var seen = status.Items;
        Assert.Equal(new[] { "Reading items and stock", "Reading customers", "Reading vendors", "Reading sales history" }, seen.Select(s => s.Step).Distinct());
        Assert.All(seen, s => Assert.Equal(4, s.Steps));
        // The bar only moves forward, and ends full.
        Assert.True(seen.Zip(seen.Skip(1)).All(p => p.Second.Fraction >= p.First.Fraction - 1e-9));
        Assert.Equal(1.0, seen.Last().Fraction, 3);
        Assert.Contains(seen, s => s.Detail.StartsWith("Week of 1 Mar 2024") && s.Detail.EndsWith("week 1 of 9"));
        Assert.Contains(seen, s => s.Detail.StartsWith("Created in 2019"));
    }

    [Fact]
    public void Says_when_it_reconnects()
    {
        var qb = Store();
        var leaky = new LeakyQbpos(qb, 1000);
        var status = new Collect<ReadStatus>();
        new QbposReader(leaky, clock: () => new DateTime(2026, 12, 1)).Read(All with { Items = false, Customers = false, Vendors = false }, null, default, status);
        Assert.Contains(status.Items, s => s.Detail.StartsWith("Reconnecting to QuickBooks POS"));
    }

    [Fact]
    public void Refusals_and_empty_answers()
    {
        Assert.Empty(QbposXml.Records(FakeQbpos.Response("VendorQuery", "1", "Info", "None found", Array.Empty<XElement>()), "VendorQuery", "VendorRet"));
        var e = Assert.Throws<QbposException>(() =>
            QbposXml.Records(FakeQbpos.Response("CustomerQuery", "3200", "Error", "Permission denied", Array.Empty<XElement>()), "CustomerQuery", "CustomerRet"));
        Assert.Contains("Permission denied", e.Message);
        Assert.Throws<QbposException>(() => QbposXml.Records("not xml", "CustomerQuery", "CustomerRet"));
        Assert.Throws<QbposException>(() => QbposXml.Records(FakeQbpos.Ok("VendorQuery", Array.Empty<XElement>()), "CustomerQuery", "CustomerRet"));
    }

    [Fact]
    public void Diagnostics_mask_personal_details_and_keep_a_few_records()
    {
        var many = Enumerable.Range(1, 10).Select(i => new XElement("CustomerRet", new XElement("ListID", $"C{i}"), new XElement("FirstName", "Ana"), new XElement("EMail", "ana@example.com")));
        var sample = Diagnostics.Sample(FakeQbpos.Ok("CustomerQuery", many));
        Assert.DoesNotContain("ana@example.com", sample);
        Assert.Contains("a*** (15 characters)", sample);
        Assert.Contains("10 records in all", sample);
        Assert.Equal(3, sample.Split("<CustomerRet>").Length - 1);
    }
}
