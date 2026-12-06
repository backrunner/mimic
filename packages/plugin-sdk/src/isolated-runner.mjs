import { pathToFileURL } from 'node:url';

const send = (msg) => {
  if (typeof process.send === 'function') process.send(msg);
};
const safeCode = (error) => {
  const code = error instanceof Error ? error.message : 'plugin_failed';
  return /^[a-z0-9_:.-]{1,100}$/i.test(code) ? code : 'plugin_failed';
};

let manifest = null;
const tools = new Map();
const hooks = new Map();
const behaviors = new Map();
const aborts = new Map();
const pendingService = new Map();
let nextServiceId = 0;

function callService(invokeId, service, method, args) {
  return new Promise((resolve, reject) => {
    const callId = ++nextServiceId;
    pendingService.set(callId, { resolve, reject });
    send({
      version: 1,
      type: 'service',
      callId,
      invokeId,
      service,
      method,
      args,
    });
  });
}

function makeContext(invokeId, scope, signal) {
  return {
    scope: Object.freeze({ ...scope, signal }),
    settings: {
      get: (key) => callService(invokeId, 'settings', 'get', [key]),
    },
    data: {
      get: (key) => callService(invokeId, 'data', 'get', [key]),
      put: (key, value, expected) =>
        callService(invokeId, 'data', 'put', [key, value, expected]),
    },
    ai: {
      decide: (role, state, questions) =>
        callService(invokeId, 'ai', 'decide', [role, state, questions]),
      generate: (messages, toolDefs) =>
        callService(invokeId, 'ai', 'generate', [messages, toolDefs]),
      web: (operation, input) =>
        callService(invokeId, 'ai', 'web', [operation, input]),
    },
    memory: {
      recall: (query, options) =>
        callService(invokeId, 'memory', 'recall', [query, options]),
      propose: (candidate) =>
        callService(invokeId, 'memory', 'propose', [candidate]),
    },
  };
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object' || msg.version !== 1) return;
  if (msg.type === 'service_result') {
    const entry = pendingService.get(msg.callId);
    if (!entry) return;
    pendingService.delete(msg.callId);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(msg.error ?? 'service_failed'));
    return;
  }
  if (msg.type === 'cancel') {
    aborts.get(msg.id)?.abort();
    return;
  }
  if (msg.type === 'load') {
    try {
      const mod = await import(pathToFileURL(msg.modulePath).href);
      const plugin = mod.default;
      if (!plugin || !plugin.manifest || typeof plugin.setup !== 'function')
        throw new Error('invalid_plugin_module');
      if (plugin.manifest.trust !== 'isolated')
        throw new Error('isolated_trust_required');
      manifest = plugin.manifest;
      const caps = { tools: [], hooks: [], behaviors: [] };
      await plugin.setup({
        tool(tool) {
          tools.set(tool.name, tool);
          caps.tools.push({
            name: tool.name,
            definition: tool.definition,
            effect: tool.effect,
            hasAuthorize: typeof tool.authorize === 'function',
            hasProjectResult: typeof tool.projectResult === 'function',
            hasAssetIds: typeof tool.assetIds === 'function',
          });
        },
        hook(hook) {
          hooks.set(hook.id, hook);
          caps.hooks.push({
            id: hook.id,
            stage: hook.stage,
            priority: hook.priority,
            timeoutMs: hook.timeoutMs,
            required: hook.required,
          });
        },
        behavior(id, handler) {
          behaviors.set(id, handler);
          caps.behaviors.push({ id });
        },
        memory() {
          throw new Error('isolated_capability_unsupported');
        },
        model() {
          throw new Error('isolated_capability_unsupported');
        },
        safety() {
          throw new Error('isolated_capability_unsupported');
        },
        protocol() {
          throw new Error('isolated_capability_unsupported');
        },
      });
      send({ version: 1, type: 'loaded', manifest, capabilities: caps });
    } catch (error) {
      send({ version: 1, type: 'load_error', error: safeCode(error) });
    }
    return;
  }
  if (msg.type === 'invoke') {
    const { id, kind, target, payload, scope } = msg;
    const controller = new AbortController();
    aborts.set(id, controller);
    try {
      const context = makeContext(id, scope, controller.signal);
      let value;
      if (kind === 'tool.authorize') {
        const tool = tools.get(target);
        if (!tool) throw new Error('tool_missing');
        const input = tool.schema?.parse
          ? tool.schema.parse(payload.input)
          : payload.input;
        await tool.authorize?.(input, {
          ...context,
          request: Object.freeze(payload.request),
          results: payload.results,
        });
        value = true;
      } else if (kind === 'tool.execute') {
        const tool = tools.get(target);
        if (!tool) throw new Error('tool_missing');
        const input = tool.schema?.parse
          ? tool.schema.parse(payload.input)
          : payload.input;
        const raw = await tool.execute(input, {
          ...context,
          request: Object.freeze(payload.request),
          results: payload.results,
        });
        const projected = tool.projectResult
          ? tool.projectResult(raw, payload.resultBudget ?? 4000)
          : raw;
        const assetIds = tool.assetIds ? tool.assetIds(projected) : [];
        value = { raw, projected, assetIds };
      } else if (kind === 'hook') {
        const hook = hooks.get(target);
        if (!hook) throw new Error('hook_missing');
        value = await hook.execute(payload.subject, context);
      } else if (kind === 'behavior') {
        const handler = behaviors.get(target);
        if (!handler) throw new Error('behavior_missing');
        value = await handler(payload.spec, context);
      } else {
        throw new Error('unsupported_rpc_kind');
      }
      send({ version: 1, type: 'result', id, ok: true, value });
    } catch (error) {
      send({
        version: 1,
        type: 'result',
        id,
        ok: false,
        error: safeCode(error),
      });
    } finally {
      aborts.delete(id);
    }
  }
});
