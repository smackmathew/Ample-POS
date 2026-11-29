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

describe('reorder suggestions', () => {
  it('lists items at or below their reorder point by supplier, counting what is on order', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    for (const m of ['catalog', 'inventory', 'purchasing']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
    const store = (await owner.post('/locations', { name: 'Main', timezone: 'UTC' }).expect(201)).body;
    const other = (await owner.post('/locations', { name: 'Annex', timezone: 'UTC' }).expect(201)).body;
    const item = async (name: string, onHand: number, costMinor: number) => {
      const v = (await owner.post('/catalog/products', { name, variants: [{ priceMinor: 1000, costMinor, sku: unique(name) }] }).expect(201)).body.variants[0];
      if (onHand) await owner.post('/inventory/receipts', { locationId: store.id, lines: [{ variantId: v.id, quantity: onHand }] }).expect(201);
      return v.id as string;
    };
    const acme = (await owner.post('/suppliers', { name: 'Acme Supply' }).expect(201)).body;
    const zed = (await owner.post('/suppliers', { name: 'Zed Wholesale' }).expect(201)).body;
    const socks = await item('Socks', 3, 400);
    const hats = await item('Hats', 10, 900);
    const scarves = await item('Scarves', 1, 700);
    const gloves = await item('Gloves', 0, 500);

    // Socks: Acme is the main supplier (Zed is cheaper but not main). Scarves only from Zed. Gloves: nobody yet.
    await owner
      .put(`/catalog/variants/${socks}/suppliers`, {
        suppliers: [
          { supplierId: acme.id, supplierSku: 'AC-SOCK', costMinor: 350, isPrimary: true },
          { supplierId: zed.id, costMinor: 300 },
        ],
      })
      .expect(200);
    await owner.put(`/catalog/variants/${scarves}/suppliers`, { suppliers: [{ supplierId: zed.id, supplierSku: 'Z-SC' }] }).expect(200);
    const points = (variantId: string, list: { locationId: string; reorderPoint: number | null; reorderQuantity?: number | null }[]) =>
      owner.put(`/catalog/variants/${variantId}/reorder-points`, { points: list }).expect(200);
    await points(socks, [{ locationId: store.id, reorderPoint: 5, reorderQuantity: 24 }]);
    await points(hats, [{ locationId: store.id, reorderPoint: 4 }]); // 10 on hand: fine
    await points(scarves, [
      { locationId: store.id, reorderPoint: 2 },
      { locationId: other.id, reorderPoint: 2 },
    ]);
    await points(gloves, [{ locationId: store.id, reorderPoint: 0 }]);

    const groups = (await owner.get(`/purchase-orders/reorder?locationId=${store.id}`).expect(200)).body;
    expect(groups.map((g: { supplier: { name: string } | null }) => g.supplier?.name ?? null)).toEqual(['Acme Supply', 'Zed Wholesale', null]);
    expect(groups[0].items[0]).toMatchObject({
      variantId: socks,
      supplierSku: 'AC-SOCK',
      unitCostMinor: 350,
      onHand: 3,
      onOrder: 0,
      reorderPoint: 5,
      suggestedQuantity: 24,
    });
    // No reorder quantity: enough to get back above the point (2 - 1 + 1), at the item's own cost when the supplier has none.
    expect(groups[1].items[0]).toMatchObject({ variantId: scarves, unitCostMinor: 700, suggestedQuantity: 2 });
    expect(groups[2].items[0]).toMatchObject({ variantId: gloves, supplierId: null, suggestedQuantity: 1 });

    // A draft order for scarves covers them: no longer suggested.
    await owner
      .post('/purchase-orders', { supplierId: zed.id, locationId: store.id, lines: [{ variantId: scarves, quantity: 2, unitCostMinor: 700 }] })
      .expect(201);
    const after = (await owner.get(`/purchase-orders/reorder?locationId=${store.id}`).expect(200)).body;
    expect(after.map((g: { supplier: { name: string } | null }) => g.supplier?.name ?? null)).toEqual(['Acme Supply', null]);

    // Each location has its own points; the annex has no stock of scarves.
    const annex = (await owner.get(`/purchase-orders/reorder?locationId=${other.id}`).expect(200)).body;
    expect(annex[0].items[0]).toMatchObject({ variantId: scarves, onHand: 0, suggestedQuantity: 3 });

    const staff = await owner.invite(await Client.signIn(app), 'staff');
    await staff.get(`/purchase-orders/reorder?locationId=${store.id}`).expect(403);
  });
});
