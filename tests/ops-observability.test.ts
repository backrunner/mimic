import { afterEach, expect, it } from 'vitest';
import { fixture, message } from './helpers.js';
import type { Run } from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function startApi() {
  const app = await fixture();
  cleanups.push(app.cleanup);
  await new Promise<void>((r) => app.api.listen(0, '127.0.0.1', r));
  const port = (app.api.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    authorization: 'Bearer test-internal-token',
    'content-type': 'application/json',
  };
  return { app, base, headers };
}

it('serves readiness and component health diagnostics with proper auth boundaries', async () => {
  const { base, headers } = await startApi();
  // /health/ready is accessible without auth for container probes
  const ready = await fetch(base + '/health/ready');
  expect(ready.status).toBe(200);
  expect(await ready.json()).toMatchObject({ status: 'ready', mode: 'shadow' });

  // /health/components requires internal bearer token
  expect((await fetch(base + '/health/components')).status).toBe(401);
  const compRes = await fetch(base + '/health/components', { headers });
  expect(compRes.status).toBe(200);
  const comp = await compRes.json();
  expect(comp.status).toBe('ready');
  expect(Object.keys(comp.components).sort()).toEqual([
    'ai',
    'memory',
    'onebot',
    'qq',
    'safety',
    'sandbox',
    'scheduler',
    'storage',
  ]);
  expect(comp.components.storage.status).toBe('ready');
  expect(comp.components.ai.lanes).toEqual({
    hot: { active: 0, queued: 0 },
    background: { active: 0, queued: 0 },
  });
  // Alias /api/health returns the same payload for Dashboard BFF
  expect((await fetch(base + '/api/health', { headers })).status).toBe(200);
});

it('tracks soul version history and rolls back with optimistic CAS', async () => {
  const { app, base, headers } = await startApi();
  const rev1 = app.state.revision;
  const firstSoul = app.state.config.soul;
  await app.state.save(
    { ...app.state.config, soul: '第二版人格：更简短直接。' },
    app.state.revision,
  );
  await app.state.save(
    { ...app.state.config, soul: '第三版人格：实验性语气。' },
    app.state.revision,
  );
  const histRes = await fetch(base + '/api/soul/history', { headers });
  expect(histRes.status).toBe(200);
  const history = (await histRes.json()).items;
  expect(history.length).toBeGreaterThanOrEqual(3);
  const v2 = history.find((h: any) => h.value.soul.includes('第二版'));
  expect(v2).toBeDefined();

  // Stale revision conflicts with 409
  const conflict = await fetch(base + '/api/soul/rollback', {
    method: 'POST',
    headers,
    body: JSON.stringify({ targetRevision: v2.value.revision, revision: rev1 }),
  });
  expect(conflict.status).toBe(409);

  // Valid rollback restores v2 soul cleanly
  const ok = await fetch(base + '/api/soul/rollback', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      targetRevision: v2.value.revision,
      revision: app.state.revision,
    }),
  });
  expect(ok.status).toBe(200);
  expect(app.state.config.soul).toBe('第二版人格：更简短直接。');
  expect(app.state.config.soul).not.toBe(firstSoul);
});

it('records human feedback on runs and exports sanitized usage in JSON and CSV', async () => {
  const { app, base, headers } = await startApi();
  const m = message();
  await app.engine.ingest(m, { schedule: false });
  await app.engine.start(m);
  const run = (await app.db.list<Run>('run', 'group-a'))[0]!.value;

  const fbRes = await fetch(base + '/api/feedback', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      runId: run.id,
      workspaceId: 'group-a',
      label: 'good',
      note: '回答简短准确',
    }),
  });
  expect(fbRes.status).toBe(201);

  const listRes = await fetch(base + '/api/feedback?scope=group-a', {
    headers,
  });
  expect(listRes.status).toBe(200);
  const fbData = await listRes.json();
  expect(fbData.summary.total).toBe(1);
  expect(fbData.summary.byLabel.good).toBe(1);
  expect(fbData.summary.nativeDecisions).toBe(1);

  const jsonExport = await (
    await fetch(base + '/api/usage/export', { headers })
  ).json();
  expect(jsonExport.coverage.total).toBe(4);
  expect(jsonExport.coverage.reported).toBe(4);
  expect(JSON.stringify(jsonExport)).not.toContain('test-internal-token');
  expect(JSON.stringify(jsonExport)).not.toContain('数据库写入');

  const csvRes = await fetch(base + '/api/usage/export?format=csv', {
    headers,
  });
  expect(csvRes.status).toBe(200);
  expect(csvRes.headers.get('content-type')).toContain('text/csv');
  const csv = await csvRes.text();
  expect(csv.split('\n')[0]).toContain('id,at,workspaceId');
  expect(csv.split('\n').length).toBe(5); // header + 4 usage rows
});

it('streams live audit and run events over SSE and cleans up on disconnect', async () => {
  const { app, base, headers } = await startApi();
  const abort = new AbortController();
  const res = await fetch(base + '/api/logs/stream', {
    headers: { authorization: headers.authorization },
    signal: abort.signal,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readUntil = async (needle: string) => {
    while (!buffer.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  };
  await readUntil('event: ready');
  await app.state.audit('sse.test_event', { ok: true }, 'group-a');
  await readUntil('event: audit');
  expect(buffer).toContain('sse.test_event');

  const m = message({ id: 'sse-m1', sourceId: 'sse-m1' });
  await app.engine.ingest(m, { schedule: false });
  await app.engine.start(m);
  await readUntil('event: run');
  expect(buffer).toContain('sse-m1');
  abort.abort();
  await reader.cancel().catch(() => {});
});
