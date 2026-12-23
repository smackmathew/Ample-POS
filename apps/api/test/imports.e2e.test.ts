import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, Client, createTestApp } from './helpers';

let app: INestApplication;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

const QB_ITEMS = [
  'Item Number,Item Name,Item Description,Attribute,Size,Department Name,Regular Price,Average Unit Cost,UPC,Alternate Lookup,Qty 1',
  '1001,Rain Jacket,Rain jacket,Navy,L,Outerwear,129.00,54.25,012345678905,RJ-NAVY-L,8',
  '1002,Rain Jacket,Rain jacket,Navy,M,Outerwear,129.00,54.25,012345678912,,3',
  '1003,Gift wrap,,,,Services,3.00,,,,',
  '1004,Mug,,,,Kitchen,,2.10,,,5',
].join('\r\n');

async function shop() {
  const owner = await Client.signIn(app);
  await owner.createBusiness();
  for (const m of ['catalog', 'inventory', 'pos', 'customers', 'purchasing', 'gift-cards', 'loyalty', 'reporting'])
    await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
  const store = (await owner.post('/locations', { name: 'Main', timezone: 'UTC' }).expect(201)).body;
  return { owner, store };
}

const onHand = async (owner: Client, locationId: string) =>
  Object.fromEntries(
    ((await owner.get(`/inventory/levels?locationId=${locationId}`).expect(200)).body.levels as { sku: string | null; onHand: number }[])
      .filter((l) => l.sku)
      .map((l) => [l.sku, l.onHand]),
  );

