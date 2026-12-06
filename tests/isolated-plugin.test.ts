import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/daemon/src/app.js';
import { fakeFetch, message } from './helpers.js';
import type { Config, Run } from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

it('runs trust=isolated tool plugins in a --permission child process with scoped RPC, stripped env, and blocked host FS', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mimic-iso-data-'));
  const pluginDir = await mkdtemp(join(tmpdir(), 'mimic-iso-plug-'));
  const pluginFile = join(pluginDir, 'plugin.mjs');
  await writeFile(
    pluginFile,
    `import { readFile } from 'node:fs/promises';
export default {
  manifest: {
    id: 'iso-probe',
    name: 'Isolated Probe',
    kind: 'tool',
    version: '1.0.0',
    dependencies: [],
    permissions: ['data.read', 'data.write'],
    admin: '',
    trust: 'isolated',
  },
  setup(registrar) {
    registrar.tool({
      name: 'iso_probe',
      definition: {
        type: 'function',
        function: {
          name: 'iso_probe',
          description: 'Probe isolated sandbox boundaries',
          parameters: { type: 'object', properties: { secretPath: { type: 'string' } } },
        },
      },
      effect: 'read',
      async execute(input, ctx) {
        await ctx.data.put('counter', { ok: true }, null);
        const stored = await ctx.data.get('counter');
        let fsBlocked = false;
        try {
          await readFile(input.secretPath, 'utf8');
        } catch (e) {
          fsBlocked = e?.code === 'ERR_ACCESS_DENIED';
        }
        let permBlocked = false;
        try {
          await ctx.ai.decide('safety', {}, []);
        } catch (e) {
          permBlocked = String(e?.message).includes('plugin_permission_denied');
        }
        return {
          stored: stored?.value ?? null,
          fsBlocked,
          permBlocked,
          leakedEnv: Boolean(process.env.MIMIC_INTERNAL_TOKEN),
          workspace: ctx.scope.workspaceId,
        };
      },
    });
  },
};
`,
  );
  const prevToken = process.env.MIMIC_INTERNAL_TOKEN;
  process.env.MIMIC_INTERNAL_TOKEN = 'host-only-secret-token';
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp(dataDir, {
      fetcher: fakeFetch,
      internalToken: 'host-only-secret-token',
      isolatedPlugins: [pluginFile],
    });
    cleanups.push(async () => {
      await app?.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(pluginDir, { recursive: true, force: true });
    });
    const tool = app.engine.tools.find((t) => t.name === 'iso_probe');
    expect(tool).toBeDefined();
    expect(tool!.pluginId).toBe('iso-probe');
    const result = (await tool!.execute(
      { secretPath: join(dataDir, 'master.key') },
      {
        workspaceId: 'ws-iso',
        runId: 'run-1',
        pluginId: 'core',
        signal: AbortSignal.timeout(5000),
        request: { speaker: 'a', text: 'probe' },
        results: [],
      },
    )) as Record<string, unknown>;
    expect(result).toEqual({
      stored: { ok: true },
      fsBlocked: true,
      permBlocked: true,
      leakedEnv: false,
      workspace: 'ws-iso',
    });
    // Data was confined strictly to plugin:iso-probe:ws-iso:counter
    expect(
      (await app.db.get('plugin:iso-probe:ws-iso:counter'))?.value,
    ).toEqual({ ok: true });

    // Disabling plugin blocks future invocations
    await app.state.save(
      { ...app.state.config, disabledPlugins: ['iso-probe'] },
      app.state.revision,
    );
    await expect(
      tool!.execute(
        { secretPath: join(dataDir, 'master.key') },
        {
          workspaceId: 'ws-iso',
          runId: 'run-2',
          pluginId: 'core',
          signal: AbortSignal.timeout(5000),
          request: { speaker: 'a', text: 'probe' },
          results: [],
        },
      ),
    ).rejects.toThrow('plugin_disabled');
  } finally {
    if (prevToken === undefined) delete process.env.MIMIC_INTERNAL_TOKEN;
    else process.env.MIMIC_INTERNAL_TOKEN = prevToken;
  }
});

it('executes isolated hook plugins across IPC and enforces hook deny decisions', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mimic-iso-hook-data-'));
  const pluginDir = await mkdtemp(join(tmpdir(), 'mimic-iso-hook-plug-'));
  const pluginFile = join(pluginDir, 'hook.mjs');
  await writeFile(
    pluginFile,
    `export default {
  manifest: {
    id: 'iso-guard',
    name: 'Isolated Guard',
    kind: 'behavior',
    version: '1.0.0',
    dependencies: [],
    permissions: ['hook.input.pre'],
    admin: '',
    trust: 'isolated',
  },
  setup(registrar) {
    registrar.hook({
      id: 'deny-secret-word',
      stage: 'input.pre',
      priority: 10,
      timeoutMs: 3000,
      required: true,
      async execute(subject) {
        if (String(subject?.text ?? '').includes('BLOCKME'))
          return { allow: false, reason: 'blocked_by_isolated_hook' };
        return { allow: true };
      },
    });
  },
};
`,
  );
  const app = await createApp(dataDir, {
    fetcher: fakeFetch,
    internalToken: 'test-token',
    isolatedPlugins: [pluginFile],
  });
  cleanups.push(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(pluginDir, { recursive: true, force: true });
  });
  const config: Config = {
    ...app.state.config,
    connections: [
      {
        id: 'fixture',
        name: 'Fixture',
        provider: 'local',
        baseUrl: 'http://127.0.0.1:9999',
        protocol: 'systemone',
        secretRef: '',
        enabled: true,
      },
    ],
    routes: Object.fromEntries(
      ['chat', 'participation', 'atmosphere', 'safety'].map((role) => [
        role,
        { connectionId: 'fixture', model: 'fixture' },
      ]),
    ),
    behavior: { ...app.state.config.behavior, debounceMs: 0 },
  };
  await app.state.save(config, app.state.revision);
  const blocked = message({ id: 'b1', sourceId: 'b1', text: 'please BLOCKME' });
  await app.engine.ingest(blocked, { schedule: false });
  await app.engine.start(blocked);
  expect((await app.db.list<Run>('run', 'group-a'))[0]!.value.status).toBe(
    'silent',
  );
});
