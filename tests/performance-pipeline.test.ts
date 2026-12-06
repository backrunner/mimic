import { afterEach, expect, it } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, fakeFetch, message } from './helpers.js';
import { strictJson } from '../packages/contracts/src/json.js';
import { uid } from '../packages/core/src/state.js';
import type { MemoryJob } from '../packages/core/src/memory.js';
import type { Run } from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

it('supports ordered batch reads via StorageProvider.getMany', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  await app.db.commit([
    { key: 'k:1', kind: 'test', scope: 's', value: { n: 1 }, expected: null },
    { key: 'k:2', kind: 'test', scope: 's', value: { n: 2 }, expected: null },
  ]);
  expect(await app.state.getMany([])).toEqual([]);
  const rows = await app.state.getMany<{ n: number }>([
    'k:2',
    'k:missing',
    'k:1',
    'k:2',
  ]);
  expect(rows.map((r) => r?.value.n)).toEqual([2, undefined, 1, 2]);
});

it('caches decrypted secrets in memory and invalidates on update', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  const ref = await app.state.setSecret('cache-key', 'first-secret');
  let secretReads = 0;
  const originalGet = app.db.get.bind(app.db);
  app.db.get = async <T>(key: string) => {
    if (key === ref) secretReads++;
    return originalGet<T>(key);
  };
  expect(await app.state.secret(ref)).toBe('first-secret');
  expect(await app.state.secret(ref)).toBe('first-secret');
  expect(await app.state.secret(ref)).toBe('first-secret');
  expect(secretReads).toBe(1);
  await app.state.setSecret('cache-key', 'second-secret');
  expect(await app.state.secret(ref)).toBe('second-secret');
  expect(await app.state.secret(ref)).toBe('second-secret');
  expect(secretReads).toBe(3); // 1 inside setSecret + 1 cold read after invalidation
});

it('caches MemStation probe on hot paths, keeps explicit probe live, and invalidates on HTTP failure or binding change', async () => {
  let probeCalls = 0;
  let failSearchOnce = false;
  let inFlightInspects = 0;
  let maxConcurrentInspects = 0;
  const items = Array.from({ length: 4 }, (_, i) => ({
    node_id: `n-${i}`,
    workspace_id: 'remote-perf',
    revision: 1,
    content: `记忆条目 ${i}`,
    source_refs: [
      {
        workspace_id: 'remote-perf',
        message_id: `src-${i}`,
        revision: 1,
        part_index: 0,
      },
    ],
  }));
  const app = await fixture(async (input, init) => {
    const url = String(input);
    if (!url.startsWith('http://memstation.perf'))
      return fakeFetch(input, init);
    const path = new URL(url).pathname;
    if (path.endsWith('/capabilities')) {
      probeCalls++;
      return Response.json({
        contract_version: '1.0',
        runtime: { ai_backend: 'broker', usage_authority: 'broker' },
        status: 'ready',
        access: {
          workspace_id: new Headers(init?.headers).get(
            'X-MemStation-Workspace',
          ),
        },
        capabilities: {
          server_isolation: true,
          multi_workspace: true,
          independent_ingestion: true,
          batch_idempotency: true,
          external_actor_mentions: true,
          broker: true,
        },
      });
    }
    if (path.endsWith('/search')) {
      if (failSearchOnce) {
        failSearchOnce = false;
        return Response.json({}, { status: 503 });
      }
      return Response.json({ memories: items, trace: { returned_count: 4 } });
    }
    if (path.includes('/records/')) {
      inFlightInspects++;
      maxConcurrentInspects = Math.max(maxConcurrentInspects, inFlightInspects);
      await delay(15);
      inFlightInspects--;
      const id = decodeURIComponent(path.split('/').at(-1)!);
      return Response.json(items.find((item) => item.node_id === id)!);
    }
    throw new Error('unexpected_' + path);
  });
  cleanups.push(app.cleanup);
  const secretRef = await app.state.setSecret('perf-mem', 'mem-key');
  await app.state.save(
    {
      ...app.state.config,
      memory: {
        ...app.state.config.memory,
        baseUrl: 'http://memstation.perf',
        secretRef,
        timeoutMs: 3000,
        bindings: [
          {
            workspaceId: 'group-a',
            remoteWorkspaceId: 'remote-perf',
            integrationId: 'int-1',
            externalSpaceId: 'room-1',
            partitionId: '',
            audienceActorIds: [],
          },
        ],
      },
    },
    app.state.revision,
  );
  const s = () => ({
    workspaceId: 'group-a',
    runId: uid(),
    pluginId: 'test',
    signal: AbortSignal.timeout(2000),
  });
  const first = await app.memory.recall('测试', s());
  expect(first.items).toHaveLength(4);
  expect(probeCalls).toBe(1);
  expect(maxConcurrentInspects).toBeGreaterThan(1);

  const second = await app.memory.recall('测试', s());
  expect(second.items).toHaveLength(4);
  expect(probeCalls).toBe(1);

  // Explicit admin probe always hits remote
  await app.memory.provider().probe(app.memory.context('group-a'));
  expect(probeCalls).toBe(2);

  // HTTP error invalidates cached probe so next recall re-probes
  failSearchOnce = true;
  expect((await app.memory.recall('测试', s())).status).toBe('degraded');
  expect((await app.memory.recall('测试', s())).items).toHaveLength(4);
  expect(probeCalls).toBe(3);

  // Validate inspects concurrently too
  maxConcurrentInspects = 0;
  expect(await app.memory.validate(first.items, s())).toBe(true);
  expect(maxConcurrentInspects).toBeGreaterThan(1);
});

