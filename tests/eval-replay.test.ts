import { afterEach, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fixture } from './helpers.js';
import {
  evalScenarioSchema,
  evaluateRun,
  summarizeEvaluation,
} from '../packages/core/src/eval.js';
import type { Message, Run } from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

it('parses all 32 bundled conversation evaluation scenarios with rich metadata', async () => {
  const raw = await readFile(
    'tests/fixtures/conversation-scenarios.jsonl',
    'utf8',
  );
  const scenarios = raw
    .trim()
    .split('\n')
    .map((line) => evalScenarioSchema.parse(JSON.parse(line)));
  expect(scenarios).toHaveLength(32);
  expect(scenarios.find((s) => s.id === 'S05')!.messages[2]!.replyTo).toBe(
    'm1',
  );
  expect(scenarios.find((s) => s.id === 'S12')!.messages[0]!.displayName).toBe(
    '小林',
  );
  expect(scenarios.find((s) => s.id === 'S25')!.messages[0]!.kind).toBe('bot');
});

it('replays distinct actorIds with identical displayName, replyTo chains, bot suppression, and deletions via /api/replay', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  await new Promise<void>((r) => app.api.listen(0, '127.0.0.1', r));
  const port = (app.api.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/api/replay`;
  const headers = {
    authorization: 'Bearer test-internal-token',
    'content-type': 'application/json',
  };

  // Same displayName "小林", different actorId
  expect(
    (
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'm1',
          workspace: 'rich',
          actorId: 'a',
          actorName: '小林',
          text: '我用 Rust',
          mentions: [],
          schedule: false,
        }),
      })
    ).status,
  ).toBe(202);
  expect(
    (
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'm2',
          workspace: 'rich',
          actorId: 'b',
          actorName: '小林',
          text: '@小弥 我用 Go',
          replyTo: 'm1',
          mentions: ['bot'],
          schedule: false,
        }),
      })
    ).status,
  ).toBe(202);
  // Bot message must not trigger a reply run
  expect(
    (
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'm3',
          workspace: 'rich',
          actorId: 'other-bot',
          actorName: '别的机器人',
          text: '@小弥 轮到你了',
          mentions: ['bot'],
          bot: true,
          schedule: true,
        }),
      })
    ).status,
  ).toBe(202);
  await app.engine.idle();
  expect(await app.db.list('run', 'replay:rich')).toHaveLength(0);

  // Recall m1 via /api/replay kind=deleted
  expect(
    (
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'm1',
          workspace: 'rich',
          actorId: 'a',
          actorName: '小林',
          kind: 'deleted',
          revision: 2,
          schedule: false,
        }),
      })
    ).status,
  ).toBe(202);

  const m1 = (await app.db.get<Message>('message:replay:rich:m1'))!.value;
  const m2 = (await app.db.get<Message>('message:replay:rich:m2'))!.value;
  expect(m1.kind).toBe('deleted');
  expect(m1.actorId).toBe('a');
  expect(m2.actorId).toBe('b');
  expect(m2.actorName).toBe('小林');
  expect(m2.replyTo).toBe('m1');
});

it('evaluates run outcomes and summarizes structural match, false positives, recall, tone, and latency', () => {
  const sReply = evalScenarioSchema.parse({
    id: 'E1',
    category: 'technical',
    messages: [{ id: 'm1', actor: 'a', text: 'hi', mentions: ['bot'] }],
    expected: { allowedActions: ['reply'], tone: 'professional' },
  });
  const sSilence = evalScenarioSchema.parse({
    id: 'E2',
    category: 'addressing',
    messages: [{ id: 'm1', actor: 'a', text: 'hey b' }],
    expected: { allowedActions: ['silence', 'defer'] },
  });
  const mkRun = (overrides: Partial<Run>): Run => ({
    id: 'r',
    workspaceId: 'w',
    triggerId: 'm1',
    revision: 1,
    configRevision: 1,
    status: 'shadow',
    action: 'reply',
    tone: 'professional',
    at: 1000,
    endedAt: 1250,
    stages: [],
    answers: {
      addressed: { type: 'choice', value: 'direct', uncertainty: 'native' },
    },
    ...overrides,
  });

  const e1 = evaluateRun(sReply, [mkRun({ at: 1000, endedAt: 1200 })]);
  const e2 = evaluateRun(sSilence, [mkRun({ at: 2000, endedAt: 2600 })]);
  const e3 = evaluateRun(sSilence, [
    mkRun({ status: 'silent', action: 'silence', at: 3000, endedAt: 3100 }),
  ]);

  expect(e1.structuralActionMatch).toBe(true);
  expect(e1.toneMatch).toBe(true);
  expect(e1.falsePositiveReply).toBe(false);
  expect(e2.structuralActionMatch).toBe(false);
  expect(e2.falsePositiveReply).toBe(true);
  expect(e3.structuralActionMatch).toBe(true);

  const summary = summarizeEvaluation([e1, e2, e3]);
  expect(summary.evaluated).toBe(3);
  expect(summary.falsePositiveReplies).toBe(1);
  expect(summary.directReplyRecall).toBe(1);
  expect(summary.toneMatchRate).toBe(1);
  expect(summary.latencyP50Ms).toBe(200);
  expect(summary.latencyP95Ms).toBe(600);
  expect(summary.requiresHumanReview).toBe(true);
});
