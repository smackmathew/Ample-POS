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
  await owner.createBusiness();
  for (const m of ['catalog', 'inventory', 'pos', 'customers', 'purchasing']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
  const store = (await owner.post('/locations', { name: 'Main', timezone: 'UTC' }).expect(201)).body;
  const product = (await owner.post('/catalog/products', { name: 'Rain Jacket', variants: [{ priceMinor: 12900, costMinor: 5425, sku: unique('RJ') }] }).expect(201)).body;
  return { owner, store, variant: product.variants[0] as { id: string; sku: string } };
}

describe('store credit and charge accounts', () => {
  it('keeps both balances as a history, with pricing set by managers', async () => {
    const { owner } = await shop();
    const ana = (await owner.post('/customers', { name: 'Ana Lopez', email: `${unique('ana')}@example.com` }).expect(201)).body;
    expect((await owner.get(`/customers/${ana.id}`).expect(200)).body).toMatchObject({ accounts: { storeCreditMinor: 0, chargeMinor: 0 }, priceLevel: null });

    await owner.post(`/customers/${ana.id}/accounts/store_credit/adjust`, { amountMinor: 2500 }).expect(400);
    expect((await owner.post(`/customers/${ana.id}/accounts/store_credit/adjust`, { amountMinor: 2500, note: 'Returned a jacket' }).expect(200)).body).toEqual({
      storeCreditMinor: 2500,
      chargeMinor: 0,
    });
    // Store credit can't go below zero; a charge account can be paid down past zero (a credit on account).
    await owner.post(`/customers/${ana.id}/accounts/store_credit/adjust`, { amountMinor: -3000, note: 'Too much' }).expect(400);
    await owner.post(`/customers/${ana.id}/accounts/charge/adjust`, { amountMinor: 15000, note: 'Opening balance' }).expect(200);
    await owner.post(`/customers/${ana.id}/accounts/nope/adjust`, { amountMinor: 1, note: 'x' }).expect(404);

    await owner.patch(`/customers/${ana.id}`, { priceLevel: 2, discountBps: 1000, chargeLimitMinor: 50000 }).expect(200);
    await owner.patch(`/customers/${ana.id}`, { priceLevel: 7 }).expect(400);
    const detail = (await owner.get(`/customers/${ana.id}`).expect(200)).body;
    expect(detail).toMatchObject({ priceLevel: 2, discountBps: 1000, chargeLimitMinor: 50000, accounts: { storeCreditMinor: 2500, chargeMinor: 15000 } });
    expect(detail.accountEntries.map((e: { account: string; amountMinor: number; note: string }) => [e.account, e.amountMinor, e.note])).toEqual([
      ['charge', 15000, 'Opening balance'],
      ['store_credit', 2500, 'Returned a jacket'],
    ]);

    // Cashiers can look, not change.
    const cashier = await owner.invite(await Client.signIn(app), 'staff');
    await cashier.get(`/customers/${ana.id}`).expect(200);
    await cashier.post(`/customers/${ana.id}/accounts/store_credit/adjust`, { amountMinor: 100, note: 'x' }).expect(403);
    await cashier.patch(`/customers/${ana.id}`, { discountBps: 5000 }).expect(403);
  });
});

