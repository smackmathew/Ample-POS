import { Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { schema } from '@pos/db';
import { and, asc, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { ZodPipe } from '../core/zod';
import { CardProviders } from './card-providers';
import { CardReaderError, HelcimApiError } from './helcim.provider';
import { ProviderUnavailableError } from './provider';

const code = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{4}$/, 'The reader code is the 4 letters and numbers the Helcim reader shows in Pairing mode'));
const name = z.string().trim().min(1, 'Name the reader').max(80);
const uuid = z.string().uuid();

const addBody = z.object({ code, name, locationId: uuid, deviceId: uuid.nullable().optional() });
const editBody = z.object({ name: name.optional(), locationId: uuid.optional(), deviceId: uuid.nullable().optional() });

/**
 * Helcim card readers. Each has a 4-character code (shown on the reader in
 * Pairing mode); Ample sends payments to a reader by that code. A reader
 * belongs to a store and can be paired with one register, which then uses it
 * without asking.
 */
@Controller('payments/card-readers')
@RequireModule('pos')
@RequirePermission('pos.payments.manage')
export class CardReadersController {
  constructor(
    private readonly db: Db,
    private readonly cards: CardProviders,
    private readonly events: Events,
  ) {}

  @Get()
  async list() {
    const r = schema.cardReaders;
    const rows = await this.db.tx
      .select({
        id: r.id,
        code: r.code,
        name: r.name,
        locationId: r.locationId,
        locationName: schema.locations.name,
        deviceId: r.deviceId,
        deviceName: schema.devices.name,
        createdAt: r.createdAt,
      })
      .from(r)
      .innerJoin(schema.locations, eq(schema.locations.id, r.locationId))
      .leftJoin(schema.devices, eq(schema.devices.id, r.deviceId))
      .orderBy(asc(schema.locations.name), asc(r.name));
    return { readers: rows };
  }

  @Post()
  async add(@Body(new ZodPipe(addBody)) body: z.infer<typeof addBody>) {
    const m = await this.cards.merchant();
    if (!m?.helcimApiToken) throw new ConflictException({ code: 'helcim_not_connected', message: 'Connect Helcim before adding card readers' });
    const [taken] = await this.db.tx.select({ name: schema.cardReaders.name }).from(schema.cardReaders).where(eq(schema.cardReaders.code, body.code));
    if (taken) throw new ConflictException(`The reader ${body.code} is already added, as “${taken.name}”`);
    await this.checkPlace(body.locationId, body.deviceId ?? null, null);
    let known: boolean;
    try {
      known = await this.cards.helcim(m).hasReader(body.code);
    } catch (err) {
      if (err instanceof HelcimApiError || err instanceof CardReaderError) throw new ConflictException({ code: 'helcim_error', message: err.message });
      if (err instanceof ProviderUnavailableError) throw new ConflictException({ code: 'helcim_unavailable', message: err.message });
      throw err;
    }
    if (!known) {
      throw new ConflictException({
        code: 'reader_unknown',
        message: `Helcim has no reader ${body.code} on this account. Sign in on the reader with your Helcim account, then use the code it shows in Pairing mode.`,
      });
    }
    const [reader] = await this.db.tx
      .insert(schema.cardReaders)
      .values({ tenantId: m.tenantId, code: body.code, name: body.name, locationId: body.locationId, deviceId: body.deviceId ?? null })
      .returning();
    await this.events.audit('payments.card_reader_added', { type: 'card_reader', id: reader!.id }, { code: body.code, locationId: body.locationId });
    return reader;
  }

  @Patch(':id')
  async edit(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(editBody)) body: z.infer<typeof editBody>) {
    const [reader] = await this.db.tx.select().from(schema.cardReaders).where(eq(schema.cardReaders.id, id)).for('update');
    if (!reader) throw new NotFoundException('Card reader not found');
    const locationId = body.locationId ?? reader.locationId;
    const deviceId = body.deviceId === undefined ? (body.locationId && body.locationId !== reader.locationId ? null : reader.deviceId) : body.deviceId;
    await this.checkPlace(locationId, deviceId, id);
    const [updated] = await this.db.tx
      .update(schema.cardReaders)
      .set({ name: body.name ?? reader.name, locationId, deviceId })
      .where(eq(schema.cardReaders.id, id))
      .returning();
    await this.events.audit('payments.card_reader_changed', { type: 'card_reader', id }, { name: updated!.name, locationId, deviceId });
    return updated;
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const [gone] = await this.db.tx.delete(schema.cardReaders).where(eq(schema.cardReaders.id, id)).returning();
    if (!gone) throw new NotFoundException('Card reader not found');
    await this.events.audit('payments.card_reader_removed', { type: 'card_reader', id }, { code: gone.code });
  }

  /** The store must exist; the register (if any) must be at that store and not already have another reader. */
  private async checkPlace(locationId: string, deviceId: string | null, readerId: string | null) {
    const [location] = await this.db.tx.select({ id: schema.locations.id }).from(schema.locations).where(eq(schema.locations.id, locationId));
    if (!location) throw new NotFoundException('Location not found');
    if (!deviceId) return;
    const [device] = await this.db.tx
      .select({ locationId: schema.devices.locationId, status: schema.devices.status })
      .from(schema.devices)
      .where(eq(schema.devices.id, deviceId));
    if (!device || device.status !== 'active') throw new NotFoundException('Register not found');
    if (device.locationId !== locationId) throw new ConflictException('That register is at another store');
    const r = schema.cardReaders;
    const [other] = await this.db.tx
      .select({ name: r.name })
      .from(r)
      .where(readerId ? and(eq(r.deviceId, deviceId), ne(r.id, readerId)) : eq(r.deviceId, deviceId));
    if (other) throw new ConflictException(`That register already uses the reader “${other.name}”`);
  }
}
