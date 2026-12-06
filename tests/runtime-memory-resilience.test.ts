import { afterEach, expect, it } from 'vitest';
import { fixture, fakeFetch, message } from './helpers.js';
import { buildMemoryQuery } from '../packages/core/src/engine.js';
import { pruneHistory } from '../packages/core/src/maintenance.js';
import { uid } from '../packages/core/src/state.js';
import type { MemoryJob } from '../packages/core/src/memory.js';
import type { Usage } from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const makeScope = (workspaceId = 'group-a', runId: string = uid()) => ({
  workspaceId,
  runId,
  pluginId: 'test',
  signal: AbortSignal.timeout(5000),
});

it('enforces per-workspace and per-role daily AI call quotas independently', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  await app.state.save(
    {
      ...app.state.config,
      budgets: {
        ...app.state.config.budgets,
        workspaceDailyCalls: 1,
        roleDailyCalls: { chat: 2 },
      },
    },
    app.state.revision,
  );
  await app.ai.generate(
    [{ role: 'user', content: 'hi' }],
    [],
    makeScope('ws-1'),
  );
  await expect(
    app.ai.generate([{ role: 'user', content: 'hi2' }], [], makeScope('ws-1')),
  ).rejects.toThrow('workspace_budget_exhausted');

  // Another workspace still has its own quota
  await app.ai.generate(
    [{ role: 'user', content: 'hi' }],
    [],
    makeScope('ws-2'),
  );

  // Third chat call hits roleDailyCalls.chat = 2 even in a fresh workspace
  await expect(
    app.ai.generate([{ role: 'user', content: 'hi' }], [], makeScope('ws-3')),
  ).rejects.toThrow('role_budget_exhausted');

  // Another role (participation) still works in ws-3
  const ans = await app.ai.decide(
    'participation',
    { text: 'ok' },
    [{ name: 'greeting', type: 'predicate', instructions: 'greeting?' }],
    makeScope('ws-3'),
  );
  expect(ans.greeting?.value).toBe(true);
});

it('falls back to secondary route on 5xx, records both usage attempts, and does not fallback on 400', async () => {
  let primaryStatus = 503;
  const hit: string[] = [];
  const app = await fixture(async (input, init) => {
    const url = String(input);
    hit.push(url);
    if (url.startsWith('http://primary.test'))
      return Response.json({ error: 'upstream' }, { status: primaryStatus });
    return fakeFetch(input, init);
  });
  cleanups.push(app.cleanup);
  await app.state.save(
    {
      ...app.state.config,
      connections: [
        ...app.state.config.connections,
        {
          id: 'primary-flaky',
          name: 'Flaky',
          provider: 'local',
          baseUrl: 'http://primary.test',
          protocol: 'systemone',
          secretRef: '',
          enabled: true,
        },
      ],
      routes: {
        ...app.state.config.routes,
        chat: {
          connectionId: 'primary-flaky',
          model: 'flaky-1',
          fallbacks: [{ connectionId: 'fixture', model: 'backup-1' }],
        },
      },
    },
    app.state.revision,
  );
  const res = await app.ai.generate(
    [{ role: 'user', content: 'hello' }],
    [],
    makeScope('group-a'),
  );
  expect(res.content).toContain('事务');
  expect(hit).toEqual([
    'http://primary.test/chat/completions',
    'http://127.0.0.1:9999/chat/completions',
  ]);
  const usages = (await app.db.list<Usage>('usage', 'group-a')).map(
    (r) => r.value,
  );
  expect(usages).toHaveLength(2);
  expect(
    usages.some(
      (u) => u.connectionId === 'primary-flaky' && u.status === 'unknown',
    ),
  ).toBe(true);
  expect(
    usages.some((u) => u.connectionId === 'fixture' && u.status === 'reported'),
  ).toBe(true);
  const audits = await app.db.list<{ event: string }>('audit', 'group-a');
  expect(audits.some((a) => a.value.event === 'ai.fallback')).toBe(true);

  // Non-retryable 400 must fail immediately without touching fallback
  hit.length = 0;
  primaryStatus = 400;
  await expect(
    app.ai.generate(
      [{ role: 'user', content: 'bad' }],
      [],
      makeScope('group-a'),
    ),
  ).rejects.toThrow('provider_http_400');
  expect(hit).toEqual(['http://primary.test/chat/completions']);
});