describe('item details', () => {
  it('names price levels and sets level prices, suppliers and reorder points', async () => {
    const { owner, store, variant } = await shop();
    expect((await owner.get('/catalog/price-levels').expect(200)).body.map((l: { name: string }) => l.name)).toEqual(['Price 2', 'Price 3', 'Price 4', 'Price 5']);
    await owner.put('/catalog/price-levels', { levels: [{ level: 2, name: 'Wholesale' }] }).expect(200);

    const priced = (await owner.put(`/catalog/variants/${variant.id}/prices`, { prices: { '2': 9900, '3': 11000 } }).expect(200)).body;
    expect(priced.prices).toEqual({ 2: 9900, 3: 11000 });
    expect(priced.levels[0]).toEqual({ level: 2, name: 'Wholesale' });
    expect((await owner.put(`/catalog/variants/${variant.id}/prices`, { prices: { '3': null } }).expect(200)).body.prices).toEqual({ 2: 9900 });
    await owner.put(`/catalog/variants/${variant.id}/prices`, { prices: { '1': 100 } }).expect(400);

    const acme = (await owner.post('/suppliers', { name: 'Acme Supply' }).expect(201)).body;
    const north = (await owner.post('/suppliers', { name: 'North Wind' }).expect(201)).body;
    const withSuppliers = (
      await owner
        .put(`/catalog/variants/${variant.id}/suppliers`, {
          suppliers: [
            { supplierId: acme.id, supplierSku: 'AC-RJ-1', costMinor: 5200, isPrimary: true },
            { supplierId: north.id, supplierSku: null, costMinor: 5600 },
          ],
        })
        .expect(200)
    ).body;
    expect(withSuppliers.suppliers).toEqual([
      { supplierId: acme.id, name: 'Acme Supply', supplierSku: 'AC-RJ-1', costMinor: 5200, isPrimary: true },
      { supplierId: north.id, name: 'North Wind', supplierSku: null, costMinor: 5600, isPrimary: false },
    ]);
    await owner
      .put(`/catalog/variants/${variant.id}/suppliers`, {
        suppliers: [
          { supplierId: acme.id, isPrimary: true },
          { supplierId: north.id, isPrimary: true },
        ],
      })
      .expect(400);

    await owner.put(`/catalog/variants/${variant.id}/reorder-points`, { points: [{ locationId: store.id, reorderPoint: 4, reorderQuantity: 12 }] }).expect(200);
    const levels = (await owner.get(`/inventory/levels?locationId=${store.id}`).expect(200)).body.levels;
    expect(levels.find((l: { variantId: string }) => l.variantId === variant.id)).toMatchObject({ onHand: 0, reorderPoint: 4, reorderQuantity: 12, low: true });
    expect((await owner.get(`/inventory/levels?locationId=${store.id}&low=true`).expect(200)).body.levels).toHaveLength(1);
    await owner.post('/inventory/adjustments', { locationId: store.id, note: 'Delivery', lines: [{ variantId: variant.id, quantityDelta: 10 }] }).expect(201);
    expect((await owner.get(`/inventory/levels?locationId=${store.id}&low=true`).expect(200)).body.levels).toHaveLength(0);
    // Removing it.
    const cleared = (await owner.put(`/catalog/variants/${variant.id}/reorder-points`, { points: [{ locationId: store.id, reorderPoint: null }] }).expect(200)).body;
    expect(cleared.reorderPoints[0]).toMatchObject({ locationName: 'Main', reorderPoint: null, onHand: 10 });
  });
});

