import { z } from 'zod';
import type {
  Answers,
  ChatMessage,
  Generation,
  Question,
  Scope,
  ToolDefinition,
  Usage,
  ModelProvider,
} from '../../contracts/src/index.js';
import { State, uid, errorCode } from '../../core/src/state.js';
import { strictJson, strictJsonBytes } from '../../contracts/src/json.js';
import {
  assertQuestions,
  assertTranscript,
  checkedAnswers,
  checkedGeneration,
} from '../../contracts/src/ai-boundary.js';
const object = z.record(z.string(), z.unknown());
const number = z.number().finite().nonnegative();
export async function limitedJson(
  response: Response,
  maxBytes = 2 * 1024 * 1024,
) {
  if (!response.body) throw new Error('empty_response');
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('response_too_large');
      chunks.push(value);
    }
    return strictJsonBytes(Buffer.concat(chunks), maxBytes);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
class ConcurrencyLane {
  active = 0;
  #waiters: {
    resolve: () => void;
    reject: (e: Error) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }[] = [];
  get queued() {
    return this.#waiters.length;
  }
  async acquire(limit: number, maxQueue: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.active < limit) {
      this.active++;
      return () => this.#release(limit);
    }
    if (this.#waiters.length >= maxQueue)
      throw new Error('ai_lane_backpressure');
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const idx = this.#waiters.indexOf(waiter);
          if (idx >= 0) this.#waiters.splice(idx, 1);
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error('aborted'),
          );
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
    });
    return () => this.#release(limit);
  }
  #release(limit: number) {
    this.active = Math.max(0, this.active - 1);
    while (this.active < limit && this.#waiters.length) {
      const next = this.#waiters.shift()!;
      next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal.aborted) continue;
      this.active++;
      next.resolve();
      return;
    }
  }
}
function fallbackEligible(
  error: unknown,
  scopeSignal: AbortSignal,
  configSignal: AbortSignal,
) {
  if (scopeSignal.aborted || configSignal.aborted) return false;
  const code = errorCode(error);
  return (
    code === 'model_unavailable' ||
    code === 'credential_missing' ||
    code === 'provider_http_429' ||
    /^provider_http_5\d\d$/.test(code) ||
    code === 'empty_response' ||
    code === 'operation_failed' ||
    code.includes('timeout') ||
    code.includes('network')
  );
}
export class AIRuntime {
  #providers = new Map<string, ModelProvider>();
  #hotLane = new ConcurrencyLane();
  #bgLane = new ConcurrencyLane();
  register(provider: ModelProvider) {
    if (this.#providers.has(provider.id))
      throw new Error('duplicate_model_provider');
    this.#providers.set(provider.id, provider);
  }
  stats() {
    return {
      hot: { active: this.#hotLane.active, queued: this.#hotLane.queued },
      background: { active: this.#bgLane.active, queued: this.#bgLane.queued },
    };
  }
  #targets(role: string) {
    const route = this.state.config.routes[role];
    if (!route) throw new Error(`route_unconfigured:${role}`);
    return [route, ...(route.fallbacks ?? [])].map((target, targetIndex) => {
      const connection = this.state.config.connections.find(
        (c) => c.id === target.connectionId,
      );
      const provider = connection && this.#providers.get(connection.provider);
      return {
        targetIndex,
        target,
        connection,
        provider,
        options: connection
          ? { model: target.model, protocol: connection.protocol }
          : undefined,
      };
    });
  }
  provider(role: string, targetIndex = 0) {
    const entry = this.#targets(role)[targetIndex];
    if (!entry?.provider || !entry.options)
      throw new Error('model_provider_missing');
    return {
      provider: entry.provider,
      options: entry.options,
    };
  }
  #queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly state: State,
    readonly fetcher: typeof fetch = fetch,
  ) {}
  async #reserve(
    role: string,
    operation: string,
    scope: Scope,
    usageId?: string,
    configRevision = this.state.revision,
    targetIndex = 0,
  ) {
    const result = this.#queue.then(async () => {
      scope.signal.throwIfAborted();
      if (this.state.revision !== configRevision)
        throw new Error('config_changed');
      const config = this.state.config;
      const routeConfig = config.routes[role];
      if (!routeConfig) throw new Error(`route_unconfigured:${role}`);
      const route =
        targetIndex === 0
          ? routeConfig
          : routeConfig.fallbacks?.[targetIndex - 1];
      if (!route) throw new Error(`route_unconfigured:${role}`);
      const connection = config.connections.find(
        (c) => c.id === route.connectionId && c.enabled,
      );
      if (
        !connection ||
        config.disabledPlugins.includes(`model-${connection.provider}`)
      )
        throw new Error('model_unavailable');
      const day = new Date().toISOString().slice(0, 10),
        dayKey = `budget:day:${day}`,
        runKey = `budget:run:${scope.runId}`,
        wsCap = config.budgets.workspaceDailyCalls,
        wsKey =
          wsCap > 0 && scope.workspaceId !== 'system'
            ? `budget:ws:${scope.workspaceId}:${day}`
            : undefined,
        roleCap = config.budgets.roleDailyCalls[role],
        roleKey =
          roleCap !== undefined ? `budget:role:${role}:${day}` : undefined;
      const budgetKeys = [
        dayKey,
        runKey,
        ...(wsKey ? [wsKey] : []),
        ...(roleKey ? [roleKey] : []),
      ];
      const rows = await this.state.getMany<number>(budgetKeys);
      const dayRow = rows[0],
        runRow = rows[1],
        wsRow = wsKey ? rows[2] : undefined,
        roleRow = roleKey ? rows[wsKey ? 3 : 2] : undefined;
      if (
        (dayRow?.value ?? 0) >= config.budgets.dailyCalls ||
        (runRow?.value ?? 0) >= config.budgets.runCalls
      )
        throw new Error('budget_exhausted');
      if (wsKey && (wsRow?.value ?? 0) >= wsCap)
        throw new Error('workspace_budget_exhausted');
      if (roleKey && roleCap !== undefined && (roleRow?.value ?? 0) >= roleCap)
        throw new Error('role_budget_exhausted');
      const usage: Usage = {
        id: usageId ?? uid(),
        runId: scope.runId,
        workspaceId: scope.workspaceId,
        pluginId: scope.pluginId,
        role,
        connectionId: connection.id,
        model: route.model,
        operation,
        status: 'pending',
        durationMs: 0,
        at: Date.now(),
      };
      await this.state.db.commit(
        [
          {
            key: dayKey,
            kind: 'budget',
            scope: 'system',
            value: (dayRow?.value ?? 0) + 1,
            expected: dayRow?.revision ?? null,
          },
          {
            key: runKey,
            kind: 'budget',
            scope: scope.workspaceId,
            value: (runRow?.value ?? 0) + 1,
            expected: runRow?.revision ?? null,
          },
          ...(wsKey
            ? [
                {
                  key: wsKey,
                  kind: 'budget',
                  scope: scope.workspaceId,
                  value: (wsRow?.value ?? 0) + 1,
                  expected: wsRow?.revision ?? null,
                },
              ]
            : []),
          ...(roleKey
            ? [
                {
                  key: roleKey,
                  kind: 'budget',
                  scope: 'system',
                  value: (roleRow?.value ?? 0) + 1,
                  expected: roleRow?.revision ?? null,
                },
              ]
            : []),
          {
            key: `usage:${usage.id}`,
            kind: 'usage',
            scope: scope.workspaceId,
            value: usage,
            expected: null,
          },
        ],
        [{ key: 'config', revision: configRevision }],
      );
      return { connection, route, usage };
    });
    this.#queue = result.catch(() => {});
    return result;
  }
  async request(
    role: string,
    operation: string,
    build: (
      model: string,
      provider: string,
      protocol: string,
    ) => { path: string; body: unknown },
    scope: Scope,
    options: {
      usageId?: string;
      timeoutMs?: number;
      targetIndex?: number;
    } = {},
  ) {
    const configRevision = this.state.revision,
      configSignal = this.state.configSignal;
    const isBg = role === 'atmosphere' || role.startsWith('memory.');
    const lane = isBg ? this.#bgLane : this.#hotLane;
    const limit = isBg
      ? this.state.config.budgets.maxConcurrentBackground
      : this.state.config.budgets.maxConcurrentHot;
    const release = await lane.acquire(
      limit,
      limit * 4,
      AbortSignal.any([scope.signal, configSignal]),
    );
    try {
      const { connection, route, usage } = await this.#reserve(
        role,
        operation,
        scope,
        options.usageId,
        configRevision,
        options.targetIndex ?? 0,
      );
      let result: Record<string, unknown>;
      let dispatched = false;
      try {
        const spec = build(
          route.model,
          connection.provider,
          connection.protocol,
        );
        const base = connection.baseUrl.replace(/\/$/, '');
        const path =
          base.endsWith('/v1') && spec.path.startsWith('/v1/')
            ? spec.path.slice(3)
            : spec.path;
        const body = JSON.stringify(spec.body);
        usage.requestChars = body.length;
        if (['text', 'decision', 'embedding', 'rerank'].includes(operation)) {
          const provider = this.#providers.get(connection.provider)!;
          const tokens =
            provider.tokenizer?.countInput(
              { model: route.model, protocol: connection.protocol },
              spec,
            ) ?? Buffer.byteLength(body, 'utf8');
          if (!Number.isSafeInteger(tokens) || tokens < 0)
            throw new Error('invalid_token_count');
          usage.inputTokenEstimate = tokens;
          usage.inputTokenEstimateMethod = provider.tokenizer
            ? 'provider_tokenizer'
            : 'utf8_bytes';
          if (
            tokens >
            (route.maxInputTokens ?? this.state.config.context.maxInputTokens)
          )
            throw new Error('input_token_budget_exceeded');
        }
        const key = await this.state.secret(connection.secretRef);
        scope.signal.throwIfAborted();
        configSignal.throwIfAborted();
        if (
          !this.#providers.get(connection.provider)?.credentialsOptional &&
          !key
        )
          throw new Error('credential_missing');
        dispatched = true;
        const response = await this.fetcher(base + path, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          body,
          signal: AbortSignal.any([
            scope.signal,
            configSignal,
            AbortSignal.timeout(options.timeoutMs ?? 20000),
          ]),
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`provider_http_${response.status}`);
        }
        result = object.parse(await limitedJson(response));
        usage.providerRequestId =
          typeof result.id === 'string'
            ? result.id
            : (response.headers.get('x-request-id') ?? undefined);
        const u = object.safeParse(result.usage);
        usage.status =
          u.success &&
          typeof (u.data.input_tokens ?? u.data.prompt_tokens) === 'number'
            ? 'reported'
            : 'unknown';
        if (u.success) {
          const value = u.data;
          usage.inputTokens = number
            .optional()
            .parse(value.input_tokens ?? value.prompt_tokens);
          usage.outputTokens = number
            .optional()
            .parse(value.output_tokens ?? value.completion_tokens);
          usage.cacheTokens = number
            .optional()
            .parse(value.prompt_cache_hit_tokens);
        }
        if (typeof result.model === 'string') usage.model = result.model;
        if (
          (operation === 'text' ||
            operation === 'decision' ||
            operation === 'vision') &&
          usage.outputTokens === undefined
        )
          usage.status = 'unknown';
        if (operation === 'embedding' || operation === 'rerank') {
          if (
            usage.inputTokens === undefined &&
            u.success &&
            typeof u.data.total_tokens === 'number'
          )
            usage.inputTokens = number.parse(u.data.total_tokens);
          usage.outputTokens = 0;
          usage.status =
            usage.inputTokens === undefined ? 'unknown' : 'reported';
        }
        if (operation === 'search' || operation === 'fetch') {
          usage.status = 'reported';
          usage.units =
            operation === 'search'
              ? Array.isArray(result.results) && result.results.length
                ? 1
                : 0
              : typeof result.content === 'string' && result.content
                ? 1
                : 0;
        }
      } catch (e) {
        usage.status = dispatched ? 'unknown' : 'failed';
        usage.error = errorCode(e);
        throw e;
      } finally {
        usage.durationMs = Date.now() - usage.at;
        await this.state.db.commit([
          {
            key: `usage:${usage.id}`,
            kind: 'usage',
            scope: scope.workspaceId,
            value: usage,
            expected: 1,
          },
        ]);
      }
      return result;
    } finally {
      release();
    }
  }
  async #withFallback<T>(
    role: string,
    scope: Scope,
    run: (targetIndex: number) => Promise<T>,
  ): Promise<T> {
    const configSignal = this.state.configSignal;
    const targets = this.#targets(role);
    let lastError: unknown;
    for (let i = 0; i < targets.length; i++) {
      try {
        return await run(i);
      } catch (e) {
        lastError = e;
        if (
          i + 1 >= targets.length ||
          !fallbackEligible(e, scope.signal, configSignal)
        )
          throw e;
        await this.state
          .audit(
            'ai.fallback',
            {
              role,
              fromConnectionId: targets[i]!.target.connectionId,
              toConnectionId: targets[i + 1]!.target.connectionId,
              error: errorCode(e),
            },
            scope.workspaceId,
          )
          .catch(() => {});
      }
    }
    throw lastError;
  }
  async decide(
    role: string,
    state: unknown,
    questions: Question[],
    scope: Scope,
  ): Promise<Answers> {
    assertQuestions(questions);
    return this.#withFallback(role, scope, async (targetIndex) => {
      const { provider, options } = this.provider(role, targetIndex);
      if (!provider.decision) throw new Error('decision_unsupported');
      const data = await this.request(
        role,
        'decision',
        () => provider.decision!.encode(options, state, questions),
        scope,
        { targetIndex },
      );
      return checkedAnswers(
        provider.decision.decode(data, questions, options),
        questions,
      );
    });
  }
  async generate(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    scope: Scope,
  ): Promise<Generation> {
    assertTranscript(messages, tools);
    if (
      JSON.stringify({ messages, tools }).length >
      this.state.config.context.maxPromptChars
    )
      throw new Error('prompt_budget_exceeded');
    return this.#withFallback('chat', scope, async (targetIndex) => {
      const { provider, options } = this.provider('chat', targetIndex);
      if (!provider.text) throw new Error('text_unsupported');
      const data = await this.request(
        'chat',
        'text',
        () => provider.text!.encode(options, messages, tools),
        scope,
        { targetIndex },
      );
      return checkedGeneration(provider.text.decode(data), tools);
    });
  }
  async web(operation: 'search' | 'fetch', input: unknown, scope: Scope) {
    return this.#withFallback('web-search', scope, async (targetIndex) => {
      const { provider } = this.provider('web-search', targetIndex);
      if (!provider.web) throw new Error('web_unsupported');
      return this.request(
        'web-search',
        operation,
        () => provider.web!.encode(operation, input),
        scope,
        { targetIndex },
      );
    });
  }
  async describeImage(
    input: { mime: string; dataBase64: string; prompt: string },
    scope: Scope,
  ): Promise<string> {
    return this.#withFallback('vision', scope, async (targetIndex) => {
      const { provider, options } = this.provider('vision', targetIndex);
      if (!provider.vision) throw new Error('vision_unsupported');
      const data = await this.request(
        'vision',
        'vision',
        () => provider.vision!.encode(options, input),
        scope,
        { targetIndex },
      );
      return z.string().max(4000).parse(provider.vision.decode(data));
    });
  }
  async memoryCall(
    role: string,
    operation: 'text' | 'embedding' | 'rerank',
    input: any,
    scope: Scope,
    usageId: string,
  ) {
    const { provider, options } = this.provider(role);
    if (operation === 'text') assertTranscript(input.messages, [], 1000000);
    const data = await this.request(
      role,
      operation,
      () => {
        if (operation === 'embedding') {
          if (!provider.embedding) throw new Error('embedding_unsupported');
          return provider.embedding.encode(
            options,
            input.input,
            input.dimensions,
          );
        }
        if (operation === 'rerank') {
          if (!provider.rerank) throw new Error('rerank_unsupported');
          return provider.rerank.encode(options, input.query, input.documents);
        }
        if (!provider.text) throw new Error('text_unsupported');
        const spec = provider.text.encode(options, input.messages, []);
        return {
          ...spec,
          body: {
            ...object.parse(spec.body),
            stream: false,
            max_tokens: input.max_tokens,
            response_format: { type: 'json_object' },
            ...(input.reasoning_effort
              ? { reasoning_effort: input.reasoning_effort }
              : {}),
          },
        };
      },
      scope,
      { usageId, timeoutMs: this.state.config.memory.broker.timeoutMs },
    );
    if (operation === 'embedding')
      return {
        ...data,
        data: [
          {
            index: 0,
            embedding: provider.embedding!.decode(data, input.dimensions),
          },
        ],
      };
    if (operation === 'rerank')
      return {
        ...data,
        version: 1,
        results: provider.rerank!.decode(data, input.documents),
      };
    if (operation === 'text') {
      if (!provider.text) throw new Error('text_unsupported');
      const output = checkedGeneration(provider.text.decode(data), []);
      const parsed = strictJson(output.content);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object')
        throw new Error('memory_json_object_required');
    }
    return data;
  }
}