describe('importing from QuickBooks POS', () => {
  it('previews, imports items with stock, updates on a second import, and undoes both', async () => {
    const { owner, store } = await shop();
    const preview = (
      await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201)
    ).body;
    expect(preview.counts).toMatchObject({ rows: 4, create: 3, update: 0, error: 1 });
    expect(preview.batch.mapping).toMatchObject({ sku: 'Item Number', price: 'Regular Price', onHand: 'Qty 1' });
    expect(preview.planned.find((p: { line: number }) => p.line === 5)).toMatchObject({ action: 'error', errors: ['No price'] });
    // Nothing is in the catalog until the import runs.
    expect((await owner.get('/catalog/products').expect(200)).body.products ?? (await owner.get('/catalog/products').expect(200)).body).toHaveLength(0);

    const result = (await owner.post(`/imports/${preview.batch.id}/commit`).expect(200)).body;
    expect(result).toMatchObject({ created: 3, updated: 0, failed: 1, stockSet: 2 });
    expect(result.failures).toEqual([{ line: 5, error: 'No price' }]);

    // Matrix items became one product with two variants; barcodes and stock came along.
    const jacket = (await owner.get('/catalog/lookup?code=RJ-NAVY-L').expect(200)).body;
    expect(JSON.stringify(jacket)).toContain('Navy / L');
    const products = (await owner.get('/catalog/products?limit=50').expect(200)).body;
    const list = products.products ?? products;
    expect(list.map((p: { name: string }) => p.name).sort()).toEqual(['Gift wrap', 'Rain Jacket']);
    expect(list.find((p: { name: string }) => p.name === 'Rain Jacket').variants).toHaveLength(2);
    expect(await onHand(owner, store.id)).toMatchObject({ '1001': 8, '1002': 3 });

    // A second export from QuickBooks POS with new prices and counts updates the same items.
    const again = QB_ITEMS.replace('129.00,54.25,012345678905,RJ-NAVY-L,8', '139.00,54.25,012345678905,RJ-NAVY-L,6');
    const second = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items-2.csv', csv: again, locationId: store.id }).expect(201))
      .body;
    expect(second.counts).toMatchObject({ create: 0, update: 3 });
    expect((await owner.post(`/imports/${second.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 0, updated: 3, stockSet: 1 });
    expect(await onHand(owner, store.id)).toMatchObject({ '1001': 6 });

    // Undo the second import: the price and the count go back.
    await owner.post(`/imports/${second.batch.id}/undo`).expect(200);
    expect(JSON.stringify((await owner.get('/catalog/lookup?code=1001').expect(200)).body)).toContain('12900');
    expect(await onHand(owner, store.id)).toMatchObject({ '1001': 8 });
    await owner.post(`/imports/${second.batch.id}/undo`).expect(409);

    // Undo the first: the products are archived, their barcodes freed, stock back to zero.
    await owner.post(`/imports/${preview.batch.id}/undo`).expect(200);
    const after = (await owner.get('/catalog/products').expect(200)).body;
    expect(after.products ?? after).toHaveLength(0);
    await owner.get('/catalog/lookup?code=RJ-NAVY-L').expect(404);
    expect(await onHand(owner, store.id)).toMatchObject({ '1001': 0, '1002': 0 });

    const history = (await owner.get('/imports').expect(200)).body;
    expect(history.map((h: { fileName: string; status: string }) => [h.fileName, h.status])).toEqual([
      ['items-2.csv', 'undone'],
      ['items.csv', 'undone'],
    ]);
  });

  it('updates an item two rows point to (a shared UPC) without slowing the import down', async () => {
    const { owner, store } = await shop();
    const first = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201))
      .body;
    await owner.post(`/imports/${first.batch.id}/commit`).expect(200);
    // Item 1099 is new in QuickBooks POS but carries the jacket's UPC: both rows land on the jacket, the later one last.
    const again = [
      QB_ITEMS.split('\r\n')[0],
      '1001,Rain Jacket,Rain jacket,Navy,L,Outerwear,130.00,54.25,012345678905,RJ-NAVY-L,8',
      ',Rain Jacket,Rain jacket,Navy,L,Outerwear,131.00,54.25,012345678905,,8',
      '1002,Rain Jacket,Rain jacket,Navy,M,Outerwear,129.00,54.25,012345678912,,3',
    ].join('\r\n');
    const second = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items-2.csv', csv: again, locationId: store.id }).expect(201))
      .body;
    const result = (await owner.post(`/imports/${second.batch.id}/commit`).expect(200)).body;
    expect(result).toMatchObject({ created: 0, updated: 3, failed: 0 });
    expect(result.notes[0]).toMatch(/0 group\(s\) turned down/);
    expect(JSON.stringify((await owner.get('/catalog/lookup?code=012345678905').expect(200)).body)).toContain('13100');
    // Undo puts the jacket back to the first import's price.
    await owner.post(`/imports/${second.batch.id}/undo`).expect(200);
    expect(JSON.stringify((await owner.get('/catalog/lookup?code=012345678905').expect(200)).body)).toContain('12900');
  });

  it('lets the columns be re-mapped before importing', async () => {
    const { owner } = await shop();
    const csv = 'Code,Title,Retail,Sale\nA1,Apron,20.00,15.00';
    const preview = (await owner.post('/imports', { kind: 'products', source: 'other', fileName: 'x.csv', csv }).expect(201)).body;
    expect(preview.batch.mapping).toMatchObject({ sku: 'Code', name: 'Title', price: 'Retail' });
    const remapped = (await owner.put(`/imports/${preview.batch.id}/mapping`, { mapping: { ...preview.batch.mapping, price: 'Sale' } }).expect(200)).body;
    expect(remapped.batch.mapping.price).toBe('Sale');
    await owner.put(`/imports/${preview.batch.id}/mapping`, { mapping: { price: 'Nope' } }).expect(400);
    await owner.post(`/imports/${preview.batch.id}/commit`).expect(200);
    expect(JSON.stringify((await owner.get('/catalog/lookup?code=A1').expect(200)).body)).toContain('1500');
  });

  it('imports customers and vendors, matching existing ones', async () => {
    const { owner } = await shop();
    await owner.post('/customers', { name: 'Ana L', email: 'ana@example.com' }).expect(201);
    const customers =
      'First Name,Last Name,Company,EMail,Phone 1,Notes\nAna,Lopez,,ANA@example.com,,VIP\nBen,Ortiz,,ben@example.com,(312) 555-0199,\n,,,,,Just a note';
    const pc = (await owner.post('/imports', { kind: 'customers', source: 'qbpos', fileName: 'customers.csv', csv: customers }).expect(201)).body;
    expect(pc.counts).toMatchObject({ create: 1, update: 1, error: 1 });
    expect((await owner.post(`/imports/${pc.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 1, updated: 1, failed: 1 });
    const list = (await owner.get('/customers').expect(200)).body;
    expect(list.map((c: { name: string }) => c.name).sort()).toEqual(['Ana Lopez', 'Ben Ortiz']);
    await owner.post(`/imports/${pc.batch.id}/undo`).expect(200);
    expect((await owner.get('/customers').expect(200)).body.map((c: { name: string }) => c.name)).toEqual(['Ana L']);

    const vendors = 'Company,First Name,Last Name,EMail,Phone 1\nAcme Supply,Jo,Park,jo@acme.example,555-123-4567';
    const pv = (await owner.post('/imports', { kind: 'suppliers', source: 'qbpos', fileName: 'vendors.csv', csv: vendors }).expect(201)).body;
    await owner.post(`/imports/${pv.batch.id}/commit`).expect(200);
    expect((await owner.get('/suppliers').expect(200)).body[0]).toMatchObject({ name: 'Acme Supply', contactName: 'Jo Park' });
  });

  it('exports in a format that imports back unchanged, and is for owners only', async () => {
    const { owner, store } = await shop();
    const first = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201))
      .body;
    await owner.post(`/imports/${first.batch.id}/commit`).expect(200);
    const exported = await owner.get(`/exports/products.csv?locationId=${store.id}`).expect(200);
    expect(exported.headers['content-type']).toContain('text/csv');
    expect(exported.headers['content-disposition']).toContain('ample-pos-products-');
    expect(exported.text).toContain('SKU,Product,Variant,Category,Price,Cost,Barcodes,On hand');
    expect(exported.text).toContain('1001,Rain Jacket,Navy / L,Outerwear,129.00,54.25,012345678905 RJ-NAVY-L,8');

    const back = (
      await owner.post('/imports', { kind: 'products', source: 'ample', fileName: 'export.csv', csv: exported.text, locationId: store.id }).expect(201)
    ).body;
    expect(back.counts).toMatchObject({ create: 0, update: 3, error: 0 });

    const staff = await owner.invite(await Client.signIn(app), 'manager');
    await staff.get('/imports').expect(403);
    await staff.get('/exports/customers.csv').expect(403);
  });

  it('imports gift card balances, loyalty points and sales history, and undoes them', async () => {
    const { owner, store } = await shop();
    // An existing card in Ample POS gets set to the file's balance.
    const existing = (await owner.post('/gift-cards', { code: 'EXIST0000001', amountMinor: 1000, note: 'Make-good' }).expect(201)).body;
    const cards = 'Gift Card #,Balance\nQBGC-0000-0001,25.00\nexist0000001,40.00\nQBGC00000001,1.00\nX1,3';
    const pg = (await owner.post('/imports', { kind: 'gift_cards', source: 'qbpos', fileName: 'cards.csv', csv: cards }).expect(201)).body;
    expect(pg.counts).toMatchObject({ create: 1, update: 1, error: 2 });
    expect((await owner.post(`/imports/${pg.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 1, updated: 1, failed: 2 });
    const balance = async (code: string) => (await owner.get(`/gift-cards/balance?code=${code}`).expect(200)).body;
    expect(await balance('QBGC00000001')).toMatchObject({ balanceMinor: 2500, status: 'active' });
    expect(await balance('EXIST0000001')).toMatchObject({ balanceMinor: 4000 });
    await owner.post(`/imports/${pg.batch.id}/undo`).expect(200);
    expect(await balance('QBGC00000001')).toMatchObject({ balanceMinor: 0, status: 'void' });
    expect(await balance('EXIST0000001')).toMatchObject({ balanceMinor: 1000 });
    expect(existing.balanceMinor).toBe(1000);

    // Points are matched to customers by email, phone or name.
    const ana = (await owner.post('/customers', { name: 'Ana Lopez', email: 'ana@example.com' }).expect(201)).body;
    const ben = (await owner.post('/customers', { name: 'Ben Ortiz', phone: '(312) 555-0199' }).expect(201)).body;
    const points = 'First Name,Last Name,EMail,Phone 1,Points\nAna,,ANA@example.com,,120\nBenjamin,,,312-555-0199,40\nCara,,,,10';
    const pl = (await owner.post('/imports', { kind: 'loyalty', source: 'qbpos', fileName: 'points.csv', csv: points }).expect(201)).body;
    expect(pl.counts).toMatchObject({ update: 2, error: 1 });
    await owner.post(`/imports/${pl.batch.id}/commit`).expect(200);
    expect((await owner.get(`/loyalty/customers/${ana.id}`).expect(200)).body.balance).toBe(120);
    expect((await owner.get(`/loyalty/customers/${ben.id}`).expect(200)).body.balance).toBe(40);
    await owner.post(`/imports/${pl.batch.id}/undo`).expect(200);
    expect((await owner.get(`/loyalty/customers/${ana.id}`).expect(200)).body.balance).toBe(0);

    // Sales history shows in reports and on the customer, without touching stock.
    const history = [
      'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax,Customer,EMail',
      '2001,3/14/2024,1001,Rain Jacket,2,258.00,20.64,Ana Lopez,ana@example.com',
      '2001,3/14/2024,,Gift wrap,1,3.00,0.24,Ana Lopez,ana@example.com',
      '2002,3/15/2024,,Mug,1,(4.00),,,',
    ].join('\n');
    const noPlace = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv: history }).expect(201)).body;
    expect(noPlace.planned[0].errors).toContain('Choose the location these sales were made at');
    await owner.post(`/imports/${noPlace.batch.id}/commit`).expect(400);
    const ps = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv: history, locationId: store.id }).expect(201)).body;
    expect(ps.counts).toMatchObject({ create: 3, error: 0 });
    expect((await owner.post(`/imports/${ps.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 3, receipts: 2, linkedCustomers: 2 });
    const report = (await owner.get('/reports/sales?from=2024-03-01&to=2024-03-31').expect(200)).body;
    expect(report.totals).toMatchObject({ salesCount: 2, grossMinor: 25800 + 2064 + 300 + 24 - 400, importedMinor: 25800 + 2064 + 300 + 24 - 400 });
    expect(report.topProducts[0]).toMatchObject({ description: 'Rain Jacket', quantity: 2, revenueMinor: 25800 });
    const customer = (await owner.get(`/customers/${ana.id}`).expect(200)).body;
    expect(customer.importedHistory).toEqual([
      { receipt: '2001', soldOn: '2024-03-14', items: 3, totalMinor: 25800 + 2064 + 300 + 24, description: 'Rain Jacket, Gift wrap' },
    ]);
    await owner.post(`/imports/${ps.batch.id}/undo`).expect(200);
    expect((await owner.get('/reports/sales?from=2024-03-01&to=2024-03-31').expect(200)).body.totals.salesCount).toBe(0);
  });

  it('drops stray NUL characters from old records instead of failing the file', async () => {
    const { owner, store } = await shop();
    const history = 'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax,Customer\n2001,3/14/2024,1001,Rain\u0000 Jacket,1,129.00,10.32,Ana\u0000';
    const ps = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv: history, locationId: store.id }).expect(201)).body;
    expect(ps.planned[0]).toMatchObject({ action: 'create', label: '2024-03-14 · 1 × Rain Jacket · $129.00' });
    expect((await owner.post(`/imports/${ps.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 1, failed: 0 });
    const items = `Item Number,Item Name,Regular Price\nN1,Mug\u0000,3.00`;
    const pi = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: items }).expect(201)).body;
    await owner.post(`/imports/${pi.batch.id}/commit`).expect(200);
    expect(JSON.stringify((await owner.get('/catalog/lookup?code=N1').expect(200)).body)).toContain('"Mug"');
  });

  it('undoes every import at once, newest first, so the data can be imported fresh', async () => {
    const { owner, store } = await shop();
    const kept = (await owner.post('/customers', { name: 'Walk-in Wanda' }).expect(201)).body;
    const run = async (kind: string, fileName: string, csv: string, locationId?: string) => {
      const pv = (await owner.post('/imports', { kind, source: 'qbpos', fileName, csv, locationId }).expect(201)).body;
      await owner.post(`/imports/${pv.batch.id}/commit`).expect(200);
      return pv.batch.id as string;
    };
    await run('products', 'items.csv', QB_ITEMS, store.id);
    await run('products', 'items-again.csv', QB_ITEMS.replace('129.00,54.25,012345678905', '139.00,54.25,012345678905'), store.id);
    await run('customers', 'customers.csv', 'First Name,Last Name,EMail\nAna,Lopez,ana@example.com\nBen,Ortiz,ben@example.com');
    const history = 'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax,Customer,EMail\n2001,3/14/2024,1001,Rain Jacket,1,129.00,10.32,Ana Lopez,ana@example.com';
    await run('sales', 'sales.csv', history, store.id);
    // One undone by hand already; Undo all skips it.
    const vendors = await run('suppliers', 'vendors.csv', 'Company\nAcme Supply');
    await owner.post(`/imports/${vendors}/undo`).expect(200);

    expect((await owner.get('/imports/undo-all').expect(200)).body).toEqual({ run: null, remaining: 4 });
    const started = (await owner.post('/imports/undo-all').expect(202)).body;
    expect(started).toMatchObject({ status: 'running', total: 4, undone: 0 });
    let status = (await owner.get('/imports/undo-all').expect(200)).body;
    for (let i = 0; i < 100 && status.run.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await owner.get('/imports/undo-all').expect(200)).body;
    }
    expect(status).toMatchObject({ run: { status: 'done', total: 4, undone: 4, kept: 0, error: null }, remaining: 0 });

    // Nothing imported is left: items archived, stock back to zero, customers and sales gone.
    const products = (await owner.get('/catalog/products').expect(200)).body;
    expect(((products.products ?? products) as { status: string }[]).filter((p) => p.status === 'active')).toHaveLength(0);
    expect(Object.values(await onHand(owner, store.id)).every((n) => n === 0)).toBe(true);
    expect((await owner.get('/customers').expect(200)).body.map((c: { id: string }) => c.id)).toEqual([kept.id]);
    expect((await owner.get('/reports/sales?from=2024-03-01&to=2024-03-31').expect(200)).body.totals.salesCount).toBe(0);
    expect(((await owner.get('/imports').expect(200)).body as { status: string }[]).every((b) => b.status === 'undone')).toBe(true);

    // Nothing left: starting again finishes straight away. A fresh import brings the items back.
    expect((await owner.post('/imports/undo-all').expect(202)).body).toMatchObject({ status: 'done', total: 0 });
    const fresh = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201)).body;
    await owner.post(`/imports/${fresh.batch.id}/commit`).expect(200);
    expect(await onHand(owner, store.id)).toMatchObject({ '1001': 8, '1002': 3 });

    const staff = await owner.invite(await Client.signIn(app), 'manager');
    await staff.post('/imports/undo-all').expect(403);
  });

  it('saves big files in groups, skipping only the rows that fail', async () => {
    const { owner } = await shop();
    // A card voided in Ample POS: importing a balance onto it fails.
    const first = (
      await owner.post('/imports', { kind: 'gift_cards', source: 'qbpos', fileName: 'one.csv', csv: 'Gift Card #,Balance\nVOID00000001,5.00' }).expect(201)
    ).body;
    await owner.post(`/imports/${first.batch.id}/commit`).expect(200);
    await owner.post(`/imports/${first.batch.id}/undo`).expect(200);

    // 1,200 cards, more than two groups, with the voided one in the middle of the second.
    const codes = Array.from({ length: 1200 }, (_, i) => (i === 700 ? 'VOID00000001' : `BULK${String(i).padStart(8, '0')}`));
    const csv = ['Gift Card #,Balance', ...codes.map((c, i) => `${c},${(i % 50) + 1}.00`)].join('\n');
    const pg = (await owner.post('/imports', { kind: 'gift_cards', source: 'qbpos', fileName: 'many.csv', csv }).expect(201)).body;
    // A heartbeat every 50 ms: it keeps beating while the import's own transaction works.
    process.env.IMPORT_HEARTBEAT_MS = '50';
    let result;
    try {
      result = (await owner.post(`/imports/${pg.batch.id}/commit`).expect(200)).body;
    } finally {
      delete process.env.IMPORT_HEARTBEAT_MS;
    }
    expect(result).toMatchObject({ created: 1199, updated: 0, failed: 1 });
    const [beat] = await adminSql()`select heartbeat_at > started_at + interval '100 milliseconds' as beat from import_batches where id = ${pg.batch.id}`;
    expect(beat).toEqual({ beat: true });
    expect(result.failures).toEqual([{ line: 702, error: 'This gift card was voided in Ample POS' }]);
    const balance = async (code: string) => (await owner.get(`/gift-cards/balance?code=${code}`).expect(200)).body;
    // Rows on both sides of the bad one, in the same group, were kept.
    expect(await balance('BULK00000699')).toMatchObject({ balanceMinor: 5000, status: 'active' });
    expect(await balance('BULK00000701')).toMatchObject({ balanceMinor: 200, status: 'active' });
    expect(await balance('BULK00001199')).toMatchObject({ balanceMinor: 5000 });
    expect(await balance('VOID00000001')).toMatchObject({ balanceMinor: 0, status: 'void' });
  });

  it('runs an import in the background when it takes longer than the request waits', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    for (const m of ['catalog', 'inventory']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
    const store = (await owner.post('/locations', { name: 'Main', timezone: 'UTC' }).expect(201)).body;
    const until = async (id: string, status: string) => {
      for (let i = 0; i < 100; i++) {
        const s = (await owner.get(`/imports/${id}/status`).expect(200)).body;
        if (s.status === status) return s;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`import ${id} never reached ${status}`);
    };
    process.env.IMPORT_COMMIT_WAIT_MS = '0';
    try {
      const preview = (
        await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201)
      ).body;
      // Items with stock counts and Inventory off: turned down before anything runs, saying which tool.
      await owner.put('/modules/inventory', { enabled: false }).expect(200);
      expect((await owner.post(`/imports/${preview.batch.id}/commit`).expect(403)).body.message).toBe('Turn on Inventory in Modules first');
      expect((await owner.get(`/imports/${preview.batch.id}/status`).expect(200)).body).toMatchObject({ status: 'preview', startedAt: null });
      await owner.put('/modules/inventory', { enabled: true }).expect(200);

      // The stock location archived meanwhile: the run fails and the import goes back to preview, with why.
      await owner.patch(`/locations/${store.id}`, { archived: true }).expect(200);
      expect((await owner.post(`/imports/${preview.batch.id}/commit`).expect(202)).body).toEqual({ status: 'running', id: preview.batch.id });
      const failed = await until(preview.batch.id, 'preview');
      expect(failed.error).toMatch(/location/i);
      expect((await owner.get('/catalog/lookup?code=1001').expect(404)).status).toBe(404);

      // Run again with the location back: it finishes in the background, and the result is kept.
      await owner.patch(`/locations/${store.id}`, { archived: false }).expect(200);
      await owner.post(`/imports/${preview.batch.id}/commit`).expect(202);
      const done = await until(preview.batch.id, 'committed');
      expect(done).toMatchObject({ error: null, result: { created: 3, failed: 1, stockSet: 2, failures: [{ line: 5, error: 'No price' }] } });
      await owner.post(`/imports/${preview.batch.id}/commit`).expect(409);
      expect((await owner.get('/imports').expect(200)).body.find((b: { id: string }) => b.id === preview.batch.id)).toMatchObject({ status: 'committed' });
    } finally {
      delete process.env.IMPORT_COMMIT_WAIT_MS;
    }
  });

  it('knows within minutes that a run was cut off by a restart, and lets it run again', async () => {
    const { owner, store } = await shop();
    const preview = (
      await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201)
    ).body;
    const sql = adminSql();
    const status = async () => (await owner.get(`/imports/${preview.batch.id}/status`).expect(200)).body;

    // Started hours ago but still beating: a long import that's alive. It isn't run a second time.
    await sql`update import_batches set status = 'running', started_at = now() - interval '3 hours', heartbeat_at = now() - interval '10 seconds' where id = ${preview.batch.id}`;
    expect(await status()).toMatchObject({ status: 'running', error: null });
    expect((await status()).interrupted).toBeUndefined();
    await owner.post(`/imports/${preview.batch.id}/commit`).expect(409);

    // Its heartbeat stopped a few minutes ago: the process running it is gone.
    await sql`update import_batches set heartbeat_at = now() - interval '3 minutes' where id = ${preview.batch.id}`;
    const cut = await status();
    expect(cut).toMatchObject({ status: 'preview', interrupted: true });
    expect(cut.error).toMatch(/restarted while this import ran/);
    expect((await owner.post(`/imports/${preview.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 3, failed: 1 });
    expect(await status()).toMatchObject({ status: 'committed', error: null });
  });

  it('imports an Excel workbook straight from QuickBooks POS, dates included', async () => {
    const { owner, store } = await shop();
    const xlsx = readFileSync(join(__dirname, 'fixtures/qbpos-items.xlsx')).toString('base64');
    const preview = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.xlsx', xlsx, locationId: store.id }).expect(201)).body;
    expect(preview.batch.mapping).toMatchObject({ sku: 'Item Number', price: 'Regular Price', onHand: 'Qty 1' });
    expect(preview.counts).toMatchObject({ rows: 4, create: 4, error: 0 });
    await owner.post(`/imports/${preview.batch.id}/commit`).expect(200);
    expect(JSON.stringify((await owner.get('/catalog/lookup?code=012345678905').expect(200)).body)).toContain('Navy / L');
    expect(await onHand(owner, store.id)).toMatchObject({ '1001': 8, '1002': 3 });

    const sales = readFileSync(join(__dirname, 'fixtures/qbpos-sales.xlsx')).toString('base64');
    const ps = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.xlsx', xlsx: sales, locationId: store.id }).expect(201)).body;
    expect(ps.counts).toMatchObject({ create: 2, error: 0 });
    expect(ps.planned.map((p: { label: string }) => p.label.slice(0, 10))).toEqual(['2024-03-14', '2024-03-15']);

    // Not a workbook, or both kinds of file at once.
    const junk = await owner
      .post('/imports', { kind: 'products', source: 'qbpos', fileName: 'old.xls', xlsx: Buffer.from('not excel').toString('base64') })
      .expect(400);
    expect(junk.body.message).toContain('.xlsx');
    await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'x', xlsx, csv: 'a,b' }).expect(400);
  });

  it('takes files over 100 KB (a real item list)', async () => {
    const { owner } = await shop();
    const lines = ['Item Number,Item Name,Item Description,Department Name,Regular Price,Average Unit Cost'];
    for (let i = 0; i < 3000; i++)
      lines.push(`${10000 + i},Item ${i},A fairly long description of item number ${i} for testing,Department ${i % 20},${(i % 90) + 9}.99,4.50`);
    const csv = lines.join('\n');
    expect(csv.length).toBeGreaterThan(250_000);
    const preview = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'big.csv', csv }).expect(201)).body;
    expect(preview.counts).toMatchObject({ rows: 3000, create: 3000, error: 0 });
  });

  it('reconciles what the files said against what Ample POS has, and keeps the owner’s sign-off', async () => {
    const { owner, store } = await shop();
    const empty = (await owner.get('/migration/reconciliation').expect(200)).body;
    expect(empty).toMatchObject({ imports: [], signoff: null });
    await owner.post('/migration/sign-off', {}).expect(409);

    const items = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: QB_ITEMS, locationId: store.id }).expect(201))
      .body;
    await owner.post(`/imports/${items.batch.id}/commit`).expect(200);
    const cards = (
      await owner
        .post('/imports', {
          kind: 'gift_cards',
          source: 'qbpos',
          fileName: 'cards.csv',
          csv: 'Gift Card #,Balance\nQBGC-0000-0001,25.00\nQBGC-0000-0002,10.50',
        })
        .expect(201)
    ).body;
    await owner.post(`/imports/${cards.batch.id}/commit`).expect(200);
    const history =
      'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax\n2001,3/14/2024,1001,Rain Jacket,2,258.00,20.64\n2001,3/14/2024,,Gift wrap,1,3.00,0.24\n2002,3/15/2024,,Mug,1,12.00,0.96';
    const sales = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv: history, locationId: store.id }).expect(201))
      .body;
    await owner.post(`/imports/${sales.batch.id}/commit`).expect(200);

    // Straight after importing, everything matches.
    const report = (await owner.get('/migration/reconciliation').expect(200)).body;
    expect(report.imports.map((i: { fileName: string }) => i.fileName)).toEqual(['items.csv', 'cards.csv', 'sales.csv']);
    expect(report.summary).toMatchObject({ imports: 3, differences: 0 });
    expect(report.summary.matching).toBe(report.summary.checks);
    const byKey = (i: number) =>
      Object.fromEntries(report.imports[i].checks.map((c: { key: string; file: number; ample: number }) => [c.key, [c.file, c.ample]]));
    // Three items (the one without a price was skipped), 11 units: 8 jackets at $54.25 cost, 3 more, and 5 mugs at $2.10 (the mug had no price, so was skipped).
    expect(report.imports[0]).toMatchObject({ location: 'Main', rows: 4, skippedRows: 1 });
    expect(byKey(0)).toEqual({ items: [3, 3], units: [11, 11], cost_value: [11 * 5425, 11 * 5425], retail_value: [11 * 12900, 11 * 12900] });
    expect(byKey(1)).toEqual({ cards: [2, 2], balance: [3550, 3550] });
    expect(byKey(2)).toEqual({
      lines: [3, 3],
      receipts: [2, 2],
      total: [25800 + 2064 + 300 + 24 + 1200 + 96, 25800 + 2064 + 300 + 24 + 1200 + 96],
      tax: [2064 + 24 + 96, 2064 + 24 + 96],
    });

    // Someone changes a price and stock moves: the report says where.
    const sql = adminSql();
    await sql`update product_variants set price_minor = 13900 where sku = '1001' and tenant_id = ${owner.tenantId!}`;
    await sql.end();
    const variant = (await owner.get('/catalog/lookup?code=1002').expect(200)).body;
    const variantId = variant.variant?.id ?? variant.id;
    await owner.post('/inventory/adjustments', { locationId: store.id, note: 'Damaged', lines: [{ variantId, quantityDelta: -1 }] }).expect((r) => {
      if (r.status >= 300) throw new Error(`adjustment failed ${r.status} ${JSON.stringify(r.body)}`);
    });
    const after = (await owner.get('/migration/reconciliation').expect(200)).body;
    const products = after.imports[0];
    expect(products.checks.find((c: { key: string }) => c.key === 'units')).toMatchObject({ file: 11, ample: 10, ok: false });
    expect(products.differences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ item: '1001 · Rain Jacket (Navy / L)', problem: 'Price', file: '129.00', ample: '139.00' }),
        expect.objectContaining({ item: '1002 · Rain Jacket (Navy / M)', problem: 'On hand', file: '3', ample: '2' }),
      ]),
    );

    // The owner signs off; the report is kept with the sign-off.
    const signed = (await owner.post('/migration/sign-off', { note: 'Jacket repriced on purpose; one damaged' }).expect(200)).body;
    expect(signed.signoff).toMatchObject({ note: 'Jacket repriced on purpose; one damaged' });
    const csv = await owner.get('/migration/reconciliation.csv').expect(200);
    expect(csv.headers['content-disposition']).toContain('ample-pos-reconciliation-');
    expect(csv.text).toContain('items.csv,products,Units on hand,11,10,-1,no');
    expect(csv.text).toContain('Gift card balances owed,35.50,35.50,0.00,yes');
    expect(csv.text).toContain('1001 · Rain Jacket (Navy / L),Price,129.00,139.00');

    const staff = await owner.invite(await Client.signIn(app), 'manager');
    await staff.get('/migration/reconciliation').expect(403);
    await staff.post('/migration/sign-off', {}).expect(403);
  });

  it('skips sales already imported when the same file comes again, and reports only the latest import of a file', async () => {
    const { owner, store } = await shop();
    const history =
      'Receipt #,Date,Item Number,Item Name,Qty,Ext Price,Tax\n2001,3/14/2024,,Gift wrap,1,3.00,0.24\n2001,3/14/2024,,Gift wrap,1,3.00,0.24\n2002,3/15/2024,,Mug,1,12.00,0.96';
    const send = async (csv: string) => {
      const p = (await owner.post('/imports', { kind: 'sales', source: 'qbpos', fileName: 'sales.csv', csv, locationId: store.id }).expect(201)).body;
      return (await owner.post(`/imports/${p.batch.id}/commit`).expect(200)).body;
    };
    expect(await send(history)).toMatchObject({ created: 3 });
    // The same file again, with one new receipt: only the new line goes in.
    const again = await send(`${history}\n2003,3/16/2024,,Card,1,4.00,0.32`);
    expect(again).toMatchObject({ created: 1 });
    expect(again.notes).toEqual(['3 sales lines were already in Ample POS from an earlier import and were skipped.']);
    const sql = adminSql();
    const [row] = await sql`select count(*)::int as n from sales_history where tenant_id = ${owner.tenantId!}`;
    await sql.end();
    expect(row?.n).toBe(4);

    const report = (await owner.get('/migration/reconciliation').expect(200)).body;
    expect(report.imports).toHaveLength(1);
    const checks = Object.fromEntries(report.imports[0].checks.map((c: { key: string; file: number; ample: number }) => [c.key, [c.file, c.ample]]));
    const total = 300 + 24 + 300 + 24 + 1200 + 96 + 400 + 32;
    expect(checks).toEqual({ lines: [4, 4], receipts: [3, 3], total: [total, total], tax: [24 + 24 + 96 + 32, 24 + 24 + 96 + 32] });
  });
});
