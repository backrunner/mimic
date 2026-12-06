import type {
  Hook,
  ModelProvider,
  PluginManifest,
  ProtocolAdapter,
  SafetyProvider,
  Schedule,
  Scope,
  ToolPlugin,
  StorageProvider,
  MemoryProvider,
  MemoryTransport,
  MediaParser,
  ToolExecutionScope,
  Config,
} from '../../contracts/src/index.js';
import type { AIRuntime } from '../../ai-runtime/src/index.js';
import type { ConversationEngine } from '../../core/src/engine.js';
import type { State } from '../../core/src/state.js';
import type { Scheduler } from '../../scheduler/src/index.js';
import {
  scopedServices,
  validatePluginGraph,
  type PluginServices,
} from './index.js';
import { toolName } from '../../contracts/src/ai-boundary.js';

export type ExecutionContext = PluginServices & {
  readonly scope: Readonly<Scope>;
};
export type ToolExecutionContext = ExecutionContext &
  Pick<ToolExecutionScope, 'request' | 'results'>;
export type SafetyExecutionContext = ExecutionContext & {
  readonly policy: Readonly<Config['safety'] & { revision: number }>;
  audit(
    event: 'verdict' | 'unavailable' | 'reused',
    detail: Record<string, unknown>,
  ): Promise<void>;
};
export interface PluginRegistrar {
  memory(provider: MemoryTransport): void;
  model(provider: ModelProvider): void;
  tool(
    tool: Omit<ToolPlugin, 'execute' | 'authorize'> & {
      authorize?(
        input: unknown,
        context: ToolExecutionContext,
      ): void | Promise<void>;
      execute(input: unknown, context: ToolExecutionContext): Promise<unknown>;
    },
  ): void;
  hook(
    hook: Omit<Hook, 'execute'> & {
      execute(
        subject: unknown,
        context: ExecutionContext,
      ): ReturnType<Hook['execute']>;
    },
  ): void;
  safety(
    safety: Omit<SafetyProvider, 'check'> & {
      check(
        stage: string,
        subject: unknown,
        context: SafetyExecutionContext,
      ): ReturnType<SafetyProvider['check']>;
    },
  ): void;
  protocol(adapter: ProtocolAdapter): void;
  media(parser: MediaParser): void;
  behavior(
    id: string,
    handler: (
      spec: Schedule,
      context: ExecutionContext,
    ) => Promise<string | null>,
  ): void;
}
export interface MimicPlugin {
  manifest: PluginManifest;
  setup(registrar: PluginRegistrar): void | Promise<void>;
}
export async function installPlugins(
  plugins: MimicPlugin[],
  host: {
    state: State;
    db: StorageProvider;
    ai: AIRuntime;
    memory: MemoryProvider;
    engine: ConversationEngine;
    scheduler: Scheduler;
  },
  builtin: PluginManifest[],
) {
  validatePluginGraph([...builtin, ...plugins.map((p) => p.manifest)]);
  const pending = [...plugins],
    installed = new Set(builtin.map((p) => p.id));
  while (pending.length) {
    const index = pending.findIndex((p) =>
      p.manifest.dependencies.every((id) => installed.has(id)),
    );
    if (index < 0) throw new Error('plugin_dependency_cycle');
    const plugin = pending.splice(index, 1)[0]!,
      m = plugin.manifest;
    if (!/^[a-z][a-z0-9-]{0,80}$/.test(m.id) || m.trust === 'isolated')
      throw new Error('unsupported_plugin_trust');
    const enabled = () => !host.state.config.disabledPlugins.includes(m.id);
    const context = (scope: Scope): ExecutionContext => ({
      ...scopedServices(m, scope, host.db, host.ai, host.memory),
      scope: Object.freeze({ ...scope, pluginId: m.id }),
    });
    const kind = (expected: PluginManifest['kind']) => {
      if (m.kind !== expected) throw new Error('plugin_kind_mismatch');
    };
    await plugin.setup({
      memory(provider) {
        kind('memory');
        const service = host.memory as MemoryProvider & {
          register?: (provider: MemoryTransport) => void;
        };
        if (m.id !== 'memory-' + provider.id || !service.register)
          throw new Error('memory_registry_unavailable');
        service.register(provider);
      },
      model(provider) {
        kind('model');
        if (m.id !== `model-${provider.id}`)
          throw new Error('model_plugin_id_mismatch');
        host.ai.register(provider);
      },
      tool(tool) {
        kind('tool');
        toolName.parse(tool.name);
        if (tool.name !== tool.definition.function.name)
          throw new Error('tool_definition_mismatch');
        if (host.engine.tools.some((t) => t.name === tool.name))
          throw new Error('duplicate_tool');
        const toolContext = (
          scope: ToolExecutionScope,
        ): ToolExecutionContext => ({
          ...context(scope),
          request: Object.freeze(structuredClone(scope.request)),
          results: structuredClone(scope.results),
        });
        host.engine.tools.push({
          ...tool,
          pluginId: m.id,
          authorize: tool.authorize
            ? async (input, scope) => {
                if (!enabled()) throw new Error('plugin_disabled');
                await tool.authorize!(input, toolContext(scope));
              }
            : undefined,
          execute: async (input, scope) => {
            if (!enabled()) throw new Error('plugin_disabled');
            return tool.execute(input, toolContext(scope));
          },
        });
      },
      hook(hook) {
        if (!m.permissions.includes(`hook.${hook.stage}`))
          throw new Error('plugin_permission_denied');
        host.engine.hooks.register({
          ...hook,
          id: `${m.id}:${hook.id}`,
          execute: async (subject, scope) =>
            enabled() ? hook.execute(subject, context(scope)) : { allow: true },
        });
      },
      safety(safety) {
        kind('safety');
        host.engine.safety = {
          id: m.id,
          policyVersion: safety.policyVersion ?? m.version,
          check: async (stage, subject, scope) => {
            if (!enabled())
              return { allow: false, reason: 'safety_plugin_disabled' };
            const revision = host.state.revision;
            const signal = AbortSignal.any([
              scope.signal,
              host.state.configSignal,
            ]);
            signal.throwIfAborted();
            let onAbort: (() => void) | undefined;
            try {
              const result = await Promise.race([
                safety.check(stage, structuredClone(subject), {
                  ...context({ ...scope, signal }),
                  policy: Object.freeze({
                    ...host.state.config.safety,
                    revision,
                  }),
                  audit: (event, detail) =>
                    host.state.audit(
                      `safety.${event}`,
                      { ...detail, providerId: m.id },
                      scope.workspaceId,
                    ),
                }),
                new Promise<never>((_, reject) => {
                  onAbort = () => reject(new Error('safety_cancelled'));
                  signal.addEventListener('abort', onAbort, { once: true });
                  if (signal.aborted) onAbort();
                }),
              ]);
              signal.throwIfAborted();
              if (!enabled() || host.state.revision !== revision)
                return { allow: false, reason: 'safety_snapshot_changed' };
              return result;
            } finally {
              if (onAbort) signal.removeEventListener('abort', onAbort);
            }
          },
        };
      },
      protocol(adapter) {
        kind('protocol');
        if (!m.permissions.includes('protocol.send'))
          throw new Error('plugin_permission_denied');
        if (host.engine.protocols.has(adapter.id))
          throw new Error('duplicate_protocol');
        host.engine.protocols.set(adapter.id, {
          id: adapter.id,
          coverage: adapter.coverage
            ? (workspace) =>
                enabled() ? adapter.coverage!(workspace) : 'unknown'
            : undefined,
          start: adapter.start
            ? async (ingest, signal) => {
                if (enabled())
                  await adapter.start!(
                    async (event) =>
                      enabled() && !signal.aborted
                        ? ingest(event)
                        : { duplicate: true },
                    signal,
                  );
              }
            : undefined,
          stop: adapter.stop ? () => adapter.stop!() : undefined,
          send: async (action, signal) =>
            enabled()
              ? adapter.send(action, signal)
              : { status: 'failed', code: 'plugin_disabled' },
          react: adapter.react
            ? async (action, signal) =>
                enabled()
                  ? adapter.react!(action, signal)
                  : { status: 'failed', code: 'plugin_disabled' }
            : undefined,
        });
      },
      behavior(id, handler) {
        kind('behavior');
        host.scheduler.register(`${m.id}:${id}`, async (spec, scope) =>
          enabled() ? handler(spec, context(scope)) : null,
        );
      },
      media(parser) {
        if (host.engine.mediaParsers.some((p) => p.id === parser.id))
          throw new Error('duplicate_media_parser');
        host.engine.mediaParsers.push({
          ...parser,
          pluginId: m.id,
          supports: (attachment) => enabled() && parser.supports(attachment),
          parse: async (attachment, scope) =>
            enabled() ? parser.parse(attachment, scope) : null,
        });
      },
    });
    installed.add(m.id);
  }
}
