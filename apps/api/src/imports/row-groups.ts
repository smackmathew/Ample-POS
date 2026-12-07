import type { Transaction } from '@pos/db';

/** What a row's work changes in memory, so it can be put back when its group is rolled back. */
export interface RowState {
  counts?: Record<string, number>[];
  maps?: Map<unknown, unknown>[];
  arrays?: unknown[][];
}

export const ROW_GROUP_SIZE = 500;

/**
 * Runs `run` for each row inside savepoints of up to `size` rows. Postgres keeps a lock
 * for every savepoint that writes until the whole transaction ends, and its lock table
 * holds a few thousand: one savepoint per row ran out of room ("out of shared memory")
 * at 20,000 rows. A group that fails is rolled back, along with what its rows changed in
 * `state`, and split in half until the failing row is on its own; that row goes to
 * `failed` and the rest are kept. So a file with a few bad rows still takes a few dozen
 * savepoints, not one per row.
 *
 * With `runGroup`, a group is saved in one go (a few statements for all its rows, not a
 * few per row: on a database across the network that's the difference between minutes
 * and most of an hour). If that fails, the group is rolled back and its halves are each
 * saved in one go, and so on down to the row at fault, which is tried alone with `run`
 * to get its own error. So a bad row costs a few dozen statements, not 500 rows saved
 * one by one. `groupFailed` hears why each group was turned down.
 */
export async function inRowGroups<T>(
  tx: Transaction,
  rows: T[],
  run: (row: T, sp: Transaction) => Promise<void>,
  failed: (row: T, err: unknown) => void,
  state: RowState = {},
  size = ROW_GROUP_SIZE,
  runGroup?: (rows: T[], sp: Transaction) => Promise<void>,
  groupFailed?: (rows: number, err: unknown) => void,
): Promise<void> {
  const group = async (list: T[]): Promise<void> => {
    if (!list.length) return;
    const together = Boolean(runGroup) && list.length > 1;
    const saved = snapshot(state);
    try {
      await tx.transaction(async (sp) => {
        if (together) await runGroup!(list, sp);
        else for (const row of list) await run(row, sp);
      });
    } catch (err) {
      restore(state, saved);
      if (together) groupFailed?.(list.length, err);
      if (list.length === 1) {
        failed(list[0]!, err);
        return;
      }
      const half = Math.ceil(list.length / 2);
      await group(list.slice(0, half));
      await group(list.slice(half));
    }
  };
  for (let i = 0; i < rows.length; i += size) await group(rows.slice(i, i + size));
}

interface Snapshot {
  counts: Record<string, number>[];
  maps: Map<unknown, unknown>[];
  lengths: number[];
}

function snapshot(state: RowState): Snapshot {
  return {
    counts: (state.counts ?? []).map((c) => ({ ...c })),
    maps: (state.maps ?? []).map((m) => new Map(m)),
    lengths: (state.arrays ?? []).map((a) => a.length),
  };
}

function restore(state: RowState, saved: Snapshot) {
  (state.counts ?? []).forEach((c, i) => {
    for (const k of Object.keys(c)) delete c[k];
    Object.assign(c, saved.counts[i]);
  });
  (state.maps ?? []).forEach((m, i) => {
    m.clear();
    for (const [k, v] of saved.maps[i]!) m.set(k, v);
  });
  (state.arrays ?? []).forEach((a, i) => {
    a.length = saved.lengths[i]!;
  });
}
