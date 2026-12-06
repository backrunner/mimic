import type { RecordEntry } from '../../contracts/src/index.js';
import type { State } from './state.js';
import type { MemoryJob } from './memory.js';
/** Core owns retention. Config, secrets, assets, plugin records and schedules are retained. */
export async function pruneHistory(state: State, now = Date.now()) {
  const before = now - state.config.retentionDays * 86400000;
  let removed = 0;
  for (const kind of [
    'message',
    'message-policy',
    'run',
    'audit',
    'usage',
    'send',
    'job',
    'budget',
    'topic',
    'frame',
    'atmosphere-override',
    'group-profile',
    'memory-recall',
  ]) {
    for (;;) {
      const rows = await state.db.list(kind, undefined, 250, before);
      if (!rows.length) break;
      for (const row of rows) {
        try {
          await state.db.delete(row.key, row.revision);
          removed++;
        } catch (e) {
          if (!(e instanceof Error) || e.message !== 'revision_conflict')
            throw e;
        }
      }
      if (rows.length < 250) break;
    }
  }
  let memoryOutboxRemoved = 0;
  let beforeAt: number | undefined = before,
    beforeKey: string | undefined;
  for (;;) {
    const rows: RecordEntry<MemoryJob>[] = await state.db.list<MemoryJob>(
      'memory-outbox',
      undefined,
      250,
      beforeAt,
      beforeKey,
    );
    if (!rows.length) break;
    for (const row of rows) {
      if (row.value.status !== 'indexed' && row.value.status !== 'skipped')
        continue;
      try {
        await state.db.delete(row.key, row.revision);
        memoryOutboxRemoved++;
        removed++;
      } catch (e) {
        if (!(e instanceof Error) || e.message !== 'revision_conflict') throw e;
      }
    }
    if (rows.length < 250) break;
    beforeAt = rows.at(-1)!.at;
    beforeKey = rows.at(-1)!.key;
  }
  // Retain source mappings for 2x retentionDays so active quote/reply references stay resolvable.
  const sourceBefore = now - state.config.retentionDays * 2 * 86400000;
  let memorySourceRemoved = 0;
  for (;;) {
    const rows = await state.db.list(
      'memory-source',
      undefined,
      250,
      sourceBefore,
    );
    if (!rows.length) break;
    for (const row of rows) {
      try {
        await state.db.delete(row.key, row.revision);
        memorySourceRemoved++;
        removed++;
      } catch (e) {
        if (!(e instanceof Error) || e.message !== 'revision_conflict') throw e;
      }
    }
    if (rows.length < 250) break;
  }
  await state.audit('retention.completed', {
    before,
    removed,
    memoryOutboxRemoved,
    memorySourceRemoved,
  });
  return { before, removed, memoryOutboxRemoved, memorySourceRemoved };
}