it('tracks active memory outbox jobs without scanning terminal history and handles rolled-back prepares and retries', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  const secretRef = await app.state.setSecret('idx-mem', 'mem-key');
  await app.state.save(
    {
      ...app.state.config,
      memory: {
        ...app.state.config.memory,
        baseUrl: 'http://memstation.idx',
        secretRef,
        bindings: [
          {
            workspaceId: 'group-a',
            remoteWorkspaceId: 'remote-a',
            integrationId: 'int-1',
            externalSpaceId: 'room-1',
            partitionId: '',
            audienceActorIds: [],
          },
        ],
      },
    },
    app.state.revision,
  );
  // Seed 250 terminal outbox rows
  await app.db.commit(
    Array.from({ length: 250 }, (_, i) => ({
      key: `memory-outbox:done-${String(i).padStart(4, '0')}`,
      kind: 'memory-outbox',
      scope: 'group-a',
      value: {
        messageId: `m-${i}`,
        revision: 1,
        kind: 'created',
        bindingHash: 'old',
        status: 'indexed',
        attempt: 0,
        nextAt: 0,
      } satisfies MemoryJob,
      expected: null,
    })),
  );
  let scans = 0;
  const originalScan = app.db.scan.bind(app.db);
  app.db.scan = async <T>(kind: string, after?: string, limit?: number) => {
    if (kind === 'memory-outbox') scans++;
    return originalScan<T>(kind, after, limit);
  };
  // First pendingMutation performs the one-time index bootstrap (2 paginated scans for 250 rows)
  expect(await app.memory.pendingMutation('group-a')).toBe(false);
  const bootstrapScans = scans;
  expect(bootstrapScans).toBeGreaterThan(0);

  // Subsequent pendingMutation and idle flush calls do zero scans
  expect(await app.memory.pendingMutation('group-a')).toBe(false);
  await app.memory.flush();
  expect(scans).toBe(bootstrapScans);

  // Uncommitted prepare() for a deletion must not leave a false-positive pendingMutation
  app.memory.prepare(
    message({ id: 'ghost', kind: 'deleted', revision: 2, text: '' }),
  );
  expect(await app.memory.pendingMutation('group-a')).toBe(false);

  // Committed deletion IS detected immediately without scanning
  const delMsg = message({
    id: 'real-del',
    kind: 'deleted',
    revision: 2,
    text: '',
  });
  const writes = app.memory.prepare(delMsg);
  await app.db.commit(writes);
  expect(await app.memory.pendingMutation('group-a')).toBe(true);
  expect(scans).toBe(bootstrapScans);

  // Dead-lettered deletion re-activated by retry remains tracked
  const jobKey = writes[0]!.key;
  const row = (await app.db.get<MemoryJob>(jobKey))!;
  await app.db.commit([
    {
      ...row,
      value: { ...row.value, status: 'dead_letter', code: 'memory_http_500' },
      expected: row.revision,
    },
  ]);
  await app.memory.retry(jobKey);
  expect((await app.db.get<MemoryJob>(jobKey))!.value.status).toBe('retry');
  expect(await app.memory.pendingMutation('group-a')).toBe(true);
});

it('strictJson fast-path still rejects unescaped control characters and malformed numbers', () => {
  for (const invalid of [
    '"hello\nworld"',
    '"tab\there"',
    '"nul\u0000byte"',
    '"ctrl\x1f"',
    '-',
    '01',
    '-01',
    '1.',
    '.5',
    '+1',
    '1e',
    '1e+',
    '1E-',
    '[1,]',
    '{"a":1,}',
  ]) {
    expect(() => strictJson(invalid), invalid).toThrow();
  }
  for (const valid of [
    '0',
    '-0',
    '42',
    '-3.14159',
    '1e10',
    '2.5E-3',
    '"plain ascii + 中文 😀"',
    '"escaped\\n\\t\\"\\\\\\u4e2d"',
    '{"a":[true,false,null,-0.5,1e+2],"b":{}}',
  ]) {
    expect(strictJson(valid), valid).toEqual(JSON.parse(valid));
  }
});

it('persists full run stage trace while batching intermediate run writes', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  const m = message();
  await app.engine.ingest(m, { schedule: false });
  await app.engine.start(m);
  const run = (await app.db.list<Run>('run'))[0]!.value;
  expect(run.status).toBe('shadow');
  expect(run.stages.map((s) => s.stage)).toEqual([
    'observe',
    'decision',
    'memory',
    'context',
    'generate',
    'send.pre',
  ]);
});
