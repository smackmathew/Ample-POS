import { BadRequestException, Injectable } from '@nestjs/common';
import { schema } from '@pos/db';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Db } from '../core/database';
import { currentTenant } from '../core/request-context';

export const PRICE_LEVELS = [2, 3, 4, 5] as const;
export type PriceLevel = (typeof PRICE_LEVELS)[number];
const DEFAULT_LEVEL_NAME = (level: number) => `Price ${level}`;

export interface SupplierItem {
  supplierId: string;
  supplierSku: string | null;
  costMinor: number | null;
  isPrimary: boolean;
}

/**
 * Per-item details a store moving from QuickBooks POS relies on: prices for
 * levels 2-5, each supplier's part number and cost, and reorder points per
 * store. Used by the catalog screens and by imports (which record the
 * values they replace, for undo).
 */
@Injectable()
export class ItemDetails {
  constructor(private readonly db: Db) {}

  async levelNames(): Promise<{ level: number; name: string }[]> {
    const rows = await this.db.tx.select().from(schema.priceLevels);
    const named = new Map(rows.map((r) => [r.level, r.name]));
    return PRICE_LEVELS.map((level) => ({ level, name: named.get(level) ?? DEFAULT_LEVEL_NAME(level) }));
  }

  async setLevelNames(levels: { level: number; name: string }[]) {
    const { tenantId } = currentTenant();
    for (const { level, name } of levels) {
      await this.db.tx
        .insert(schema.priceLevels)
        .values({ tenantId, level, name })
        .onConflictDoUpdate({ target: [schema.priceLevels.tenantId, schema.priceLevels.level], set: { name } });
    }
    return this.levelNames();
  }

  async prices(variantIds: string[]): Promise<Map<string, Partial<Record<PriceLevel, number>>>> {
    const out = new Map<string, Partial<Record<PriceLevel, number>>>();
    if (!variantIds.length) return out;
    const rows = await this.db.tx.select().from(schema.variantPrices).where(inArray(schema.variantPrices.variantId, variantIds));
    for (const r of rows) {
      const m = out.get(r.variantId) ?? {};
      m[r.level as PriceLevel] = r.priceMinor;
      out.set(r.variantId, m);
    }
    return out;
  }

  /** Sets (or with null, removes) level prices. Returns what they were before. */
  async setPrices(variantId: string, prices: Partial<Record<PriceLevel, number | null>>) {
    const { tenantId } = currentTenant();
    const before = (await this.prices([variantId])).get(variantId) ?? {};
    const vp = schema.variantPrices;
    for (const [key, price] of Object.entries(prices)) {
      const level = Number(key);
      if (!PRICE_LEVELS.includes(level as PriceLevel)) throw new BadRequestException(`Price levels are 2 to 5, not ${key}`);
      if (price === null || price === undefined) {
        await this.db.tx.delete(vp).where(and(eq(vp.variantId, variantId), eq(vp.level, level)));
      } else {
        await this.db.tx
          .insert(vp)
          .values({ tenantId, variantId, level, priceMinor: price })
          .onConflictDoUpdate({ target: [vp.tenantId, vp.variantId, vp.level], set: { priceMinor: price } });
      }
    }
    return before;
  }

  async suppliers(variantId: string) {
    const sp = schema.supplierProducts;
    return this.db.tx
      .select({ supplierId: sp.supplierId, name: schema.suppliers.name, supplierSku: sp.supplierSku, costMinor: sp.costMinor, isPrimary: sp.isPrimary })
      .from(sp)
      .innerJoin(schema.suppliers, eq(schema.suppliers.id, sp.supplierId))
      .where(eq(sp.variantId, variantId))
      .orderBy(sql`${sp.isPrimary} desc`, asc(schema.suppliers.name));
  }

  /**
   * Adds or updates one supplier's part number and cost for a variant. With
   * isPrimary, any other primary supplier for it steps down. Returns the row
   * before (or null if it's new).
   */
  async setSupplier(variantId: string, item: SupplierItem) {
    const { tenantId } = currentTenant();
    const sp = schema.supplierProducts;
    const [before] = await this.db.tx
      .select()
      .from(sp)
      .where(and(eq(sp.variantId, variantId), eq(sp.supplierId, item.supplierId)));
    if (item.isPrimary) {
      await this.db.tx
        .update(sp)
        .set({ isPrimary: false, updatedAt: new Date() })
        .where(and(eq(sp.variantId, variantId), eq(sp.isPrimary, true)));
    }
    const values = { supplierSku: item.supplierSku, costMinor: item.costMinor, isPrimary: item.isPrimary, updatedAt: new Date() };
    await this.db.tx
      .insert(sp)
      .values({ tenantId, variantId, supplierId: item.supplierId, ...values })
      .onConflictDoUpdate({ target: [sp.tenantId, sp.supplierId, sp.variantId], set: values });
    return before ?? null;
  }

  /** Replaces a variant's suppliers with this list. */
  async replaceSuppliers(variantId: string, items: SupplierItem[]) {
    if (items.filter((i) => i.isPrimary).length > 1) throw new BadRequestException('Only one supplier can be the main one');
    const ids = [...new Set(items.map((i) => i.supplierId))];
    if (ids.length !== items.length) throw new BadRequestException('Each supplier can appear once');
    if (ids.length) {
      const found = await this.db.tx.select({ id: schema.suppliers.id }).from(schema.suppliers).where(inArray(schema.suppliers.id, ids));
      if (found.length !== ids.length) throw new BadRequestException('Unknown supplier');
    }
    const sp = schema.supplierProducts;
    await this.db.tx.delete(sp).where(eq(sp.variantId, variantId));
    for (const item of [...items].sort((a, b) => Number(a.isPrimary) - Number(b.isPrimary))) await this.setSupplier(variantId, item);
    return this.suppliers(variantId);
  }

  async removeSupplier(variantId: string, supplierId: string) {
    const sp = schema.supplierProducts;
    await this.db.tx.delete(sp).where(and(eq(sp.variantId, variantId), eq(sp.supplierId, supplierId)));
  }

  async reorderPoints(variantId: string) {
    const r = schema.reorderPoints;
    const l = schema.locations;
    return this.db.tx
      .select({
        locationId: l.id,
        locationName: l.name,
        reorderPoint: r.reorderPoint,
        reorderQuantity: r.reorderQuantity,
        onHand: sql<number>`coalesce((select on_hand from stock_levels s where s.variant_id = ${variantId} and s.location_id = ${l.id}), 0)`.mapWith(Number),
      })
      .from(l)
      .leftJoin(r, and(eq(r.locationId, l.id), eq(r.variantId, variantId)))
      .where(sql`${l.archivedAt} is null`)
      .orderBy(asc(l.name));
  }

  /** Sets (or with a null point, removes) a reorder point. Returns the one before, if any. */
  async setReorderPoint(locationId: string, variantId: string, reorderPoint: number | null, reorderQuantity: number | null) {
    const { tenantId } = currentTenant();
    const r = schema.reorderPoints;
    const [before] = await this.db.tx
      .select()
      .from(r)
      .where(and(eq(r.locationId, locationId), eq(r.variantId, variantId)));
    if (reorderPoint === null) {
      await this.db.tx.delete(r).where(and(eq(r.locationId, locationId), eq(r.variantId, variantId)));
    } else {
      const values = { reorderPoint, reorderQuantity, updatedAt: new Date() };
      await this.db.tx
        .insert(r)
        .values({ tenantId, locationId, variantId, ...values })
        .onConflictDoUpdate({ target: [r.tenantId, r.locationId, r.variantId], set: values });
    }
    return before ?? null;
  }
}
