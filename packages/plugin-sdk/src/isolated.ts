import { spawn, type ChildProcess } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type {
  Hook,
  MemoryProvider,
  PluginManifest,
  Scope,
  StorageProvider,
  ToolDefinition,
  ToolExecutionScope,
} from '../../contracts/src/index.js';
import type { AIRuntime } from '../../ai-runtime/src/index.js';
import type { ConversationEngine } from '../../core/src/engine.js';
import type { State } from '../../core/src/state.js';
import type { Scheduler } from '../../scheduler/src/index.js';
import { toolName } from '../../contracts/src/ai-boundary.js';
import { scopedServices, validatePluginGraph } from './index.js';

const MAX_IPC_CHARS = 262144;
const manifestSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,80}$/),
    name: z.string().min(1).max(100),
    kind: z.enum(['tool', 'behavior']),
    version: z.string().min(1).max(40),
    dependencies: z.array(z.string()).max(20).default([]),
    permissions: z.array(z.string()).max(30).default([]),
    admin: z.string().max(80).default(''),
    trust: z.literal('isolated'),
  })
  .strict();

const capabilitiesSchema = z
  .object({
    tools: z
      .array(
        z
          .object({
            name: toolName,
            definition: z.object({
              type: z.literal('function'),
              function: z.object({
                name: toolName,
                description: z.string().max(4000),
                parameters: z.record(z.string(), z.unknown()),
              }),
            }),
            effect: z.enum(['read', 'network', 'compute', 'propose_send']),
            hasAuthorize: z.boolean(),
            hasProjectResult: z.boolean(),
            hasAssetIds: z.boolean(),
          })
          .strict(),
      )
      .max(20),
    hooks: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            stage: z.enum([
              'input.pre',
              'context.pre',
              'decision.post',
              'tool.pre',
              'tool.post',
              'output.post',
              'send.pre',
              'run.post',
            ]),
            priority: z.number().int().min(-1000).max(1000),
            timeoutMs: z.number().int().min(10).max(10000),
            required: z.boolean(),
          })
          .strict(),
      )
      .max(20),
    behaviors: z
      .array(z.object({ id: z.string().min(1).max(80) }).strict())
      .max(20),
  })
  .strict();

export interface IsolatedHostDeps {
  state: State;
  db: StorageProvider;
  ai: AIRuntime;
  memory: MemoryProvider;
  engine: ConversationEngine;
  scheduler: Scheduler;
}

interface WorkerEntry {
  manifest: PluginManifest;
  child: ChildProcess;
  close(): Promise<void>;
}

function errorCode(error: unknown) {
  const code =
    error instanceof Error ? error.message : 'isolated_plugin_failed';
  return /^[a-z0-9_:.-]{1,100}$/i.test(code) ? code : 'isolated_plugin_failed';
}

/**
 * Runs third-party `trust: 'isolated'` plugins in dedicated Node `--permission`
 * child processes with stripped environment and host-scoped versioned RPC.
 */
export class IsolatedPluginHost {
  #workers: WorkerEntry[] = [];
  readonly manifests: PluginManifest[] = [];

