import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, unique } from './helpers';
import { customerDiscount } from '../src/sales/pricing';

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
  for (const m of ['catalog', 'pos', 'customers']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
  const location = (await owner.post('/locations', { name: 'Main', timezone: 'UTC', taxRateBps: 1000 }).expect(201)).body;
  const jacket = (await owner.post('/catalog/products', { name: 'Jacket', variants: [{ priceMinor: 10000, sku: unique('J') }] }).expect(201)).body.variants[0];
  const socks = (await owner.post('/catalog/products', { name: 'Socks', variants: [{ priceMinor: 1000, sku: unique('S') }] }).expect(201)).body.variants[0];
  // Wholesale (level 2) jacket price; socks have none, so they stay at the regular price.
  await owner.put('/catalog/price-levels', { levels: [{ level: 2, name: 'Wholesale' }] }).expect(200);
  await owner.put(`/catalog/variants/${jacket.id}/prices`, { prices: { '2': 8000 } }).expect(200);
  const register = (await owner.post('/registers/sessions', { locationId: location.id, openingFloatMinor: 0 }).expect(201)).body;
  const customer = async (pricing: Record<string, unknown>) => {
    const c = (await owner.post('/customers', { name: unique('Cust'), email: `${unique('c')}@example.com` }).expect(201)).body;
    await owner.patch(`/customers/${c.id}`, pricing).expect(200);
    return c.id as string;
  };
  const lines = [
    { variantId: jacket.id, quantity: 1, discountMinor: 0 },
    { variantId: socks.id, quantity: 2, discountMinor: 0 },
  ];
  const ring = async (customerId: string | null, l = lines) =>
    (await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, customerId, lines: l }).expect(201)).body;
  return { owner, jacket, socks, customer, ring, lines };
}

describe('customer pricing at checkout', () => {
  it('rounds a customer discount half up and never past the amount', () => {
    expect(customerDiscount(1999, 1000)).toBe(200);
    expect(customerDiscount(5, 1000)).toBe(1);
    expect(customerDiscount(100, 10000)).toBe(100);
    expect(customerDiscount(100, null)).toBe(0);
  });

  it('charges the price level, then the discount %, after the cashier’s own discount', async () => {
    const { owner, jacket, socks, customer, ring } = await shop();
    const regular = await ring(null);
    expect(regular).toMatchObject({ subtotalMinor: 12000, discountMinor: 0, taxMinor: 1200, totalMinor: 13200, priceLevel: null });

    const wholesale = await customer({ priceLevel: 2, discountBps: 1000 });
    // The cart's preview.
    const quote = (await owner.get(`/customers/${wholesale}/pricing?variantIds=${jacket.id},${socks.id}`).expect(200)).body;
    expect(quote).toEqual({ priceLevel: 2, levelName: 'Wholesale', discountBps: 1000, prices: { [jacket.id]: 8000 } });

    const sale = await ring(wholesale, [
      { variantId: jacket.id, quantity: 1, discountMinor: 0 },
      { variantId: socks.id, quantity: 2, discountMinor: 500 },
    ]);
    // Jacket: $80 wholesale, 10% off = $8. Socks: $20 regular, $5 off by the cashier, then 10% of $15 = $1.50.
    expect(sale.lines.map((l: Record<string, number | null>) => [l.unitPriceMinor, l.priceLevel, l.customerDiscountMinor, l.discountMinor])).toEqual([
      [8000, 2, 800, 800],
      [1000, null, 150, 650],
    ]);
    expect(sale).toMatchObject({ subtotalMinor: 10000, discountMinor: 1450, taxMinor: 855, totalMinor: 9405, priceLevel: 2, customerDiscountBps: 1000 });
    const receipt = (await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body;
    expect(receipt.pricing).toEqual({ levelName: 'Wholesale', discountBps: 1000 });
  });

  it('reprices an unpaid sale when its customer changes, keeping the cashier’s discounts', async () => {
    const { owner, jacket, customer, ring } = await shop();
    const vip = await customer({ priceLevel: 2 });
    const sale = await ring(null, [{ variantId: jacket.id, quantity: 2, discountMinor: 1000 }]);
    expect(sale.totalMinor).toBe(20900);

    const priced = (await owner.post(`/sales/${sale.id}/customer`, { customerId: vip }).expect(200)).body;
    expect(priced.lines[0]).toMatchObject({ unitPriceMinor: 8000, priceLevel: 2, discountMinor: 1000, customerDiscountMinor: 0 });
    expect(priced).toMatchObject({ subtotalMinor: 16000, discountMinor: 1000, totalMinor: 16500, dueMinor: 16500 });

    const back = (await owner.post(`/sales/${sale.id}/customer`, { customerId: null }).expect(200)).body;
    expect(back).toMatchObject({ subtotalMinor: 20000, totalMinor: 20900, priceLevel: null });

    // Once money is taken, prices stay put.
    await owner.post(`/sales/${sale.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 100 }).expect(201);
    const kept = (await owner.post(`/sales/${sale.id}/customer`, { customerId: vip }).expect(200)).body;
    expect(kept.totalMinor).toBe(20900);
  });

  it('works with a loyalty reward on top', async () => {
    const { owner, jacket, customer, ring } = await shop();
    await owner.put('/modules/loyalty', { enabled: true }).expect(200);
    const c = await customer({ discountBps: 500 });
    const sale = await ring(c, [{ variantId: jacket.id, quantity: 1, discountMinor: 0 }]);
    expect(sale.lines[0]).toMatchObject({ customerDiscountMinor: 500, discountMinor: 500 });
    expect(sale.totalMinor).toBe(10450);
  });
});
