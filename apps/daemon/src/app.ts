import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { strictJsonBytes } from '../../../packages/contracts/src/json.js';
import { SqliteStorage } from '../../../plugins/storage-sqlite/src/index.js';
import {
  State,
  uid,
  errorCode,
  hash,
} from '../../../packages/core/src/state.js';
import {
  AIRuntime,
  limitedJson,
} from '../../../packages/ai-runtime/src/index.js';
import { ConversationEngine } from '../../../packages/core/src/engine.js';
import { createDecisionSafetyPlugin } from '../../../plugins/safety-decisions/src/index.js';
import { disabledMemory } from '../../../plugins/memory-disabled/src/index.js';
import { MemoryService } from '../../../packages/core/src/memory.js';
import { MemStationTransport } from '../../../plugins/memory-memstation/src/index.js';
import { MemoryBroker } from '../../../packages/ai-runtime/src/memory-broker.js';
import {
  QQAdapter,
  normalizeQQEvent,
  verifyQQ,
  qqChallenge,
} from '../../../plugins/protocol-qq/src/index.js';
import {
  OneBotAdapter,
  normalizeOneBotEvent,
  verifyOneBot,
} from '../../../plugins/protocol-onebot/src/index.js';
import { createTools } from '../../../plugins/tools/src/index.js';
import { createVisionMediaParser } from '../../../plugins/media-vision/src/index.js';
import { builtinModelProviders } from '../../../plugins/models/src/index.js';
import {
  Scheduler,
  preview,
  type ScheduledJob,
} from '../../../packages/scheduler/src/index.js';
import { pruneHistory } from '../../../packages/core/src/maintenance.js';
import { screenedContext } from '../../../packages/core/src/context.js';
import { refreshProfile } from '../../../packages/core/src/profiles.js';
import {
  installPlugins,
  type MimicPlugin,
} from '../../../packages/plugin-sdk/src/host.js';
import { IsolatedPluginHost } from '../../../packages/plugin-sdk/src/isolated.js';
import { catalog } from '../../../packages/plugin-sdk/src/catalog.js';
import {
  type Message,
  type Workspace,
  type Run,
  type Usage,
  type ProtocolAdapter,
  type StorageProvider,
  type MemoryProvider,
  type SafetyProvider,
  type RecordEntry,
  scheduleSchema,
} from '../../../packages/contracts/src/index.js';
export async function body(req: IncomingMessage, max = 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new Error('request_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}
function authorized(value: string | undefined, token: string) {
  const a = Buffer.from(value?.replace(/^Bearer /, '') ?? ''),
    b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
export async function createApp(
  dataDir: string,
  options: {
    fetcher?: typeof fetch;
    internalToken?: string;
    plugins?: MimicPlugin[];
    isolatedPlugins?: string[];
    storage?: StorageProvider;
    memory?: MemoryProvider;
  } = {},
) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const db =
    options.storage ?? new SqliteStorage(join(dataDir, 'mimic.sqlite'));
  let rollback: (() => Promise<void>) | undefined;
  try {
    const state = new State(db, dataDir);
    await state.init();
    let token = options.internalToken ?? process.env.MIMIC_INTERNAL_TOKEN;
    const tokenPath = join(dataDir, 'control.token');
    if (!token) {
      try {
        token = (await readFile(tokenPath, 'utf8')).trim();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        token = randomBytes(32).toString('hex');
        await writeFile(tokenPath, token, { mode: 0o600, flag: 'wx' });
      }
    }
    if (!token.trim()) throw new Error('internal_token_empty');
    const ai = new AIRuntime(state, options.fetcher),
      safety: SafetyProvider = {
        id: 'unconfigured',
        async check() {
          return { allow: false, reason: 'safety_unconfigured' };
        },
      },
      qq = new QQAdapter(state, options.fetcher),
      onebot = new OneBotAdapter(state, options.fetcher);
    builtinModelProviders.forEach((provider) => ai.register(provider));
    const memory: MemoryService = new MemoryService(state, () => engine.safety);
    memory.register(
      new MemStationTransport(
        () => state.config.memory,
        (ref) => state.secret(ref),
        options.fetcher,
      ),
    );
    const memoryBroker = new MemoryBroker(state, ai);
    const broker = createServer(async (req, res) => {
      try {
        await memoryBroker.handle(req, res, async () =>
          strictJsonBytes(await body(req, 2 * 1024 * 1024)),
        );
      } catch {
        if (!res.headersSent) send(res, 500, { error: 'broker_failed' });
        else res.end();
      }
    });
    const protocols = new Map<string, ProtocolAdapter>([
      ['qq', qq],
      ['onebot', onebot],
      [
        'replay',
        {
          id: 'replay',
          coverage: () => 'all_messages',
          async send() {
            return { status: 'sent' as const, id: `local-${uid()}` };
          },
          async react() {
            return { status: 'sent' as const, id: `local-react-${uid()}` };
          },
        },
      ],
    ]);
    const engine: ConversationEngine = new ConversationEngine(
        state,
        ai,
        safety,
        options.memory ?? memory,
        protocols,
        createTools(state, ai),
        options.memory ? undefined : memory,
        [createVisionMediaParser(state, ai, { fetcher: options.fetcher })],
      ),
      scheduler = new Scheduler(state, engine);
    const lifecycle = new AbortController();
    const isolatedHost = new IsolatedPluginHost();
    rollback = async () => {
      lifecycle.abort();
      await Promise.allSettled(
        [...protocols.values()].map((adapter) => adapter.stop?.()),
      );
      await scheduler.stop();
      await engine.cancelAll();
      await isolatedHost.close();
      await memory.close();
      await memoryBroker.close();
    };
    const defaultSafety = createDecisionSafetyPlugin();
    const plugins = options.plugins ?? [];
    const pluginDeps = {
      state,
      db,
      ai,
      memory: options.memory ?? memory,
      engine,
      scheduler,
    };
    await installPlugins(
      [defaultSafety, ...plugins],
      pluginDeps,
      catalog.filter((manifest) => manifest.id !== defaultSafety.manifest.id),
    );
    const installedCatalog = [...catalog, ...plugins.map((p) => p.manifest)];
    for (const modulePath of options.isolatedPlugins ?? []) {
      const manifest = await isolatedHost.load(
        modulePath,
        pluginDeps,
        installedCatalog,
      );
      installedCatalog.push(manifest);
    }
    for (const row of await memory.rows<any>('memory-broker'))
      if (row.value.status === 'processing')
        await db.commit([
          {
            ...row,
            value: {
              ...row.value,
              status: 'unknown',
              code: 'interrupted_request',
            },
            expected: row.revision,
            at: row.at,
          },
        ]);
    // Never replay ambiguous network sends after a crash.
    const interrupted = new Map<
      string,
      { row: RecordEntry<Run>; delivery?: string }
    >();
    for await (const row of state.scan<Run>('run'))
      if (
        ['observing', 'deciding', 'generating', 'deferred'].includes(
          row.value.status,
        )
      )
        interrupted.set(row.value.id, { row });
    for await (const item of state.scan<{ status: string; runId?: string }>(
      'send',
    )) {
      const run = item.value.runId
        ? interrupted.get(item.value.runId)
        : undefined;
      if (run)
        run.delivery =
          item.value.status === 'sending' ? 'unknown' : item.value.status;
      if (item.value.status === 'sending')
        await db.commit([
          {
            key: item.key,
            kind: item.kind,
            scope: item.scope,
            value: {
              ...item.value,
              status: 'unknown',
              code: 'restart_during_send',
            },
            expected: item.revision,
          },
        ]);
    }
    for (const { row, delivery } of interrupted.values()) {
      const status =
        delivery === 'sent'
          ? 'sent'
          : delivery === 'unknown'
            ? 'unknown'
            : delivery === 'failed'
              ? 'failed'
              : 'cancelled';
      await db.commit([
        {
          ...row,
          value: {
            ...row.value,
            status,
            reason: delivery
              ? 'restart_after_delivery_reservation'
              : 'restart_during_run',
            endedAt: Date.now(),
          },
          expected: row.revision,
          at: row.at,
        },
      ]);
    }
    for await (const row of state.scan<Usage>('usage'))
      if (row.value.status === 'pending')
        await db.commit([
          {
            key: row.key,
            kind: row.kind,
            scope: row.scope,
            value: {
              ...row.value,
              status: 'unknown',
              error: 'interrupted_request',
            },
            expected: row.revision,
          },
        ]);
    for (const adapter of protocols.values())
      await adapter.start?.((event) => engine.ingest(event), lifecycle.signal);
    memory.start();
    const maintenance = setInterval(() => {
      void pruneHistory(state).catch((e) =>
        state.audit('retention.failed', { code: errorCode(e) }),
      );
    }, 86400000);
    maintenance.unref();
    const sseClients = new Set<() => void>();
    const componentHealth = async () => {
      const stats = await db.stats();
      const cfg = state.config;
      const openBreakers = cfg.memory.bindings
        .map((b) => ({
          workspaceId: b.workspaceId,
          ...memory.breakerState(b.workspaceId),
        }))
        .filter((b) => b.open);
      return {
        status: cfg.paused
          ? 'paused'
          : openBreakers.length || cfg.safety.mode === 'off'
            ? 'degraded'
            : 'ready',
        mode: cfg.mode,
        revision: state.revision,
        components: {
          storage: { status: 'ready', ...stats },
          ai: {
            status: Object.keys(cfg.routes).length ? 'ready' : 'unconfigured',
            configuredRoles: Object.keys(cfg.routes),
            lanes: ai.stats(),
          },
          qq: {
            status:
              !cfg.qq.enabled || cfg.disabledPlugins.includes('protocol-qq')
                ? 'disabled'
                : cfg.qq.appId && cfg.qq.secretRef
                  ? 'ready'
                  : 'degraded',
            receive: cfg.qq.receive,
            proactive: cfg.qq.proactive,
          },
          onebot: {
            status:
              !cfg.onebot.enabled ||
              cfg.disabledPlugins.includes('protocol-onebot')
                ? 'disabled'
                : cfg.onebot.selfId
                  ? 'ready'
                  : 'degraded',
            receive: cfg.onebot.receive,
            proactive: cfg.onebot.proactive,
          },
          memory: {
            status: !cfg.memory.enabled
              ? 'disabled'
              : openBreakers.length
                ? 'degraded'
                : 'ready',
            provider: cfg.memory.provider,
            bindings: cfg.memory.bindings.length,
            openBreakers,
            brokerEnabled: cfg.memory.broker.enabled,
          },
          scheduler: {
            status: cfg.disabledPlugins.includes('behavior-scheduled')
              ? 'disabled'
              : 'ready',
          },
          safety: {
            status: cfg.safety.mode === 'off' ? 'degraded' : 'ready',
            mode: cfg.safety.mode,
            provider: engine.safety.id,
          },
          sandbox: {
            status: process.env.MIMIC_SANDBOX_URL
              ? 'configured'
              : 'unconfigured',
            driver: cfg.tools.sandboxDriver,
          },
        },
      };
    };
    const api = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/health/live')
        return send(res, 200, { status: 'alive' });
      if (url.pathname === '/health/ready') {
        try {
          await db.stats();
          if (state.revision < 1)
            return send(res, 503, {
              status: 'not_ready',
              reason: 'config_uninitialized',
            });
          return send(res, 200, {
            status: 'ready',
            mode: state.config.mode,
            paused: state.config.paused,
          });
        } catch (e) {
          return send(res, 503, {
            status: 'not_ready',
            reason: errorCode(e),
          });
        }
      }
      if (!authorized(req.headers.authorization, token!))
        return send(res, 401, { error: 'unauthorized' });
      try {
        if (
          req.method === 'GET' &&
          (url.pathname === '/health/components' ||
            url.pathname === '/api/health')
        )
          return send(res, 200, await componentHealth());
        if (req.method === 'GET' && url.pathname === '/api/logs/stream') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-store',
            connection: 'keep-alive',
            'x-content-type-options': 'nosniff',
          });
          res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
          const unsubscribe = state.subscribe(({ type, data }) => {
            if (res.destroyed || res.writableEnded) return;
            res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          });
          const ping = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
          }, 15000);
          ping.unref();
          const stopStream = () => {
            clearInterval(ping);
            unsubscribe();
            sseClients.delete(stopStream);
            if (!res.destroyed && !res.writableEnded) res.end();
          };
          sseClients.add(stopStream);
          req.on('close', stopStream);
          return;
        }
        const scope = url.searchParams.get('scope') ?? undefined;
        const limit = Math.min(
          Number(url.searchParams.get('limit') ?? 100),
          200,
        );
        if (!Number.isInteger(limit) || limit < 1)
          throw new Error('invalid_limit');
        const payload =
          req.method === 'POST' || req.method === 'PUT'
            ? await body(req, 2 * 1024 * 1024)
            : undefined;
        const data = payload?.length
          ? z.record(z.string(), z.any()).parse(strictJsonBytes(payload))
          : {};
        const pluginConfig = url.pathname.match(
          /^\/api\/plugins\/([a-z][a-z0-9-]*)\/config\/([a-zA-Z0-9_.-]{1,100})$/,
        );
        if (pluginConfig) {
          const [, pluginId, key] = pluginConfig;
          if (!installedCatalog.some((p) => p.id === pluginId))
            throw new Error('plugin_missing');
          const storageKey = `plugin-config:${pluginId}:${key}`;
          if (req.method === 'GET')
            return send(res, 200, {
              record: (await db.get(storageKey)) ?? null,
            });
          if (req.method === 'PUT') {
            const value = z.json().parse(data.value);
            if (JSON.stringify(value).length > 65536)
              throw new Error('plugin_record_too_large');
            await db.commit([
              {
                key: storageKey,
                kind: 'plugin-config',
                scope: 'system',
                value,
                expected: z.number().int().nullable().parse(data.revision),
              },
            ]);
            await engine.cancelAll();
            return send(res, 200, { record: await db.get(storageKey) });
          }
        }
        if (req.method === 'GET' && url.pathname === '/api/overview') {
          const [workspaces, runs, usage, jobs] = await Promise.all([
            db.list<Workspace>('workspace', undefined, 200),
            db.list<Run>('run', undefined, 100),
            db.list<Usage>('usage', undefined, 1000),
            db.list('job', undefined, 10),
          ]);
          return send(res, 200, {
            status: state.config.paused ? 'paused' : 'ready',
            mode: state.config.mode,
            memory: state.config.memory.enabled
              ? state.config.memory.provider
              : 'disabled',
            workspaces: workspaces.length,
            runs: runs.map((r) => r.value).slice(0, 8),
            usage: {
              calls: usage.length,
              inputTokens: usage.reduce(
                (n, r) => n + (r.value.inputTokens ?? 0),
                0,
              ),
              outputTokens: usage.reduce(
                (n, r) => n + (r.value.outputTokens ?? 0),
                0,
              ),
              unknown: usage.filter((r) => r.value.status === 'unknown').length,
              window: 'latest_1000_calls',
              cost: null,
            },
            jobs: jobs.map((r) => r.value),
            configured: Object.keys(state.config.routes),
            qqEnabled: state.config.qq.enabled,
          });
        }
        if (url.pathname === '/api/config') {
          if (req.method === 'GET')
            return send(res, 200, {
              config: state.config,
              revision: state.revision,
            });
          if (req.method === 'PUT') {
            await state.save(
              data.config,
              z.number().int().parse(data.revision),
            );
            qq.reset();
            await engine.cancelAll();
            return send(res, 200, {
              config: state.config,
              revision: state.revision,
            });
          }
        }
        if (url.pathname === '/api/memory' && req.method === 'GET') {
          return send(res, 200, {
            enabled: state.config.memory.enabled,
            bindings: state.config.memory.bindings,
            jobs: await db.list('memory-outbox', scope, limit),
            recalls: await db.list('memory-recall', scope, limit),
            operations: await db.list('memory-operation', scope, limit),
          });
        }
        if (req.method === 'POST' && url.pathname === '/api/memory/probe')
          return send(
            res,
            200,
            await memory
              .provider()
              .probe(memory.context(z.string().parse(data.workspaceId))),
          );
        if (req.method === 'POST' && url.pathname === '/api/memory/flush') {
          await memory.flush();
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/memory/retry') {
          await memory.retry(z.string().parse(data.key));
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/memory/search')
          return send(
            res,
            200,
            await memory.recall(
              z.string().min(1).max(16000).parse(data.query),
              memory.context(z.string().parse(data.workspaceId)),
              z
                .object({
                  actorIds: z
                    .array(z.string().min(1).max(256))
                    .max(64)
                    .optional(),
                  from: z.iso.datetime().optional(),
                  to: z.iso.datetime().optional(),
                })
                .parse(data),
            ),
          );
        if (req.method === 'POST' && url.pathname === '/api/memory/inspect')
          return send(
            res,
            200,
            await memory
              .provider()
              .inspect(
                z.string().parse(data.id),
                memory.context(z.string().parse(data.workspaceId)),
              ),
          );
        if (req.method === 'POST' && url.pathname === '/api/memory/source')
          return send(
            res,
            200,
            await memory
              .provider()
              .source(
                z.string().parse(data.id),
                memory.context(z.string().parse(data.workspaceId)),
              ),
          );
        if (req.method === 'POST' && url.pathname === '/api/memory/operation') {
          const input = z
            .object({
              workspaceId: z.string(),
              action: z.enum([
                'forget',
                'retract',
                'export',
                'operation',
                'finalize',
              ]),
              value: z.record(z.string(), z.unknown()),
              key: z.string().min(1).max(200),
            })
            .strict()
            .parse(data);
          const result = await memory
            .provider()
            .operation(
              input.action,
              input.value,
              input.key,
              memory.context(input.workspaceId),
            );
          const key =
              'memory-operation:' + hash([input.workspaceId, input.key]),
            prior = await db.get(key);
          await db.commit([
            {
              key,
              kind: 'memory-operation',
              scope: input.workspaceId,
              value: { ...result, result: undefined },
              expected: prior?.revision ?? null,
            },
          ]);
          await engine.cancelAll();
          return send(res, 200, result);
        }
        if (req.method === 'POST' && url.pathname === '/api/secrets') {
          const input = z
            .object({
              name: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
              value: z.string().min(1),
            })
            .parse(data);
          return send(res, 200, {
            ref: await state.setSecret(
              input.name.slice(0, 63) + '-' + uid(),
              input.value,
            ),
          });
        }
        if (req.method === 'GET' && url.pathname === '/api/plugins')
          return send(res, 200, {
            items: installedCatalog.map((p) => ({
              ...p,
              enabled: !state.config.disabledPlugins.includes(p.id),
              status:
                p.id === 'memory-memstation'
                  ? state.config.memory.enabled
                    ? 'configured'
                    : 'disabled'
                  : p.id === 'tool-node'
                    ? 'requires_preflight'
                    : p.id === 'protocol-qq' && !state.config.qq.enabled
                      ? 'unconfigured'
                      : 'available',
            })),
          });
        const kinds: Record<string, string> = {
          '/api/workspaces': 'workspace',
          '/api/messages': 'message',
          '/api/runs': 'run',
          '/api/usage': 'usage',
          '/api/logs': 'audit',
          '/api/tasks': 'schedule',
          '/api/jobs': 'job',
          '/api/frames': 'frame',
          '/api/topics': 'topic',
          '/api/profiles': 'group-profile',
        };
        if (req.method === 'GET' && kinds[url.pathname]) {
          const cursor = url.searchParams.has('cursor')
            ? z
                .object({
                  at: z.number().int().safe(),
                  key: z.string().min(1).max(1000),
                })
                .parse(
                  JSON.parse(
                    Buffer.from(
                      z
                        .string()
                        .max(2048)
                        .regex(/^[A-Za-z0-9_-]+$/)
                        .parse(url.searchParams.get('cursor')),
                      'base64url',
                    ).toString('utf8'),
                  ),
                )
            : undefined;
          const rows = await db.list(
            kinds[url.pathname]!,
            scope,
            limit,
            cursor?.at ??
              (url.searchParams.has('before')
                ? z.coerce
                    .number()
                    .int()
                    .safe()
                    .parse(url.searchParams.get('before'))
                : undefined),
            cursor?.key,
          );
          return send(res, 200, {
            items: rows,
            nextBefore: rows.length === limit ? rows.at(-1)?.at : null,
            nextCursor:
              rows.length === limit
                ? Buffer.from(
                    JSON.stringify({
                      at: rows.at(-1)!.at,
                      key: rows.at(-1)!.key,
                    }),
                  ).toString('base64url')
                : null,
          });
        }
        if (req.method === 'PUT' && url.pathname === '/api/workspaces') {
          const input = z
            .object({
              id: z.string(),
              revision: z.number(),
              name: z.string().min(1).max(100),
              paused: z.boolean(),
              proactive: z.boolean(),
            })
            .parse(data);
          const row = await db.get<Workspace>(`workspace:${input.id}`);
          if (!row) throw new Error('workspace_missing');
          await db.commit([
            {
              key: row.key,
              kind: 'workspace',
              scope: row.scope,
              value: {
                ...row.value,
                name: input.name,
                paused: input.paused,
                protocolPaused: false,
                proactive: input.proactive,
                revision: row.value.revision + 1,
              },
              expected: input.revision,
            },
          ]);
          await engine.cancelAll();
          return send(res, 200, { ok: true });
        }
        if (url.pathname === '/api/workspaces/atmosphere') {
          if (req.method === 'POST') {
            const input = z
              .object({
                workspaceId: z.string().min(1).max(200),
                tone: z.enum([
                  'professional',
                  'playful',
                  'supportive',
                  'neutral',
                ]),
                ttlMs: z
                  .number()
                  .int()
                  .min(60000)
                  .max(4 * 3600000)
                  .default(1800000),
                reason: z.string().min(1).max(200).default('admin_override'),
              })
              .strict()
              .parse(data);
            const wsRow = await db.get<Workspace>(
              `workspace:${input.workspaceId}`,
            );
            if (!wsRow) throw new Error('workspace_missing');
            const now = Date.now(),
              key = `atmosphere-override:${input.workspaceId}`,
              prior = await db.get(key);
            const override = {
              tone: input.tone,
              reason: input.reason,
              setAt: now,
              expiresAt: now + input.ttlMs,
            };
            await db.commit([
              {
                key,
                kind: 'atmosphere-override',
                scope: input.workspaceId,
                value: override,
                expected: prior?.revision ?? null,
                at: now,
              },
            ]);
            await state.audit(
              'workspace.atmosphere_override',
              override,
              input.workspaceId,
            );
            await engine.cancelAll();
            return send(res, 200, { override });
          }
          if (req.method === 'DELETE') {
            if (!scope) throw new Error('workspace_missing');
            const row = await db.get(`atmosphere-override:${scope}`);
            if (row) {
              await db.delete(row.key, row.revision);
              await state.audit('workspace.atmosphere_cleared', {}, scope);
              await engine.cancelAll();
            }
            return send(res, 200, { ok: true });
          }
        }
        if (req.method === 'POST' && url.pathname === '/api/replay') {
          const input = z
            .object({
              id: z.string().min(1).max(200).optional(),
              workspace: z.string().min(1).max(80).default('开发回放'),
              actor: z.string().min(1).max(80).default('小林'),
              actorId: z.string().min(1).max(120).optional(),
              actorName: z.string().min(1).max(120).optional(),
              text: z.string().max(16000).default(''),
              mention: z.boolean().optional(),
              mentions: z.array(z.string().min(1).max(120)).max(100).optional(),
              replyTo: z.string().min(1).max(200).optional(),
              quote: z
                .object({
                  actorId: z.string().min(1).max(120).optional(),
                  text: z.string().max(8000),
                  sourceId: z.string().min(1).max(200).optional(),
                })
                .optional(),
              kind: z.enum(['created', 'edited', 'deleted']).default('created'),
              revision: z.number().int().positive().default(1),
              bot: z.boolean().default(false),
              direct: z.boolean().default(false),
              schedule: z.boolean().default(true),
            })
            .parse(data);
          if (input.kind !== 'deleted' && !input.text.length)
            throw new Error('validation_failed');
          const id = input.id ?? uid();
          const mentions = input.mentions
            ? [...input.mentions]
            : (input.mention ?? true)
              ? ['bot']
              : [];
          const message: Message = {
            id,
            sourceId: id,
            connectionId: 'replay',
            workspaceId: `replay:${input.workspace}`,
            actorId: input.actorId ?? input.actor,
            actorName: input.actorName ?? input.actor,
            text: input.kind === 'deleted' ? '' : input.text,
            kind: input.kind,
            revision: input.revision,
            occurredAt: Date.now(),
            receivedAt: Date.now(),
            bot: input.bot,
            direct: input.direct,
            mentions,
            attachments: [],
            replyTo: input.replyTo,
            quote: input.quote,
          };
          await engine.ingest(message, { schedule: input.schedule });
          return send(res, 202, { message, localOnly: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/messages/delete') {
          const input = z
              .object({ scope: z.string(), id: z.string() })
              .parse(data),
            row = await db.get<Message>(`message:${input.scope}:${input.id}`);
          if (!row) throw new Error('message_missing');
          await engine.ingest({
            ...row.value,
            text: '',
            kind: 'deleted',
            revision: row.value.revision + 1,
            receivedAt: Date.now(),
          });
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/model/probe') {
          const input = z
            .object({ role: z.enum(['chat', 'participation', 'safety']) })
            .parse(data);
          const ctx = {
            workspaceId: 'system',
            runId: uid(),
            pluginId: 'admin-probe',
            signal: AbortSignal.timeout(15000),
          };
          const start = Date.now();
          if (input.role === 'chat')
            await ai.generate(
              [{ role: 'user', content: 'Reply with OK.' }],
              [],
              ctx,
            );
          else
            await ai.decide(
              input.role,
              { text: '正常问候' },
              [
                {
                  name: 'greeting',
                  type: 'predicate',
                  instructions: 'Is this a greeting?',
                },
              ],
              ctx,
            );
          return send(res, 200, {
            ok: true,
            latencyMs: Date.now() - start,
            billable: true,
          });
        }
        if (req.method === 'POST' && url.pathname === '/api/tasks') {
          return send(
            res,
            200,
            await scheduler.save(
              data.spec,
              z.number().nullable().parse(data.revision),
            ),
          );
        }
        if (req.method === 'POST' && url.pathname === '/api/tasks/preview')
          return send(res, 200, preview(scheduleSchema.parse(data)));
        if (req.method === 'POST' && url.pathname === '/api/tasks/run') {
          return send(
            res,
            200,
            await scheduler.execute(
              z.string().parse(data.id),
              data.dryRun !== false,
            ),
          );
        }
        if (req.method === 'DELETE' && url.pathname.startsWith('/api/tasks/')) {
          const row = await db.get(
            `schedule:${decodeURIComponent(url.pathname.slice(11))}`,
          );
          if (row) await db.delete(row.key, row.revision);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'GET' && url.pathname === '/api/assets') {
          const rows = await db.list<{ data: string }>(
            'asset',
            'approved',
            100,
          );
          return send(res, 200, {
            items: rows.map((r) => ({
              ...r,
              value: { ...r.value, data: undefined },
            })),
          });
        }
        if (req.method === 'POST' && url.pathname === '/api/assets') {
          const input = z
            .object({
              name: z.string().max(100),
              tags: z.string().max(500),
              alt: z.string().max(500),
              mime: z.enum(['image/png', 'image/jpeg']),
              data: z.string().max(1400000),
              source: z.string().max(1000),
            })
            .parse(data);
          const bytes = Buffer.from(input.data, 'base64');
          if (bytes.length > 1024 * 1024 || bytes.length < 8)
            throw new Error('invalid_image');
          if (
            input.mime === 'image/png'
              ? !bytes
                  .subarray(0, 8)
                  .equals(Buffer.from('89504e470d0a1a0a', 'hex'))
              : bytes[0] !== 255 || bytes[1] !== 216
          )
            throw new Error('invalid_image');
          const id = uid();
          await db.commit([
            {
              key: `asset:${id}`,
              kind: 'asset',
              scope: 'approved',
              value: input,
              expected: null,
            },
          ]);
          return send(res, 201, { id });
        }
        if (url.pathname.startsWith('/api/assets/') && req.method === 'GET') {
          const row = await db.get<{ data: string; mime: string }>(
            `asset:${url.pathname.slice(12)}`,
          );
          if (!row) return send(res, 404, { error: 'asset_missing' });
          res.writeHead(200, {
            'content-type': row.value.mime,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          });
          return res.end(Buffer.from(row.value.data, 'base64'));
        }
        if (
          url.pathname.startsWith('/api/assets/') &&
          req.method === 'DELETE'
        ) {
          const row = await db.get(`asset:${url.pathname.slice(12)}`);
          if (row) await db.delete(row.key, row.revision);
          return send(res, 200, { ok: true });
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/api/sandbox/preflight'
        ) {
          const base = process.env.MIMIC_SANDBOX_URL,
            key = process.env.MIMIC_SANDBOX_TOKEN;
          if (!base || !key) throw new Error('sandbox_broker_unconfigured');
          const response = await fetch(`${base}/preflight`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ driver: state.config.tools.sandboxDriver }),
            signal: AbortSignal.timeout(20000),
          });
          return send(res, response.status, await limitedJson(response));
        }
        if (req.method === 'GET' && url.pathname === '/api/system')
          return send(res, 200, {
            ...(await db.stats()),
            node: process.version,
            platform: process.platform,
            memory: state.config.memory.enabled
              ? state.config.memory.provider
              : 'disabled',
            sandboxConfigured: !!process.env.MIMIC_SANDBOX_URL,
            retentionDays: state.config.retentionDays,
          });
        if (req.method === 'POST' && url.pathname === '/api/backup') {
          const name = `backup-${Date.now()}.sqlite`;
          if (!('backup' in db) || typeof db.backup !== 'function')
            throw new Error('backup_unsupported');
          await db.backup(join(dataDir, name));
          await state.audit('backup.created', { name });
          return send(res, 200, { name, masterKeySeparate: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/profile/refresh') {
          const workspaceId = z.string().parse(data.workspaceId);
          const latest = (await db.list<Message>('message', workspaceId, 1))[0]
            ?.value;
          if (!latest) throw new Error('workspace_empty');
          const ctx = {
            workspaceId,
            runId: uid(),
            pluginId: 'behavior-scheduled',
            signal: AbortSignal.timeout(30000),
          };
          const context = await screenedContext(
            state,
            engine.safety,
            latest,
            ctx,
          );
          if (!context.allow) throw new Error('profile_input_denied');
          await refreshProfile(state, ai, context.messages, ctx, true);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/retention/run') {
          await engine.cancelAll();
          return send(res, 200, await pruneHistory(state));
        }
        if (req.method === 'GET' && url.pathname === '/api/soul/history') {
          const rows = await db.list<{
            revision: number;
            botName: string;
            soul: string;
            at: number;
          }>('soul-version', 'system', Math.min(limit, 30));
          return send(res, 200, { items: rows });
        }
        if (req.method === 'POST' && url.pathname === '/api/soul/rollback') {
          const input = z
            .object({
              targetRevision: z.number().int().positive(),
              revision: z.number().int().positive(),
            })
            .strict()
            .parse(data);
          const target = await db.get<{
            revision: number;
            botName: string;
            soul: string;
          }>(`soul-version:${String(input.targetRevision).padStart(8, '0')}`);
          if (!target) throw new Error('soul_version_missing');
          await state.save(
            {
              ...state.config,
              botName: target.value.botName,
              soul: target.value.soul,
            },
            input.revision,
          );
          await state.audit('soul.rollback', {
            targetRevision: input.targetRevision,
            revision: state.revision,
          });
          await engine.cancelAll();
          return send(res, 200, {
            config: state.config,
            revision: state.revision,
          });
        }
        if (url.pathname === '/api/feedback') {
          if (req.method === 'GET') {
            const [feedbackRows, runRows] = await Promise.all([
              db.list<{
                runId: string;
                label: string;
                note?: string;
                runStatus?: string;
                runReason?: string;
                at: number;
              }>('feedback', scope, limit),
              db.list<Run>('run', scope, 200),
            ]);
            const byLabel: Record<string, number> = {};
            for (const r of feedbackRows)
              byLabel[r.value.label] = (byLabel[r.value.label] ?? 0) + 1;
            let nativeDecisions = 0,
              unknownDecisions = 0;
            for (const r of runRows) {
              const vals = Object.values(r.value.answers ?? {});
              if (!vals.length) continue;
              if (vals.some((a) => a.uncertainty === 'unknown'))
                unknownDecisions++;
              else nativeDecisions++;
            }
            return send(res, 200, {
              items: feedbackRows,
              summary: {
                total: feedbackRows.length,
                byLabel,
                nativeDecisions,
                unknownDecisions,
              },
            });
          }
          if (req.method === 'POST') {
            const input = z
              .object({
                runId: z.string().min(1).max(200),
                workspaceId: z.string().min(1).max(200),
                label: z.enum([
                  'good',
                  'too_talkative',
                  'wrong_target',
                  'missed_context',
                  'wrong_tone',
                  'false_positive_block',
                ]),
                note: z.string().max(500).optional(),
              })
              .strict()
              .parse(data);
            const runRow = await db.get<Run>(`run:${input.runId}`);
            if (!runRow || runRow.scope !== input.workspaceId)
              throw new Error('run_missing');
            const id = uid();
            const value = {
              runId: input.runId,
              label: input.label,
              note: input.note,
              runStatus: runRow.value.status,
              runReason: runRow.value.reason,
              at: Date.now(),
            };
            await db.commit([
              {
                key: `feedback:${id}`,
                kind: 'feedback',
                scope: input.workspaceId,
                value,
                expected: null,
              },
            ]);
            await state.audit('feedback.recorded', value, input.workspaceId);
            return send(res, 201, { id, value });
          }
        }
        if (req.method === 'GET' && url.pathname === '/api/usage/export') {
          const rows = await db.list<Usage>('usage', scope, 1000);
          const sanitized = rows.map((r) => ({
            id: r.value.id,
            at: r.value.at,
            workspaceId: r.value.workspaceId,
            pluginId: r.value.pluginId,
            role: r.value.role,
            connectionId: r.value.connectionId,
            model: r.value.model,
            operation: r.value.operation,
            status: r.value.status,
            inputTokens: r.value.inputTokens ?? null,
            outputTokens: r.value.outputTokens ?? null,
            cacheTokens: r.value.cacheTokens ?? null,
            units: r.value.units ?? null,
            durationMs: r.value.durationMs,
            requestChars: r.value.requestChars ?? null,
            error: r.value.error ?? null,
          }));
          if (url.searchParams.get('format') === 'csv') {
            const cols = [
              'id',
              'at',
              'workspaceId',
              'pluginId',
              'role',
              'connectionId',
              'model',
              'operation',
              'status',
              'inputTokens',
              'outputTokens',
              'cacheTokens',
              'units',
              'durationMs',
              'requestChars',
              'error',
            ] as const;
            const csvCell = (v: unknown) => {
              const s = v === null || v === undefined ? '' : String(v);
              return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
            };
            const csv = [
              cols.join(','),
              ...sanitized.map((row) =>
                cols.map((c) => csvCell(row[c])).join(','),
              ),
            ].join('\n');
            res.writeHead(200, {
              'content-type': 'text/csv; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            return res.end(csv);
          }
          const coverage = {
            total: sanitized.length,
            reported: sanitized.filter((u) => u.status === 'reported').length,
            unknown: sanitized.filter((u) => u.status === 'unknown').length,
            failed: sanitized.filter((u) => u.status === 'failed').length,
            inputTokens: sanitized.reduce(
              (n, u) => n + (u.inputTokens ?? 0),
              0,
            ),
            outputTokens: sanitized.reduce(
              (n, u) => n + (u.outputTokens ?? 0),
              0,
            ),
          };
          return send(res, 200, { coverage, items: sanitized });
        }
        if (req.method === 'POST' && url.pathname === '/api/soul/reload') {
          const soul = await readFile(join(dataDir, 'soul.md'), 'utf8');
          await state.save({ ...state.config, soul }, state.revision);
          await engine.cancelAll();
          return send(res, 200, { ok: true, revision: state.revision });
        }
        return send(res, 404, { error: 'not_found' });
      } catch (e) {
        return send(res, errorCode(e) === 'revision_conflict' ? 409 : 422, {
          error: e instanceof z.ZodError ? 'validation_failed' : errorCode(e),
        });
      }
    });
    const ingress = createServer(async (req, res) => {
      if (req.url === '/health/live')
        return send(res, 200, { status: 'alive' });
      if (req.method === 'POST' && req.url === '/onebot/webhook') {
        try {
          if (
            !state.config.onebot.enabled ||
            state.config.disabledPlugins.includes('protocol-onebot')
          )
            return send(res, 503, { error: 'onebot_disabled' });
          const raw = await body(req);
          const secret = state.config.onebot.webhookSecretRef
            ? await state.secret(state.config.onebot.webhookSecretRef)
            : '';
          if (
            secret &&
            !verifyOneBot(secret, raw, String(req.headers['x-signature'] ?? ''))
          )
            return send(res, 401, { error: 'invalid_signature' });
          if (
            state.config.onebot.selfId &&
            req.headers['x-self-id'] &&
            String(req.headers['x-self-id']) !== state.config.onebot.selfId
          )
            return send(res, 401, { error: 'invalid_self_id' });
          const input = z
            .record(z.string(), z.any())
            .parse(strictJsonBytes(raw));
          const normalized = normalizeOneBotEvent(
            input,
            state.config.onebot.selfId,
          );
          if (normalized?.type === 'message')
            await engine.ingest(normalized.message);
          else if (normalized?.type === 'workspace')
            await engine.handleWorkspaceEvent(normalized.event);
          return send(res, 200, { ok: true });
        } catch (e) {
          return send(res, 422, { error: errorCode(e) });
        }
      }
      if (req.method !== 'POST' || req.url !== '/qq/webhook')
        return send(res, 404, { error: 'not_found' });
      try {
        if (
          !state.config.qq.enabled ||
          state.config.disabledPlugins.includes('protocol-qq')
        )
          return send(res, 503, { error: 'qq_disabled' });
        const raw = await body(req);
        const secret = await state.secret(state.config.qq.secretRef);
        if (req.headers['x-bot-appid'] !== state.config.qq.appId)
          return send(res, 401, { error: 'invalid_app' });
        const input = z.record(z.string(), z.any()).parse(strictJsonBytes(raw));
        if (input.op === 13) {
          const d = z
            .object({
              plain_token: z.string().min(1).max(256),
              event_ts: z.string().regex(/^\d{10}$/),
            })
            .parse(input.d);
          return send(res, 200, qqChallenge(secret, d.plain_token, d.event_ts));
        }
        if (
          !verifyQQ(
            secret,
            String(req.headers['x-signature-timestamp'] ?? ''),
            raw,
            String(req.headers['x-signature-ed25519'] ?? ''),
          )
        )
          return send(res, 401, { error: 'invalid_signature' });
        const normalized = normalizeQQEvent(input, state.config.qq.appId);
        if (normalized?.type === 'message')
          await engine.ingest(normalized.message);
        else if (normalized?.type === 'workspace')
          await engine.handleWorkspaceEvent(normalized.event);
        return send(res, 200, { op: 12 });
      } catch (e) {
        return send(res, 422, { error: errorCode(e) });
      }
    });
    return {
      state,
      db,
      ai,
      memory,
      broker,
      engine,
      scheduler,
      api,
      ingress,
      async close() {
        clearInterval(maintenance);
        for (const stop of [...sseClients]) stop();
        lifecycle.abort();
        for (const adapter of protocols.values()) await adapter.stop?.();
        await scheduler.stop();
        await engine.cancelAll();
        await isolatedHost.close();
        await memory.close();
        await memoryBroker.close();
        await Promise.all([
          new Promise<void>((r) => api.close(() => r())),
          new Promise<void>((r) => ingress.close(() => r())),
          new Promise<void>((r) => broker.close(() => r())),
        ]);
        await db.close();
      },
    };
  } catch (error) {
    await rollback?.().catch(() => {});
    await db.close().catch(() => {});
    throw error;
  }
}
