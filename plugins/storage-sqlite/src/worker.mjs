import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { eq, and, or, lt, gt, asc, desc } from 'drizzle-orm';
const sqlite = new DatabaseSync(workerData.path);
sqlite.exec(
  'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;',
);
if (sqlite.prepare('PRAGMA user_version').get().user_version > 1)
  throw new Error('storage_schema_too_new');
sqlite.exec(
  `CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS records_listing ON records(kind,scope,at DESC); CREATE INDEX IF NOT EXISTS records_scope_at ON records(kind,scope,at DESC,key DESC); CREATE INDEX IF NOT EXISTS records_kind_at ON records(kind,at DESC,key DESC); CREATE INDEX IF NOT EXISTS records_scan ON records(kind,key); PRAGMA user_version=1;`,
);
const records = sqliteTable('records', {
  key: text().primaryKey(),
  kind: text().notNull(),
  scope: text().notNull(),
  revision: integer().notNull(),
  value: text({ mode: 'json' }).notNull(),
  at: integer().notNull(),
});
const statements = new Map();
function prepared(sql) {
  let statement = statements.get(sql);
  if (!statement) {
    if (statements.size >= 128)
      statements.delete(statements.keys().next().value);
    statement = sqlite.prepare(sql);
    statements.set(sql, statement);
  }
  return statement;
}
const db = drizzle(async (sql, params, method) => {
  const statement = prepared(sql);
  if (method === 'run') return { rows: statement.run(...params) };
  statement.setReturnArrays(true);
  return {
    rows:
      method === 'get' ? statement.get(...params) : statement.all(...params),
  };
});
const stmtGet = sqlite.prepare(
  'SELECT key, kind, scope, revision, value, at FROM records WHERE key = ?',
);
const stmtRev = sqlite.prepare('SELECT revision FROM records WHERE key = ?');
const stmtUpsert = sqlite.prepare(
  'INSERT INTO records (key, kind, scope, revision, value, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, scope = excluded.scope, revision = excluded.revision, value = excluded.value, at = excluded.at',
);
const stmtDelete = sqlite.prepare('DELETE FROM records WHERE key = ?');
function parseRecord(row) {
  if (!row) return undefined;
  return {
    key: row.key,
    kind: row.kind,
    scope: row.scope,
    revision: row.revision,
    value: JSON.parse(row.value),
    at: row.at,
  };
}
const get = (key) => parseRecord(stmtGet.get(key));
const rev = (key) => stmtRev.get(key)?.revision ?? null;
let queue = Promise.resolve();
parentPort.on('message', (message) => {
  queue = queue.then(() => handle(message));
});
async function handle({ id, method, args }) {
  try {
    let result;
    if (method === 'get') result = get(args[0]);
    else if (method === 'getMany') result = args[0].map((key) => get(key));
    else if (method === 'scan') {
      result = await db
        .select()
        .from(records)
        .where(and(eq(records.kind, args[0]), gt(records.key, args[1] ?? '')))
        .orderBy(asc(records.key))
        .limit(Math.min(args[2] ?? 200, 1000))
        .all();
    } else if (method === 'list') {
      const [kind, scope, limit = 100, before, beforeKey] = args;
      const filters = [eq(records.kind, kind)];
      if (scope !== undefined) filters.push(eq(records.scope, scope));
      if (before !== undefined)
        filters.push(
          beforeKey === undefined
            ? lt(records.at, before)
            : or(
                lt(records.at, before),
                and(eq(records.at, before), lt(records.key, beforeKey)),
              ),
        );
      result = await db
        .select()
        .from(records)
        .where(and(...filters))
        .orderBy(desc(records.at), desc(records.key))
        .limit(Math.min(limit, 1000))
        .all();
    } else if (method === 'commit') {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const [writes, guards = []] = args;
        if (new Set(writes.map((w) => w.key)).size !== writes.length)
          throw new Error('duplicate_write_key');
        const revisions = new Map();
        const readRev = (key) => {
          if (revisions.has(key)) return revisions.get(key);
          const current = rev(key);
          revisions.set(key, current);
          return current;
        };
        for (const entry of guards)
          if (
            readRev(entry.key) !==
            (entry.expected === undefined ? entry.revision : entry.expected)
          )
            throw new Error('revision_conflict');
        for (const write of writes)
          if (
            readRev(write.key) !==
            (write.expected === undefined ? write.revision : write.expected)
          )
            throw new Error('revision_conflict');
        const now = Date.now();
        for (const write of writes) {
          const revision = (readRev(write.key) ?? 0) + 1;
          stmtUpsert.run(
            write.key,
            write.kind,
            write.scope,
            revision,
            JSON.stringify(write.value),
            write.at ?? now,
          );
        }
        sqlite.exec('COMMIT');
        result = true;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    } else if (method === 'delete') {
      if (rev(args[0]) !== args[1]) throw new Error('revision_conflict');
      stmtDelete.run(args[0]);
      result = true;
    } else if (method === 'stats')
      result = {
        driver: 'sqlite/drizzle',
        journal: 'wal',
        schemaVersion: 1,
        records: sqlite.prepare('SELECT count(*) AS count FROM records').get()
          .count,
        pageCount: sqlite.prepare('PRAGMA page_count').get().page_count,
      };
    else if (method === 'backup') {
      sqlite.prepare('VACUUM INTO ?').run(args[0]);
      result = true;
    } else if (method === 'close') {
      sqlite.close();
      result = true;
    } else throw new Error('unsupported_storage_operation');
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: error instanceof Error ? error.message : 'storage_error',
    });
  }
}
