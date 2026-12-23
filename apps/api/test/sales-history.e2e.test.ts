import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, unique } from './helpers';

let app: INestApplication;
beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app.close();
});

async function shop() {
  const owner = await Client.signIn(app);
  await owner.createBusiness('Corner Shop');
  for (const m of ['catalog', 'pos', 'customers']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
  const store = (await owner.post('/locations', { name: 'Main St', timezone: 'America/Chicago', taxRateBps: 1000 }).expect(201)).body;
  const mug = (await owner.post('/catalog/products', { name: 'Mug', variants: [{ priceMinor: 1000, sku: unique('M'), trackInventory: false }] }).expect(201)).body
    .variants[0];
  const ana = (await owner.post('/customers', { name: 'Ana Lopez', email: `${unique('ana')}@example.com` }).expect(201)).body;
  const register = (await owner.post('/registers/sessions', { locationId: store.id, openingFloatMinor: 0 }).expect(201)).body;
  return { owner, store, mug, ana, register };
}

describe('sales history', () => {
  it('lists Ample POS sales and imported sales together, newest first, with filters, pages and totals', async () => {
    const { owner, store, mug, ana, register } = await shop();
    // Two sales rung up here: one paid in cash for Ana, one voided.
    const unpaid = (await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, customerId: ana.id, lines: [{ variantId: mug.id, quantity: 2 }] }).expect(201))
      .body;
    await owner.post(`/sales/${unpaid.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 5000 }).expect(201);
    const paid = (await owner.get(`/sales/${unpaid.id}`).expect(200)).body;
    expect(paid.status).toBe('completed');
    const voided = (await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, lines: [{ variantId: mug.id, quantity: 1 }] }).expect(201)).body;
    await owner.post(`/sales/${voided.id}/void`).expect(201);
    // Still open: not a sale yet, so not listed.
    await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, lines: [{ variantId: mug.id, quantity: 1 }] }).expect(201);
    // Two receipts imported from QuickBooks POS.
    const csv = [
      'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax,Customer,EMail',
      `2001,3/14/2024,1001,Rain Jacket,2,258.00,20.64,Ana Lopez,${ana.email}`,
      `2001,3/14/2024,,Gift wrap,1,3.00,0.24,Ana Lopez,${ana.email}`,
      '2002,3/15/2024,,Mug,1,4.00,0.32,,',
    ].join('\n');
    const batch = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv, locationId: store.id }).expect(201)).body.batch;
    await owner.post(`/imports/${batch.id}/commit`).expect(200);

    const all = (await owner.get('/sales-history').expect(200)).body;
    expect(all.rows.map((r: { source: string; receipt: string }) => [r.source, r.receipt])).toEqual([
      ['ample', null],
      ['ample', String(paid.receiptNumber)],
      ['imported', '2002'],
      ['imported', '2001'],
    ]);
    expect(all.rows[1]).toMatchObject({
      customerName: 'Ana Lopez',
      cashier: expect.any(String),
      paymentMethods: ['cash'],
      items: 2,
      taxMinor: 200,
      totalMinor: 2200,
      status: 'completed',
      locationName: 'Main St',
      dateOnly: false,
    });
    expect(all.rows[0]).toMatchObject({ status: 'voided', paymentMethods: [] });
    const jacket = all.rows[3];
    expect(jacket).toMatchObject({
      customerId: ana.id,
      customerName: 'Ana Lopez',
      cashier: null,
      items: 3,
      taxMinor: 2088,
      totalMinor: 25800 + 300 + 2088,
      dateOnly: true,
      description: 'Rain Jacket, Gift wrap',
    });
    // Voided sales are listed but not counted in the total.
    expect(all.summary).toEqual({ sales: 4, totalMinor: 2200 + 25800 + 300 + 2088 + 400 + 32, taxMinor: 200 + 2088 + 32, refundedMinor: 0 });

    // Filters.
    const only = async (qs: string) => (await owner.get(`/sales-history?${qs}`).expect(200)).body.rows.map((r: { receipt: string }) => r.receipt);
    expect(await only('source=imported')).toEqual(['2002', '2001']);
    expect(await only('q=2001')).toEqual(['2001']);
    expect(await only('q=ana')).toEqual([String(paid.receiptNumber), '2001']);
    expect(await only('from=2024-03-15&to=2024-03-31')).toEqual(['2002']);
    expect(await only(`customerId=${ana.id}&source=ample`)).toEqual([String(paid.receiptNumber)]);
    await owner.get('/sales-history?from=2024-04-01&to=2024-03-01').expect(400);
    await owner.get('/sales-history?q=%25').expect(200); // a % is searched for, not a wildcard

    // Pages: one at a time gives the same order, with nothing missed or repeated.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const pageRes: { body: { rows: { id: string }[]; nextCursor: string | null; summary: unknown } } = await owner
        .get(`/sales-history?limit=1${cursor ? `&cursor=${cursor}` : ''}`)
        .expect(200);
      if (cursor) expect(pageRes.body.summary).toBeNull();
      seen.push(...pageRes.body.rows.map((r) => r.id));
      cursor = pageRes.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.rows.map((r: { id: string }) => r.id));
    await owner.get('/sales-history?cursor=nonsense').expect(400);

    // An imported receipt's lines.
    const detail = (await owner.get(`/sales-history/imported/${jacket.id}`).expect(200)).body;
    expect(detail).toMatchObject({
      receipt: '2001',
      soldOn: '2024-03-14',
      locationName: 'Main St',
      customerName: 'Ana Lopez',
      lines: [
        { sku: '1001', description: 'Rain Jacket', quantity: 2, totalMinor: 25800, taxMinor: 2064 },
        { sku: null, description: 'Gift wrap', quantity: 1, totalMinor: 300, taxMinor: 24 },
      ],
      totalMinor: 25800 + 300 + 2088,
    });
    await owner.get('/sales-history/imported/abc').expect(404);

    // Staff can't see it; managers can.
    const staff = await owner.invite(await Client.signIn(app), 'staff');
    await staff.get('/sales-history').expect(403);
    const manager = await owner.invite(await Client.signIn(app), 'manager');
    expect((await manager.get('/sales-history').expect(200)).body.rows).toHaveLength(4);

    // Another business sees none of it.
    const other = await shop();
    expect((await other.owner.get('/sales-history').expect(200)).body).toMatchObject({ rows: [], summary: { sales: 0 } });
    await other.owner.get(`/sales-history/imported/${jacket.id}`).expect(404);
  });

  it('shows the cashier and how imported sales were paid, and fills them in when the same sales are sent again', async () => {
    const { owner, store } = await shop();
    const run = async (csv: string) => {
      const ps = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv, locationId: store.id }).expect(201)).body;
      return (await owner.post(`/imports/${ps.batch.id}/commit`).expect(200)).body;
    };
    // Imported before the Assistant read the cashier and tenders.
    const before = await run(
      ['Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax,Customer,EMail', '3001,5/1/2024,,Mug,1,12.00,0.96,,', '3001,5/1/2024,,Gift wrap,1,3.00,0.24,,'].join('\n'),
    );
    expect(before).toMatchObject({ created: 2 });
    const bare = (await owner.get('/sales-history').expect(200)).body.rows[0];
    expect(bare).toMatchObject({ receipt: '3001', cashier: null, paymentMethods: [] });

    // The Assistant's file now: the same receipt again with its cashier and tenders, and a new one.
    const header = 'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax,Customer,EMail,Cashier,Paid With';
    const again = await run(
      [
        header,
        '3001,5/1/2024,,Mug,1,12.00,0.96,,,Sam,"Cash, Visa"',
        '3001,5/1/2024,,Gift wrap,1,3.00,0.24,,,Sam,"Cash, Visa"',
        '3002,5/2/2024,,Mug,2,24.00,1.92,,,Lee,Check',
      ].join('\n'),
    );
    expect(again).toMatchObject({ created: 1, alreadyImported: 2, filledIn: 2 });
    const rows = (await owner.get('/sales-history').expect(200)).body.rows;
    expect(rows.map((r: { receipt: string; cashier: string; paymentMethods: string[] }) => [r.receipt, r.cashier, r.paymentMethods])).toEqual([
      ['3002', 'Lee', ['Check']],
      ['3001', 'Sam', ['Cash', 'Visa']],
    ]);
    expect((await owner.get('/sales-history?q=sam').expect(200)).body.rows.map((r: { receipt: string }) => r.receipt)).toEqual(['3001']);
    const detail = (await owner.get(`/sales-history/imported/${rows[1].id}`).expect(200)).body;
    expect(detail).toMatchObject({ cashier: 'Sam', paidWith: 'Cash, Visa' });

    // Sending it a third time changes nothing, and what's filled in is never overwritten.
    const third = await run([header, '3001,5/1/2024,,Mug,1,12.00,0.96,,,Someone else,Cash'].join('\n'));
    expect(third).toMatchObject({ created: 0, alreadyImported: 1, filledIn: 0 });
    expect((await owner.get(`/sales-history/imported/${rows[1].id}`).expect(200)).body).toMatchObject({ cashier: 'Sam', paidWith: 'Cash, Visa' });
  });
});