describe('importing them from QuickBooks POS', () => {
  it('brings in level prices, vendors, reorder points, customer balances and pricing, reconciles, and undoes', async () => {
    const { owner, store } = await shop();
    const acme = (await owner.post('/suppliers', { name: 'Acme Supply' }).expect(201)).body;
    const items = [
      'Item Number,Item Name,Regular Price,Price 2,Average Unit Cost,Vendor Name,Vendor Item Number,Order Cost,Reorder Point,Order Qty,Qty 1',
      '2001,Wool Socks,12.00,9.50,4.00,acme supply,AC-WS,3.80,6,24,10',
      '2002,Beanie,20.00,,8.00,North Wind,,7.50,abc,,3',
    ].join('\n');
    const pi = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv: items, locationId: store.id }).expect(201)).body;
    expect(pi.batch.mapping).toMatchObject({ price2: 'Price 2', vendor: 'Vendor Name', vendorSku: 'Vendor Item Number', vendorCost: 'Order Cost', reorderPoint: 'Reorder Point', reorderQuantity: 'Order Qty' });
    expect(pi.counts).toMatchObject({ create: 2, error: 0, warnings: 1 });
    expect(pi.planned.find((p: { line: number }) => p.line === 3).errors).toEqual(['Reorder point “abc” isn’t a whole number; left out']);
    expect((await owner.post(`/imports/${pi.batch.id}/commit`).expect(200)).body).toMatchObject({ created: 2, suppliersCreated: 1 });

    const socks = (await owner.get('/catalog/lookup?code=2001').expect(200)).body;
    const socksId = socks.variant?.id ?? socks.id;
    const socksDetail = (await owner.get(`/catalog/variants/${socksId}/details`).expect(200)).body;
    expect(socksDetail.prices).toEqual({ 2: 950 });
    expect(socksDetail.suppliers).toEqual([{ supplierId: acme.id, name: 'Acme Supply', supplierSku: 'AC-WS', costMinor: 380, isPrimary: true }]);
    expect(socksDetail.reorderPoints[0]).toMatchObject({ reorderPoint: 6, reorderQuantity: 24, onHand: 10 });
    const beanie = (await owner.get('/catalog/lookup?code=2002').expect(200)).body;
    const beanieDetail = (await owner.get(`/catalog/variants/${beanie.variant?.id ?? beanie.id}/details`).expect(200)).body;
    expect(beanieDetail.suppliers.map((s: { name: string; costMinor: number }) => [s.name, s.costMinor])).toEqual([['North Wind', 750]]);
    expect(beanieDetail.reorderPoints[0].reorderPoint).toBeNull();

    const customers = [
      'First Name,Last Name,EMail,Store Credit,Account Balance,Account Limit,Price Level,Discount %',
      'Ana,Lopez,ana@example.com,25.00,150.00,500.00,2,10',
      'Ben,Ortiz,ben@example.com,,(20.00),,Level 3,',
      'Cara,Diaz,cara@example.com,x,,,,150',
    ].join('\n');
    const pc = (await owner.post('/imports', { kind: 'customers', source: 'qbpos', fileName: 'customers.csv', csv: customers }).expect(201)).body;
    expect(pc.batch.mapping).toMatchObject({ storeCredit: 'Store Credit', accountBalance: 'Account Balance', accountLimit: 'Account Limit', priceLevel: 'Price Level', discount: 'Discount %' });
    expect(pc.planned.find((p: { line: number }) => p.line === 4).errors).toEqual([
      'Store credit “x” isn’t a number; left out',
      'Discount “150” isn’t a percentage from 0 to 100; left out',
    ]);
    await owner.post(`/imports/${pc.batch.id}/commit`).expect(200);
    const list = (await owner.get('/customers').expect(200)).body as { id: string; name: string }[];
    const byName = (n: string) => list.find((c) => c.name === n)!.id;
    expect((await owner.get(`/customers/${byName('Ana Lopez')}`).expect(200)).body).toMatchObject({
      priceLevel: 2,
      discountBps: 1000,
      chargeLimitMinor: 50000,
      accounts: { storeCreditMinor: 2500, chargeMinor: 15000 },
    });
    // A credit on account (negative balance) comes through.
    expect((await owner.get(`/customers/${byName('Ben Ortiz')}`).expect(200)).body).toMatchObject({ priceLevel: 3, accounts: { storeCreditMinor: 0, chargeMinor: -2000 } });

    const report = (await owner.get('/migration/reconciliation').expect(200)).body;
    const custChecks = Object.fromEntries(report.imports[1].checks.map((c: { key: string; file: number; ample: number }) => [c.key, [c.file, c.ample]]));
    expect(custChecks).toEqual({ customers: [3, 3], store_credit: [2500, 2500], charge: [13000, 13000] });

    // Undo both: balances, pricing, level prices, vendor links and reorder points go back.
    await owner.post(`/imports/${pc.batch.id}/undo`).expect(200);
    expect((await owner.get('/customers').expect(200)).body).toHaveLength(0);
    await owner.post(`/imports/${pi.batch.id}/undo`).expect(200);
    const after = (await owner.get(`/catalog/variants/${socksId}/details`).expect(200)).body;
    expect(after.prices).toEqual({});
    expect(after.suppliers).toEqual([]);
    expect(after.reorderPoints[0].reorderPoint).toBeNull();
    // The vendor the import created is archived; the one that was already there stays.
    expect((await owner.get('/suppliers').expect(200)).body.map((s: { name: string }) => s.name)).toEqual(['Acme Supply']);
  });

  it('saves items with vendors in groups, not one at a time, and moves an item to its new main vendor', async () => {
    const { owner, store } = await shop();
    const header = 'Item Number,Item Name,Regular Price,Average Unit Cost,Vendor Name,Vendor Item Number,Order Cost,Qty 1';
    const rows = (vendor: (i: number) => string) =>
      [header, ...Array.from({ length: 1200 }, (_, i) => `V${i},Item ${i},10.00,4.00,${vendor(i)},P-${i},3.50,2`)].join('\n');
    const run = async (csv: string) => {
      const pv = (await owner.post('/imports', { kind: 'products', source: 'qbpos', fileName: 'items.csv', csv, locationId: store.id }).expect(201)).body;
      const started = Date.now();
      const result = (await owner.post(`/imports/${pv.batch.id}/commit`).expect(200)).body;
      return { result, ms: Date.now() - started };
    };
    const first = await run(rows((i) => (i % 3 === 0 ? 'North Wind' : i % 3 === 1 ? 'north wind' : 'Acme Supply')));
    expect(first.result).toMatchObject({ created: 1200, failed: 0, suppliersCreated: 2 });
    // Every group of 500 saved together: none turned down to row by row, and the vendors were a step of their own.
    expect(first.result.notes[0]).toContain('0 group(s) turned down');
    expect(first.result.notes[1]).toContain('suppliers');
    const detail = async (sku: string) => {
      const v = (await owner.get(`/catalog/lookup?code=${sku}`).expect(200)).body;
      return (await owner.get(`/catalog/variants/${v.variant?.id ?? v.id}/details`).expect(200)).body;
    };
    expect((await detail('V1')).suppliers).toEqual([expect.objectContaining({ name: 'North Wind', supplierSku: 'P-1', costMinor: 350, isPrimary: true })]);

    // Imported again with a new vendor for some: that vendor becomes the main one, the old link stays.
    const again = await run(rows((i) => (i % 2 === 0 ? 'Acme Supply' : 'Bay Traders')));
    expect(again.result).toMatchObject({ updated: 1200, failed: 0, suppliersCreated: 1 });
    const v1 = (await detail('V1')).suppliers.map((s: { name: string; isPrimary: boolean }) => [s.name, s.isPrimary]).sort();
    expect(v1).toEqual([
      ['Bay Traders', true],
      ['North Wind', false],
    ]);
    // Well under the ~60 ms a row it took one at a time (over a minute for these 1,200).
    expect(first.ms).toBeLessThan(30_000);
  });

  it('puts back an existing customer’s balances and pricing on undo', async () => {
    const { owner } = await shop();
    const ana = (await owner.post('/customers', { name: 'Ana Lopez', email: 'ana@example.com' }).expect(201)).body;
    await owner.patch(`/customers/${ana.id}`, { priceLevel: 4, discountBps: 500 }).expect(200);
    await owner.post(`/customers/${ana.id}/accounts/store_credit/adjust`, { amountMinor: 1000, note: 'Before the move' }).expect(200);
    const csv = 'First Name,Last Name,EMail,Store Credit,Price Level,Discount %\nAna,Lopez,ana@example.com,40.00,2,0';
    const pc = (await owner.post('/imports', { kind: 'customers', source: 'qbpos', fileName: 'c.csv', csv }).expect(201)).body;
    await owner.post(`/imports/${pc.batch.id}/commit`).expect(200);
    expect((await owner.get(`/customers/${ana.id}`).expect(200)).body).toMatchObject({ priceLevel: 2, discountBps: 0, accounts: { storeCreditMinor: 4000 } });
    await owner.post(`/imports/${pc.batch.id}/undo`).expect(200);
    expect((await owner.get(`/customers/${ana.id}`).expect(200)).body).toMatchObject({ priceLevel: 4, discountBps: 500, accounts: { storeCreditMinor: 1000 } });
  });
});