  async load(
    modulePath: string,
    host: IsolatedHostDeps,
    existingManifests: PluginManifest[],
  ): Promise<PluginManifest> {
    const resolvedModule = await realpath(resolve(modulePath));
    const pluginDir = dirname(resolvedModule);
    const runnerPath = await realpath(
      fileURLToPath(new URL('./isolated-runner.mjs', import.meta.url)),
    );
    const runnerDir = dirname(runnerPath);
    const child = spawn(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${runnerDir}`,
        `--allow-fs-read=${pluginDir}`,
        runnerPath,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: process.env.NODE_ENV ?? 'production',
        },
      },
    );

    let nextInvokeId = 0;
    let exitedError: Error | undefined;
    const pendingInvokes = new Map<
      number,
      {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
        scope: Scope;
      }
    >();

    const failAll = (error: Error) => {
      exitedError ??= error;
      for (const entry of pendingInvokes.values()) entry.reject(error);
      pendingInvokes.clear();
    };
    child.on('exit', (code, signal) =>
      failAll(
        new Error(`isolated_plugin_exited_${code ?? signal ?? 'unknown'}`),
      ),
    );
    child.on('error', (error) => failAll(new Error(errorCode(error))));

    const loaded = await new Promise<{
      manifest: PluginManifest;
      capabilities: z.infer<typeof capabilitiesSchema>;
    }>((resolveLoad, rejectLoad) => {
      const timer = setTimeout(() => {
        rejectLoad(new Error('isolated_plugin_startup_timeout'));
      }, 10000);
      const onMessage = (msg: any) => {
        if (!msg || typeof msg !== 'object' || msg.version !== 1) return;
        if (msg.type === 'loaded') {
          clearTimeout(timer);
          child.off('message', onMessage);
          try {
            const parsedManifest = manifestSchema.parse(msg.manifest);
            const parsedCaps = capabilitiesSchema.parse(msg.capabilities);
            resolveLoad({ manifest: parsedManifest, capabilities: parsedCaps });
          } catch (error) {
            rejectLoad(
              error instanceof Error ? error : new Error('invalid_manifest'),
            );
          }
        } else if (msg.type === 'load_error') {
          clearTimeout(timer);
          child.off('message', onMessage);
          rejectLoad(new Error(String(msg.error ?? 'isolated_load_failed')));
        }
      };
      child.on('message', onMessage);
      child.once('exit', () => {
        clearTimeout(timer);
        rejectLoad(new Error('isolated_plugin_exited_during_load'));
      });
      child.send({ version: 1, type: 'load', modulePath: resolvedModule });
    }).catch((error) => {
      child.kill('SIGKILL');
      throw error;
    });

    const m = loaded.manifest;
    try {
      validatePluginGraph([...existingManifests, ...this.manifests, m]);
    } catch (error) {
      child.kill('SIGKILL');
      throw error;
    }

    child.on('message', async (msg: any) => {
      if (!msg || typeof msg !== 'object' || msg.version !== 1) return;
      if (msg.type === 'result') {
        const entry = pendingInvokes.get(msg.id);
        if (!entry) return;
        pendingInvokes.delete(msg.id);
        try {
          if (JSON.stringify(msg.value ?? null).length > MAX_IPC_CHARS) {
            entry.reject(new Error('isolated_ipc_too_large'));
            return;
          }
          if (msg.ok) entry.resolve(msg.value);
          else
            entry.reject(
              new Error(String(msg.error ?? 'isolated_plugin_failed')),
            );
        } catch {
          entry.reject(new Error('isolated_ipc_invalid'));
        }
        return;
      }
      if (msg.type === 'service') {
        const { callId, invokeId, service, method, args } = msg;
        const active = pendingInvokes.get(invokeId);
        if (!active) {
          child.send({
            version: 1,
            type: 'service_result',
            callId,
            ok: false,
            error: 'inactive_invocation_scope',
          });
          return;
        }
        try {
          const services = scopedServices(
            m,
            active.scope,
            host.db,
            host.ai,
            host.memory,
          );
          const group = (
            services as unknown as Record<
              string,
              Record<string, (...a: unknown[]) => Promise<unknown>>
            >
          )[String(service)];
          const fn =
            group && Object.hasOwn(group, String(method))
              ? group[String(method)]
              : undefined;
          if (typeof fn !== 'function' || !Array.isArray(args))
            throw new Error('unsupported_service_call');
          const value = await fn(...args);
          child.send({
            version: 1,
            type: 'service_result',
            callId,
            ok: true,
            value,
          });
        } catch (error) {
          child.send({
            version: 1,
            type: 'service_result',
            callId,
            ok: false,
            error: errorCode(error),
          });
        }
      }
    });

    const enabled = () => !host.state.config.disabledPlugins.includes(m.id);
    const invoke = (
      kind: string,
      target: string,
      payload: unknown,
      scope: Scope,
      timeoutMs = 15000,
    ) => {
      if (exitedError) return Promise.reject(exitedError);
      const signal = AbortSignal.any([
        scope.signal,
        host.state.configSignal,
        AbortSignal.timeout(timeoutMs),
      ]);
      signal.throwIfAborted();
      const id = ++nextInvokeId;
      return new Promise<unknown>((resolveInvoke, rejectInvoke) => {
        const onAbort = () => {
          pendingInvokes.delete(id);
          if (!child.killed && child.connected)
            child.send({ version: 1, type: 'cancel', id });
          rejectInvoke(new Error('isolated_plugin_aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pendingInvokes.set(id, {
          scope: { ...scope, pluginId: m.id, signal },
          resolve: (value) => {
            signal.removeEventListener('abort', onAbort);
            resolveInvoke(value);
          },
          reject: (error) => {
            signal.removeEventListener('abort', onAbort);
            rejectInvoke(error);
          },
        });
        child.send({
          version: 1,
          type: 'invoke',
          id,
          kind,
          target,
          payload,
          scope: {
            workspaceId: scope.workspaceId,
            runId: scope.runId,
            pluginId: m.id,
          },
        });
      });
    };

    for (const tool of loaded.capabilities.tools) {
      if (m.kind !== 'tool') throw new Error('plugin_kind_mismatch');
      if (tool.name !== tool.definition.function.name)
        throw new Error('tool_definition_mismatch');
      if (host.engine.tools.some((t) => t.name === tool.name))
        throw new Error('duplicate_tool');
      let lastAssetIds: string[] = [];
      host.engine.tools.push({
        pluginId: m.id,
        name: tool.name,
        definition: tool.definition as ToolDefinition,
        schema: z.record(z.string(), z.unknown()),
        effect: tool.effect,
        authorize: tool.hasAuthorize
          ? async (input, scope: ToolExecutionScope) => {
              if (!enabled()) throw new Error('plugin_disabled');
              await invoke(
                'tool.authorize',
                tool.name,
                { input, request: scope.request, results: scope.results },
                scope,
              );
            }
          : undefined,
        execute: async (input, scope: ToolExecutionScope) => {
          if (!enabled()) throw new Error('plugin_disabled');
          const res = (await invoke(
            'tool.execute',
            tool.name,
            {
              input,
              request: scope.request,
              results: scope.results,
              resultBudget: host.state.config.context.toolResultChars,
            },
            scope,
          )) as { raw: unknown; projected: unknown; assetIds?: string[] };
          lastAssetIds = Array.isArray(res.assetIds)
            ? res.assetIds.filter((x): x is string => typeof x === 'string')
            : [];
          return tool.hasProjectResult ? res.projected : res.raw;
        },
        ...(tool.hasAssetIds ? { assetIds: () => lastAssetIds } : {}),
      });
    }

    for (const hook of loaded.capabilities.hooks) {
      if (!m.permissions.includes(`hook.${hook.stage}`))
        throw new Error('plugin_permission_denied');
      host.engine.hooks.register({
        ...hook,
        id: `${m.id}:${hook.id}`,
        execute: async (subject, scope) => {
          if (!enabled()) return { allow: true };
          const result = (await invoke(
            'hook',
            hook.id,
            { subject },
            scope,
            hook.timeoutMs,
          )) as { allow: boolean; reason?: string };
          return z
            .object({
              allow: z.boolean(),
              reason: z.string().max(120).optional(),
            })
            .strict()
            .parse(result);
        },
      } satisfies Hook);
    }

    for (const behavior of loaded.capabilities.behaviors) {
      if (m.kind !== 'behavior') throw new Error('plugin_kind_mismatch');
      host.scheduler.register(`${m.id}:${behavior.id}`, async (spec, scope) => {
        if (!enabled()) return null;
        const value = await invoke(
          'behavior',
          behavior.id,
          { spec },
          scope,
          30000,
        );
        return value === null || typeof value === 'string' ? value : null;
      });
    }

    const entry: WorkerEntry = {
      manifest: m,
      child,
      async close() {
        if (child.exitCode !== null || child.killed) return;
        await new Promise<void>((done) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            done();
          }, 2000);
          child.once('exit', () => {
            clearTimeout(timer);
            done();
          });
          child.kill('SIGTERM');
        });
      },
    };
    this.#workers.push(entry);
    this.manifests.push(m);
    return m;
  }

  async close() {
    await Promise.allSettled(this.#workers.map((w) => w.close()));
    this.#workers = [];
  }
}
