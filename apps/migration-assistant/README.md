# Ample POS Migration Assistant

A Windows app that reads a QuickBooks POS company through Intuit's QuickBooks
POS SDK and brings it into Ample POS through the same imports as a file upload
(preview, undo and the reconciliation report included). It only reads
QuickBooks POS; nothing there is changed.

- `src/AmpleMigration.Core`: qbposXML requests and parsing, turning records
  into the columns of QuickBooks POS's own list exports, splitting long lists
  (20,000 rows per import, never splitting the sizes of one item), and the
  Ample POS API client. Cross-platform and unit-tested.
- `src/AmpleMigration.App`: the Windows app (WinForms, 32-bit, because the
  SDK's request processor `QBPOSXMLRPLib.RequestProcessor` is a 32-bit COM
  component). Published as one self-contained `.exe`, so stores don't need
  .NET installed.
- `tests/AmpleMigration.Tests`: xUnit. `LiveTests` runs the whole flow against
  a running Ample POS when `AMPLE_TEST_SITE` and `AMPLE_TEST_CODE` are set.

## What it reads

| QuickBooks POS (SDK query) | Becomes in Ample POS |
|---|---|
| `DepartmentQuery`, `ItemInventoryQuery` (ItemNumber, Desc1, Desc2, Attribute, Size, DepartmentListID, Price1, Price2–5, Cost, OrderCost, VendorListID, ReorderPoint, UPC, ALU, QuantityOnHand) | Products with variants, categories, prices and level prices, costs, barcodes, stock and reorder points at the chosen store, and each item's supplier with its order cost |
| `CustomerQuery` (FirstName, LastName, CompanyName, EMail, Phone, Notes, StoreCredit, AccountBalance, AccountLimit, PriceLevelNumber, CustomerDiscPercent) | Customers with store credit, charge account balance and limit, price level and discount |
| `VendorQuery` (CompanyName, FirstName, LastName, EMail, Phone) | Suppliers |
| `SalesReceiptQuery`, a month at a time (TxnDateRangeFilter) | Sales history: one line per item; the receipt's tax shared over its lines; returns negative; voided receipts left out |

The window is a four-step wizard (one page per step, Back and Next) that opens at
1860 × 1140 (smaller on smaller screens) with each step centered, styled like the website: rounded fields and buttons, navy and green, larger text.
Progress: on steps 3 and 4 a box shows the step (for example "Reading sales
history, step 4 of 4"), what it's on ("Week of 7 Apr 2026 · 3,412 receipts so
far · week 18 of 104"), a bar for the whole read, and a clock that says when
QuickBooks POS is still working on a slow piece. Sending and importing show a
moving bar and the current step.

Reading in pieces: QuickBooks POS runs out of memory (0x8000FFFF) building one
huge answer, so items, customers and vendors are read a year at a time by
creation date (`TimeCreatedRangeFilter`), asking only for the fields the
Assistant uses (`IncludeRetElement`), and sales a week at a time, also with
just the fields it uses (whole receipts if QuickBooks POS leaves the lines
out). QuickBooks POS holds on to memory within a session, so when it runs out
the Assistant ends the session, starts a new one and splits the piece in half
(down to a day); it also starts a new session every 25 sales requests. It gives
up after 6 failures in a row, naming the day it couldn't read. If a filter or
the field list is refused, that list is read the old way.

Connection: `OpenConnection("AmplePOSMigrationAssistant", "Ample POS Migration Assistant")`
(QuickBooks POS 19 refuses an empty application ID with 0x8004560C), then
`BeginSession("Computer Name=…;Company Data=…;Version=…")`, qbposXML 3.0
requests through `ProcessRequest`.

## Pairing

Import & export → *Make a pairing code* gives a code valid once for 15 minutes.
The Assistant trades it (`POST /api/migration/assistant/pair`) for an API key
that can only import (`data.manage`), named after the PC. The key is stored for
the Windows user, encrypted with DPAPI. Remove it in API & webhooks when done.

## Build

```sh
dotnet test tests/AmpleMigration.Tests
dotnet publish src/AmpleMigration.App -c Release -o publish   # works on Linux too
```

The Dockerfile builds it on every deploy and puts it in the web app's
`public/downloads`, where the Import & export page offers it.

## First test on a real store PC (QuickBooks POS 18 or 19)

The SDK formats come from Intuit's documentation; this checks them on a real
company. Use a copy of the company, or a test business in Ample POS.

1. In Ample POS (a test business is best): Locations → add a store. Import &
   export → *Download the Migration Assistant*, then *Make a pairing code*.
2. On the QuickBooks POS PC, open QuickBooks POS on the company and sign in as
   an administrator. Run the Assistant.
3. Step 1, *Connect Ample POS to QB POS*: type the code → *Connect*. The
   address is always https://amplepos.net (shown, not edited; the
   `AMPLE_POS_SITE` environment variable points it elsewhere for testing).
   The plug icon joins up and turns green, and it says *Connected*. → *Next*.
4. Step 2: the computer that holds the company data (the server
   workstation), the company data name exactly as QuickBooks POS shows it,
   and the version. → *Next*.
5. Step 3: tick everything, sales since a recent month (keeps the first test
   quick) → *Read from QuickBooks POS*. QuickBooks POS asks whether to allow
   the Assistant the first time: allow it. → *Next: check and import*.
6. Step 4: the preview runs by itself on the way in (it saves nothing).
   Compare the counts with QuickBooks POS (number of items, customers,
   vendors). *Import everything* turns green when it can run: choose it, then
   open the migration report. *Preview again* re-runs the preview.
7. Whatever happens, choose *Save diagnostic file…* (bottom left) and send it
   over; *Show details* opens the log. It holds
   each request, QuickBooks POS's status answers and the first three records
   of each kind, with names, emails, phones and addresses masked. If a field
   is named differently in your version, that file shows it.

Things to look at in particular: department names on products, matrix items
(attribute/size) becoming one product with variants, the on-hand quantity, level
prices and vendors on items, store credit and account balances on customers, and
whether sales came in month by month or the log says the date filter was refused.
