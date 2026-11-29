import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { schema } from '@pos/db';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { ZodPipe } from '../core/zod';
import { ItemDetails } from './item-details.service';

const money = z.number().int().min(0).max(100_000_000);
const levelNamesBody = z.object({
  levels: z
    .array(z.object({ level: z.number().int().min(2).max(5), name: z.string().trim().min(1, 'Name the price level').max(40) }))
    .min(1)
    .max(4),
});
const pricesBody = z.object({
  prices: z.record(z.enum(['2', '3', '4', '5']), money.nullable()),
});
const suppliersBody = z.object({
  suppliers: z
    .array(
      z.object({
        supplierId: z.string().uuid(),
        supplierSku: z
          .string()
          .trim()
          .max(64)
          .nullable()
          .optional()
          .transform((v) => v || null),
        costMinor: money.nullable().optional().default(null),
        isPrimary: z.boolean().default(false),
      }),
    )
    .max(20),
});
const reorderBody = z.object({
  points: z
    .array(
      z.object({
        locationId: z.string().uuid(),
        reorderPoint: z.number().int().min(0).max(1_000_000).nullable(),
        reorderQuantity: z.number().int().min(1).max(1_000_000).nullable().optional().default(null),
      }),
    )
    .max(200),
});

/** Price levels, suppliers' part numbers and costs, and reorder points for an item. */
@Controller('catalog')
@RequireModule('catalog')
export class ItemDetailsController {
  constructor(
    private readonly db: Db,
    private readonly details: ItemDetails,
    private readonly events: Events,
  ) {}

  @RequirePermission('catalog.read')
  @Get('price-levels')
  levels() {
    return this.details.levelNames();
  }

  /** Names for price levels 2-5 (e.g. Wholesale, Employee). */
  @RequirePermission('catalog.manage')
  @Put('price-levels')
  async setLevels(@Body(new ZodPipe(levelNamesBody)) body: z.infer<typeof levelNamesBody>) {
    const levels = await this.details.setLevelNames(body.levels);
    await this.events.audit('catalog.price_levels_named', { type: 'price_levels', id: 'all' }, { levels });
    return levels;
  }

  /** Level prices, suppliers and reorder points for one variant. */
  @RequirePermission('catalog.read')
  @Get('variants/:id/details')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    await this.variant(id);
    return {
      levels: await this.details.levelNames(),
      prices: (await this.details.prices([id])).get(id) ?? {},
      suppliers: await this.details.suppliers(id),
      reorderPoints: await this.details.reorderPoints(id),
    };
  }

  @RequirePermission('catalog.manage')
  @Put('variants/:id/prices')
  async setPrices(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(pricesBody)) body: z.infer<typeof pricesBody>) {
    await this.variant(id);
    await this.details.setPrices(id, body.prices);
    await this.events.audit('variant.prices_changed', { type: 'variant', id }, { prices: body.prices });
    return this.get(id);
  }

  @RequirePermission('catalog.manage')
  @Put('variants/:id/suppliers')
  async setSuppliers(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(suppliersBody)) body: z.infer<typeof suppliersBody>) {
    await this.variant(id);
    await this.details.replaceSuppliers(id, body.suppliers);
    await this.events.audit('variant.suppliers_changed', { type: 'variant', id }, { suppliers: body.suppliers.length });
    return this.get(id);
  }

  /** Reorder points per store (a null point removes it). */
  @RequirePermission('inventory.adjust')
  @Put('variants/:id/reorder-points')
  async setReorder(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reorderBody)) body: z.infer<typeof reorderBody>) {
    await this.variant(id);
    const ids = [...new Set(body.points.map((p) => p.locationId))];
    if (ids.length) {
      const found = await this.db.tx.select({ id: schema.locations.id }).from(schema.locations).where(inArray(schema.locations.id, ids));
      if (found.length !== ids.length) throw new NotFoundException('Location not found');
    }
    for (const p of body.points) await this.details.setReorderPoint(p.locationId, id, p.reorderPoint, p.reorderQuantity);
    await this.events.audit('variant.reorder_points_changed', { type: 'variant', id }, { points: body.points });
    return this.get(id);
  }

  private async variant(id: string) {
    const [v] = await this.db.tx.select({ id: schema.productVariants.id }).from(schema.productVariants).where(eq(schema.productVariants.id, id));
    if (!v) throw new NotFoundException('Variant not found');
  }
}
