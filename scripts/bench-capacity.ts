import { performance } from 'node:perf_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../apps/daemon/src/app.js';
import type { Config, Message } from '../packages/contracts/src/index.js';

function percentile(values: number[], p: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx]!.toFixed(2));
}

function makeFakeFetch(rttMs: number): typeof fetch {
  return async (input, init) => {
    await delay(rttMs);
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url.endsWith('/systemone')) {
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([name, q]: [string, any]) => [
          name,
          q.type === 'noul'
            ? { type: 'noul', noul: name === 'referent' ? 0.99 : 0.01 }
            : {
                type: 'choice',
                choice:
                  name === 'addressed'
                    ? 'direct'
                    : name === 'interest'
                      ? 'high'
                      : name === 'contribution'
                        ? 'information'
                        : name === 'tone'
                          ? 'professional'
                          : name === 'timing'
                            ? 'now'
                            : name === 'topic'
                              ? 'new'
                              : Object.keys(q.criteria ?? {})[0],
                probabilities: Object.fromEntries(
                  Object.keys(q.criteria ?? {}).map((k) => [
                    k,
                    k ===
                    (name === 'addressed'
                      ? 'direct'
                      : name === 'interest'
                        ? 'high'
                        : name === 'contribution'
                          ? 'information'
                          : name === 'tone'
                            ? 'professional'
                            : name === 'timing'
                              ? 'now'
                              : name === 'topic'
                                ? 'new'
                                : Object.keys(q.criteria ?? {})[0])
                      ? 1
                      : 0,
                  ]),
                ),
              },
        ]),
      );
      return Response.json({
        model: 'bench-decision',
        answers,
        usage: { input_tokens: 90, output_tokens: 14 },
      });
    }
    return Response.json({
      model: 'bench-chat',
      choices: [
        {
          message: {
            role: 'assistant',
            content: JSON.stringify({
              action: 'reply',
              text: '已收到，可以优先检查事务锁和连接池配置。',
            }),
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 20 },
    });
  };
}

function makeMessage(
  id: string,
  workspaceId: string,
  directReply: boolean,
): Message {
  const now = Date.now();
  return {
    id,
    sourceId: id,
    connectionId: 'replay',
    workspaceId,
    actorId: 'actor-' + (Number(id.split('-').at(-1)) % 5),
    actorName: '群成员',
    text: directReply
      ? '@小弥 帮忙看一下写入延迟怎么排查 ' + id
      : '普通群聊讨论消息 ' + id,
    kind: 'created',
    revision: 1,
    occurredAt: now,
    receivedAt: now,
    bot: false,
    direct: false,
    mentions: directReply ? ['bot'] : [],
    attachments: [],
  };
}

const workspaces = Number(process.env.MIMIC_BENCH_WORKSPACES ?? 50);
const sustainedRate = Number(process.env.MIMIC_BENCH_SUSTAINED_RATE ?? 10);
const sustainedSeconds = Number(process.env.MIMIC_BENCH_SUSTAINED_SECS ?? 3);
const burstCount = Number(process.env.MIMIC_BENCH_BURST ?? 50);
const rttMs = Number(process.env.MIMIC_BENCH_RTT_MS ?? 10);

const dir = await mkdtemp(join(tmpdir(), 'mimic-cap-'));
const app = await createApp(dir, {
  fetcher: makeFakeFetch(rttMs),
  internalToken: 'bench-token',
});
try {
  const config: Config = {
    ...app.state.config,
    mode: 'shadow',
    connections: [
      {
        id: 'bench',
        name: 'Bench',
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
        { connectionId: 'bench', model: 'bench' },
      ]),
    ),
    behavior: { ...app.state.config.behavior, debounceMs: 0 },
    budgets: {
      ...app.state.config.budgets,
      dailyCalls: 100000,
      runTimeoutMs: 15000,
      maxConcurrentHot: 32,
    },
  };
  await app.state.save(config, app.state.revision);

  // Phase 1: Sustained ingress (default: 50 workspaces, 10 msg/s for 3s = 30 msgs)
  const sustainedAckMs: number[] = [];
  const sustainedTotal = sustainedRate * sustainedSeconds;
  const intervalMs = Math.max(1, Math.floor(1000 / sustainedRate));
  const sustainedStart = performance.now();
  for (let i = 0; i < sustainedTotal; i++) {
    const ws = `ws-${i % workspaces}`;
    const m = makeMessage(`s-${i}`, ws, i % 3 === 0);
    const t0 = performance.now();
    await app.engine.ingest(m, { schedule: true });
    sustainedAckMs.push(performance.now() - t0);
    const nextTick = sustainedStart + (i + 1) * intervalMs;
    const wait = nextTick - performance.now();
    if (wait > 0) await delay(wait);
  }
  await app.engine.idle();

  // Phase 2: Burst ingress (default: 50 msgs simultaneously across 50 workspaces)
  const burstAckMs: number[] = [];
  const burstRunMs: number[] = [];
  const burstStart = performance.now();
  await Promise.all(
    Array.from({ length: burstCount }, async (_, i) => {
      const ws = `ws-${i % workspaces}`;
      const m = makeMessage(`b-${i}`, ws, i % 2 === 0);
      const t0 = performance.now();
      await app.engine.ingest(m, { schedule: false });
      burstAckMs.push(performance.now() - t0);
      const r0 = performance.now();
      await app.engine.start(m);
      burstRunMs.push(performance.now() - r0);
    }),
  );
  const burstWallMs = performance.now() - burstStart;
  const stats = await app.db.stats();

  process.stdout.write(
    JSON.stringify(
      {
        note: 'Synthetic local fixture capacity run; upstream LLM RTT is simulated, not live provider latency.',
        machine: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
        },
        parameters: {
          workspaces,
          sustainedRatePerSec: sustainedRate,
          sustainedSeconds,
          burstCount,
          simulatedRttMs: rttMs,
        },
        sustained: {
          messages: sustainedTotal,
          ackP50Ms: percentile(sustainedAckMs, 50),
          ackP95Ms: percentile(sustainedAckMs, 95),
          ackMaxMs: percentile(sustainedAckMs, 100),
        },
        burst: {
          messages: burstCount,
          wallMs: Number(burstWallMs.toFixed(1)),
          ackP50Ms: percentile(burstAckMs, 50),
          ackP95Ms: percentile(burstAckMs, 95),
          runP50Ms: percentile(burstRunMs, 50),
          runP95Ms: percentile(burstRunMs, 95),
          effectiveRunsPerSec: Number(
            ((burstCount / burstWallMs) * 1000).toFixed(1),
          ),
        },
        storage: stats,
        aiLanes: app.ai.stats(),
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
