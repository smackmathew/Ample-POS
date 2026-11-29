import { BadRequestException, Injectable } from '@nestjs/common';
import { schema, type CustomerAccount } from '@pos/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { Db } from '../core/database';
import { currentTenant, currentUserId } from '../core/request-context';

export interface AccountBalances {
  /** What the store owes the customer, to spend. */
  storeCreditMinor: number;
  /** What the customer owes the store on account. */
  chargeMinor: number;
}

/** A customer's store credit and charge account: each a ledger whose sum is the balance. */
@Injectable()
export class CustomerAccounts {
  constructor(private readonly db: Db) {}

  async balances(customerIds: string[]): Promise<Map<string, AccountBalances>> {
    const out = new Map<string, AccountBalances>();
    const e = schema.customerAccountEntries;
    for (let i = 0; i < customerIds.length; i += 1000) {
      const rows = await this.db.tx
        .select({ customerId: e.customerId, account: e.account, balance: sql<number>`sum(${e.amountMinor})`.mapWith(Number) })
        .from(e)
        .where(inArray(e.customerId, customerIds.slice(i, i + 1000)))
        .groupBy(e.customerId, e.account);
      for (const r of rows) {
        const b = out.get(r.customerId) ?? { storeCreditMinor: 0, chargeMinor: 0 };
        if (r.account === 'store_credit') b.storeCreditMinor = r.balance;
        else b.chargeMinor = r.balance;
        out.set(r.customerId, b);
      }
    }
    return out;
  }

  async balance(customerId: string): Promise<AccountBalances> {
    return (await this.balances([customerId])).get(customerId) ?? { storeCreditMinor: 0, chargeMinor: 0 };
  }

  /** Adds an entry. Store credit can't go below zero (the store can't owe a negative amount). */
  async adjust(input: { customerId: string; account: CustomerAccount; amountMinor: number; note: string | null }) {
    if (input.amountMinor === 0) throw new BadRequestException('Enter an amount other than zero');
    if (input.account === 'store_credit') {
      const { storeCreditMinor } = await this.balance(input.customerId);
      if (storeCreditMinor + input.amountMinor < 0) throw new BadRequestException('Store credit can’t go below zero');
    }
    const [entry] = await this.db.tx
      .insert(schema.customerAccountEntries)
      .values({ tenantId: currentTenant().tenantId, customerId: input.customerId, account: input.account, kind: 'adjust', amountMinor: input.amountMinor, note: input.note, createdBy: currentUserId() })
      .returning();
    return entry!;
  }

  async history(customerId: string, limit = 100) {
    const e = schema.customerAccountEntries;
    return this.db.tx
      .select({ id: e.id, account: e.account, kind: e.kind, amountMinor: e.amountMinor, note: e.note, createdAt: e.createdAt, by: schema.users.displayName })
      .from(e)
      .leftJoin(schema.users, eq(schema.users.id, e.createdBy))
      .where(and(eq(e.customerId, customerId)))
      .orderBy(desc(e.createdAt))
      .limit(limit);
  }
}