it('isolates hot and background AI concurrency lanes and applies background backpressure', async () => {
  let releaseBg!: () => void;
  const bgGate = new Promise<void>((r) => (releaseBg = r));
  let bgEntered!: () => void;
  const bgStarted = new Promise<void>((r) => (bgEntered = r));
  const app = await fixture(async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model === 'bg-model') {
      bgEntered();
      await bgGate;
    }
    return fakeFetch(input, init);
  });
  cleanups.push(app.cleanup);
  await app.state.save(
    {
      ...app.state.config,
      routes: {
        ...app.state.config.routes,
        atmosphere: { connectionId: 'fixture', model: 'bg-model' },
      },
      budgets: {
        ...app.state.config.budgets,
        maxConcurrentHot: 4,
        maxConcurrentBackground: 1,
      },
    },
    app.state.revision,
  );
  const q = [
    {
      name: 'style',
      type: 'choice' as const,
      instructions: 'style?',
      choices: { mixed: 'm' },
    },
  ];
  // 1 active + 4 queued fills background lane (limit=1, maxQueue=4)
  const bgActive = app.ai.decide('atmosphere', { n: 0 }, q, makeScope('g'));
  await bgStarted;
  const bgQueued = Array.from({ length: 4 }, (_, i) =>
    app.ai.decide('atmosphere', { n: i + 1 }, q, makeScope('g')),
  );
  // 6th background call immediately hits backpressure
  await expect(
    app.ai.decide('atmosphere', { n: 99 }, q, makeScope('g')),
  ).rejects.toThrow('ai_lane_backpressure');

  // Hot path chat still executes immediately without being blocked by saturated background lane
  const hot = await app.ai.generate(
    [{ role: 'user', content: 'fast' }],
    [],
    makeScope('g'),
  );
  expect(hot.content).toContain('事务');
  expect(app.ai.stats().background).toEqual({ active: 1, queued: 4 });

  releaseBg();
  await Promise.all([bgActive, ...bgQueued]);
  expect(app.ai.stats().background).toEqual({ active: 0, queued: 0 });
});

it('opens memory recall circuit breaker after repeated failures and caches identical per-run recalls', async () => {
  let failMemory = true;
  let searchCalls = 0;
  const app = await fixture(async (input, init) => {
    const url = String(input);
    if (!url.startsWith('http://memstation.res')) return fakeFetch(input, init);
    const path = new URL(url).pathname;
    if (path.endsWith('/capabilities'))
      return Response.json({
        contract_version: '1.0',
        runtime: { ai_backend: 'broker', usage_authority: 'broker' },
        status: 'ready',
        access: { workspace_id: 'remote-r' },
        capabilities: {
          server_isolation: true,
          multi_workspace: true,
          independent_ingestion: true,
          batch_idempotency: true,
          external_actor_mentions: true,
          broker: true,
        },
      });
    if (path.endsWith('/search')) {
      searchCalls++;
      if (failMemory) return Response.json({}, { status: 503 });
      return Response.json({
        memories: [
          {
            node_id: 'n1',
            workspace_id: 'remote-r',
            revision: 1,
            content: '上次是用 WAL 解决的',
            source_refs: [
              {
                workspace_id: 'remote-r',
                message_id: 's1',
                revision: 1,
                part_index: 0,
              },
            ],
          },
        ],
        trace: { returned_count: 1 },
      });
    }
    if (path.includes('/records/'))
      return Response.json({
        node_id: 'n1',
        workspace_id: 'remote-r',
        revision: 1,
        content: '上次是用 WAL 解决的',
        source_refs: [
          {
            workspace_id: 'remote-r',
            message_id: 's1',
            revision: 1,
            part_index: 0,
          },
        ],
      });
    throw new Error('unexpected_' + path);
  });
  cleanups.push(app.cleanup);
  const secretRef = await app.state.setSecret('res-mem', 'key');
  await app.state.save(
    {
      ...app.state.config,
      memory: {
        ...app.state.config.memory,
        baseUrl: 'http://memstation.res',
        secretRef,
        breakerThreshold: 2,
        breakerCooldownMs: 60000,
        bindings: [
          {
            workspaceId: 'group-a',
            remoteWorkspaceId: 'remote-r',
            integrationId: 'i',
            externalSpaceId: 'room',
            partitionId: '',
            audienceActorIds: [],
          },
        ],
      },
    },
    app.state.revision,
  );
  // 2 consecutive failures open the circuit breaker
  expect((await app.memory.recall('q', makeScope())).status).toBe('degraded');
  expect((await app.memory.recall('q', makeScope())).status).toBe('degraded');
  expect(searchCalls).toBe(2);
  expect(app.memory.breakerState('group-a').open).toBe(true);

  // 3rd call fast-fails with memory_circuit_open without calling remote search
  const fastFail = await app.memory.recall('q', makeScope());
  expect('trace' in fastFail ? fastFail.trace.failure_code : undefined).toBe(
    'memory_circuit_open',
  );
  expect(searchCalls).toBe(2);

  // Updating config binding/url resets breaker key; healthy recalls cache within same runId
  failMemory = false;
  await app.state.save(
    {
      ...app.state.config,
      memory: {
        ...app.state.config.memory,
        baseUrl: 'http://memstation.res/v2',
      },
    },
    app.state.revision,
  );
  const runScope = makeScope('group-a', 'shared-run-id');
  const r1 = await app.memory.recall('WAL', runScope);
  const r2 = await app.memory.recall('WAL', runScope);
  expect(r1.items).toHaveLength(1);
  expect(r2.items).toHaveLength(1);
  expect('trace' in r2 ? r2.trace.cached : undefined).toBe(true);
  expect(searchCalls).toBe(3); // only 1 search for both calls in same run
});

