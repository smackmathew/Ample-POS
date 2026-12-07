import type { Transaction } from '@pos/db';
import { describe, expect, it } from 'vitest';
import { inRowGroups } from './row-groups';

/** A stand-in for a transaction: counts savepoints, and a failing one throws like a rolled-back savepoint. */
function fakeTx() {
  const tx = {
    savepoints: 0,
    transaction: async (fn: (sp: Transaction) => Promise<void>) => {
      tx.savepoints++;
      await fn(tx as unknown as Transaction);
    },
  };
  return tx;
}

describe('inRowGroups', () => {
  it('runs rows in groups, one savepoint per group', async () => {
    const tx = fakeTx();
    const seen: number[] = [];
    await inRowGroups(
      tx as unknown as Transaction,
      Array.from({ length: 1200 }, (_, i) => i),
      async (row) => {
        seen.push(row);
      },
      () => {
        throw new Error('nothing should fail');
      },
    );
    expect(seen).toHaveLength(1200);
    expect(tx.savepoints).toBe(3);
  });

  it('skips only the failing row and puts back what the rolled-back rows changed', async () => {
    const tx = fakeTx();
    const counts = { created: 0, failed: 0 };
    const byName = new Map<unknown, unknown>([['before', 1]]);
    const stock: number[] = [];
    const failed: number[] = [];
    await inRowGroups(
      tx as unknown as Transaction,
      Array.from({ length: 10 }, (_, i) => i),
      async (row) => {
        counts.created++;
        byName.set(`row-${row}`, row);
        stock.push(row);
        if (row === 6) throw new Error('bad row');
      },
      (row) => {
        counts.failed++;
        failed.push(row);
      },
      { counts: [counts], maps: [byName], arrays: [stock] },
      4,
    );
    expect(failed).toEqual([6]);
    expect(counts).toEqual({ created: 9, failed: 1 });
    expect(stock).toEqual([0, 1, 2, 3, 4, 5, 7, 8, 9]);
    expect(byName.has('row-6')).toBe(false);
    expect(byName.get('row-5')).toBe(5);
    expect(byName.get('before')).toBe(1);
  });

  it('saves a group in one go, and when that fails splits it in halves saved in one go, down to the bad row', async () => {
    const tx = fakeTx();
    const counts = { created: 0, failed: 0 };
    const together: number[][] = [];
    const oneByOne: number[] = [];
    const turnedDown: number[] = [];
    const failed: number[] = [];
    await inRowGroups(
      tx as unknown as Transaction,
      Array.from({ length: 10 }, (_, i) => i),
      async (row) => {
        if (row === 6) throw new Error('bad row');
        counts.created++;
        oneByOne.push(row);
      },
      (row) => {
        counts.failed++;
        failed.push(row);
      },
      { counts: [counts], arrays: [oneByOne] },
      5,
      async (rows) => {
        together.push(rows);
        counts.created += rows.length;
        if (rows.includes(6)) throw new Error('the database turned the group down');
      },
      (size) => turnedDown.push(size),
    );
    // The failing group is halved, each half again saved in one go, down to the bad row.
    expect(together).toEqual([
      [0, 1, 2, 3, 4],
      [5, 6, 7, 8, 9],
      [5, 6, 7],
      [5, 6],
      [8, 9],
    ]);
    expect(oneByOne).toEqual([5, 7]);
    expect(turnedDown).toEqual([5, 3, 2]);
    expect(failed).toEqual([6]);
    expect(counts).toEqual({ created: 9, failed: 1 });
  });
});