it('builds actor/time-aware memory queries and prunes only expired terminal outbox and old source mappings', async () => {
  const now = Date.parse('2026-10-30T12:00:00Z');
  const parent = message({
    id: 'm-parent',
    text: '上次配置 SQLite 连接池参数',
    actorId: 'alice',
  });
  const trig = message({
    id: 'm-child',
    text: '昨天那个怎么配的？',
    replyTo: 'm-parent',
    mentions: ['bot', 'alice'],
  });
  const built = buildMemoryQuery(trig, [parent, trig], now);
  expect(built.query).toContain('昨天那个怎么配的？');
  expect(built.query).toContain('SQLite 连接池');
  expect(built.options.actorIds).toEqual(['alice']);
  expect(built.options.from).toBe(new Date(now - 4 * 86400000).toISOString());

  const app = await fixture();
  cleanups.push(app.cleanup);
  const oldAt = now - 35 * 86400000;
  const veryOldAt = now - 70 * 86400000;
  const mkJob = (status: MemoryJob['status']): MemoryJob => ({
    messageId: 'm',
    revision: 1,
    kind: 'created',
    bindingHash: 'h',
    status,
    attempt: 0,
    nextAt: 0,
  });
  await app.db.commit([
    {
      key: 'memory-outbox:indexed-old',
      kind: 'memory-outbox',
      scope: 'g',
      value: mkJob('indexed'),
      expected: null,
      at: oldAt,
    },
    {
      key: 'memory-outbox:skipped-old',
      kind: 'memory-outbox',
      scope: 'g',
      value: mkJob('skipped'),
      expected: null,
      at: oldAt,
    },
    {
      key: 'memory-outbox:dlq-old',
      kind: 'memory-outbox',
      scope: 'g',
      value: mkJob('dead_letter'),
      expected: null,
      at: oldAt,
    },
    {
      key: 'memory-outbox:pending-old',
      kind: 'memory-outbox',
      scope: 'g',
      value: mkJob('pending_policy'),
      expected: null,
      at: oldAt,
    },
    {
      key: 'memory-source:mid',
      kind: 'memory-source',
      scope: 'g',
      value: { id: 'r1', revision: 1 },
      expected: null,
      at: oldAt,
    },
    {
      key: 'memory-source:ancient',
      kind: 'memory-source',
      scope: 'g',
      value: { id: 'r2', revision: 1 },
      expected: null,
      at: veryOldAt,
    },
  ]);
  const summary = await pruneHistory(app.state, now);
  expect(summary.memoryOutboxRemoved).toBe(2);
  expect(summary.memorySourceRemoved).toBe(1);
  expect(await app.db.get('memory-outbox:indexed-old')).toBeUndefined();
  expect(await app.db.get('memory-outbox:skipped-old')).toBeUndefined();
  expect(await app.db.get('memory-outbox:dlq-old')).toBeDefined();
  expect(await app.db.get('memory-outbox:pending-old')).toBeDefined();
  expect(await app.db.get('memory-source:mid')).toBeDefined();
  expect(await app.db.get('memory-source:ancient')).toBeUndefined();
});
