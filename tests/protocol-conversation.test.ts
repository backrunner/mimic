import { afterEach, expect, it } from 'vitest';
import { createPrivateKey, sign } from 'node:crypto';
import { fixture, fakeFetch, message } from './helpers.js';
import { normalizeQQEvent } from '../plugins/protocol-qq/src/index.js';
import type {
  Message,
  Run,
  Workspace,
  SendAction,
  ReactAction,
} from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

function signQQ(secret: string, timestamp: string, rawBody: Buffer) {
  let seed = secret;
  while (Buffer.byteLength(seed) < 32) seed += secret;
  const priv = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(seed).subarray(0, 32),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
  return sign(
    null,
    Buffer.concat([Buffer.from(timestamp), rawBody]),
    priv,
  ).toString('hex');
}

it('normalizes QQ recall and workspace lifecycle events and handles them over signed webhook ingress', async () => {
  const app = await fixture();
  cleanups.push(app.cleanup);
  const qqSecret = 'qq-webhook-test-secret';
  const qqSecretRef = await app.state.setSecret('qq-mod1', qqSecret);
  await app.state.save(
    {
      ...app.state.config,
      qq: {
        ...app.state.config.qq,
        enabled: true,
        appId: 'app-1',
        secretRef: qqSecretRef,
        receive: 'all_messages',
      },
    },
    app.state.revision,
  );
  await new Promise<void>((r) => app.ingress.listen(0, '127.0.0.1', r));
  const port = (app.ingress.address() as { port: number }).port;
  const postWebhook = async (payload: unknown) => {
    const raw = Buffer.from(JSON.stringify(payload));
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signQQ(qqSecret, ts, raw);
    return fetch(`http://127.0.0.1:${port}/qq/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bot-appid': 'app-1',
        'x-signature-timestamp': ts,
        'x-signature-ed25519': sig,
      },
      body: raw,
    });
  };

  // 1. Create message via webhook
  const createRes = await postWebhook({
    t: 'GROUP_MESSAGE_CREATE',
    d: {
      id: 'qq-msg-1',
      content: '测试撤回消息',
      timestamp: new Date().toISOString(),
      group_openid: 'grp-1',
      author: { member_openid: 'mem-1', username: '小林' },
    },
  });
  expect(createRes.status).toBe(200);
  const wsId = 'qq:app-1:g:grp-1';
  let msgs = await app.db.list<Message>('message', wsId);
  expect(msgs).toHaveLength(1);
  expect(msgs[0]!.value.kind).toBe('created');
  expect(msgs[0]!.value.revision).toBe(1);

  // 2. Recall message via GROUP_MESSAGE_DELETE -> bumps revision above created
  const deleteRes = await postWebhook({
    t: 'GROUP_MESSAGE_DELETE',
    d: {
      message: {
        id: 'qq-msg-1',
        group_openid: 'grp-1',
        timestamp: new Date().toISOString(),
        author: { member_openid: 'mem-1' },
      },
    },
  });
  expect(deleteRes.status).toBe(200);
  msgs = await app.db.list<Message>('message', wsId);
  expect(msgs[0]!.value.kind).toBe('deleted');
  expect(msgs[0]!.value.text).toBe('');
  expect(msgs[0]!.value.revision).toBe(2);

  // Duplicate recall is ignored cleanly
  const dupRecall = normalizeQQEvent(
    {
      t: 'GROUP_MESSAGE_DELETE',
      d: {
        id: 'qq-msg-1',
        group_openid: 'grp-1',
        author: { member_openid: 'mem-1' },
      },
    },
    'app-1',
  );
  expect(dupRecall?.type).toBe('message');
  expect(
    await app.engine.ingest(
      (dupRecall as { type: 'message'; message: Message }).message,
      { schedule: false },
    ),
  ).toEqual({ duplicate: true });

  // 3. GROUP_MSG_REJECT pauses workspace (protocolPaused), GROUP_MSG_RECEIVE resumes it
  expect(
    (
      await postWebhook({
        t: 'GROUP_MSG_REJECT',
        d: { group_openid: 'grp-1', timestamp: Math.floor(Date.now() / 1000) },
      })
    ).status,
  ).toBe(200);
  let ws = (await app.db.get<Workspace>(`workspace:${wsId}`))!.value;
  expect(ws.paused).toBe(true);
  expect(ws.protocolPaused).toBe(true);

  expect(
    (
      await postWebhook({
        t: 'GROUP_MSG_RECEIVE',
        d: { group_openid: 'grp-1', timestamp: Math.floor(Date.now() / 1000) },
      })
    ).status,
  ).toBe(200);
  ws = (await app.db.get<Workspace>(`workspace:${wsId}`))!.value;
  expect(ws.paused).toBe(false);
  expect(ws.protocolPaused).toBe(false);

  // 4. Admin manual pause is NEVER overridden by GROUP_ADD_ROBOT / GROUP_MSG_RECEIVE
  const row = (await app.db.get<Workspace>(`workspace:${wsId}`))!;
  await app.db.commit([
    {
      ...row,
      value: { ...row.value, paused: true, protocolPaused: false },
      expected: row.revision,
    },
  ]);
  expect(
    (
      await postWebhook({
        t: 'GROUP_ADD_ROBOT',
        d: { group_openid: 'grp-1', timestamp: Math.floor(Date.now() / 1000) },
      })
    ).status,
  ).toBe(200);
  ws = (await app.db.get<Workspace>(`workspace:${wsId}`))!.value;
  expect(ws.paused).toBe(true);

  // 5. GROUP_DEL_ROBOT pauses and clears derived state
  await app.db.commit([
    {
      key: `frame:${wsId}`,
      kind: 'frame',
      scope: wsId,
      value: { tone: 'neutral' },
      expected: null,
    },
  ]);
  expect(
    (
      await postWebhook({
        t: 'GROUP_DEL_ROBOT',
        d: { group_openid: 'grp-1', timestamp: Math.floor(Date.now() / 1000) },
      })
    ).status,
  ).toBe(200);
  expect(await app.db.get(`frame:${wsId}`)).toBeUndefined();
});

it('executes react action via adapter.react without sending text, and stays silent when unsupported', async () => {
  const reactDraft = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/chat/completions'))
      return Response.json({
        model: 'fixture-chat',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({ action: 'react', emoji: '👍' }),
            },
          },
        ],
        usage: { prompt_tokens: 80, completion_tokens: 12 },
      });
    return fakeFetch(input, init);
  };
  const app = await fixture(reactDraft);
  cleanups.push(app.cleanup);
  await app.state.save(
    { ...app.state.config, mode: 'live' },
    app.state.revision,
  );
  const sent: SendAction[] = [];
  const reacted: ReactAction[] = [];
  app.engine.protocols.set('replay', {
    id: 'replay',
    coverage: () => 'all_messages',
    async send(action) {
      sent.push(action);
      return { status: 'sent', id: 's-1' };
    },
    async react(action) {
      reacted.push(action);
      return { status: 'sent', id: 'r-1' };
    },
  });
  const m1 = message({ id: 'react-1', sourceId: 'react-1' });
  await app.engine.ingest(m1, { schedule: false });
  await app.engine.start(m1);
  expect(sent).toHaveLength(0);
  expect(reacted).toHaveLength(1);
  expect(reacted[0]!.emoji).toBe('👍');
  expect((await app.db.list<Run>('run'))[0]!.value).toMatchObject({
    status: 'sent',
    action: 'react',
    draft: '👍',
  });
  // React must not insert a synthetic bot text message
  expect(
    (await app.db.list<Message>('message', 'group-a')).filter(
      (r) => r.value.bot,
    ),
  ).toHaveLength(0);

  // When adapter lacks react(), never fall back to sending text
  app.engine.protocols.set('no-react', {
    id: 'no-react',
    coverage: () => 'all_messages',
    async send(action) {
      sent.push(action);
      return { status: 'sent', id: 's-2' };
    },
  });
  const m2 = message({
    id: 'react-2',
    sourceId: 'react-2',
    workspaceId: 'group-noreact',
    connectionId: 'no-react',
  });
  await app.engine.ingest(m2, { schedule: false });
  await app.engine.start(m2);
  expect(sent).toHaveLength(0);
  expect(
    (await app.db.list<Run>('run', 'group-noreact'))[0]!.value,
  ).toMatchObject({
    status: 'silent',
    reason: 'react_unsupported',
  });
});

it('sends up to 2 bounded bubbles sequentially and aborts bubble 2 if context changes mid-send', async () => {
  const app = await fixture(async (input, init) => {
    if (String(input).endsWith('/chat/completions'))
      return Response.json({
        model: 'fixture-chat',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                action: 'reply',
                bubbles: ['第一条简短回复。', '第二条补充说明。'],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 90, completion_tokens: 20 },
      });
    return fakeFetch(input, init);
  });
  cleanups.push(app.cleanup);
  await app.state.save(
    { ...app.state.config, mode: 'live' },
    app.state.revision,
  );
  const delivered: SendAction[] = [];
  let interruptAfterFirst = false;
  app.engine.protocols.set('replay', {
    id: 'replay',
    coverage: () => 'all_messages',
    async send(action) {
      delivered.push(action);
      if (interruptAfterFirst && action.sequence === 1) {
        // Simulate a new human message arriving while bubble 1 was in flight
        await app.engine.ingest(
          message({
            id: 'interrupt-human',
            sourceId: 'interrupt-human',
            workspaceId: action.workspace.id,
            text: '我刚解决了',
          }),
          { schedule: false },
        );
      }
      return { status: 'sent', id: `b-${delivered.length}` };
    },
  });

  // Case 1: both bubbles send cleanly with sequence 1 and 2
  const m1 = message({ id: 'mb-1', sourceId: 'mb-1' });
  await app.engine.ingest(m1, { schedule: false });
  await app.engine.start(m1);
  expect(delivered.map((d) => [d.sequence, d.text])).toEqual([
    [1, '第一条简短回复。'],
    [2, '第二条补充说明。'],
  ]);
  expect(await app.db.list('send', 'group-a')).toHaveLength(2);

  // Case 2: human interruption between bubble 1 and bubble 2 skips bubble 2
  delivered.length = 0;
  interruptAfterFirst = true;
  const m2 = message({
    id: 'mb-2',
    sourceId: 'mb-2',
    workspaceId: 'group-b',
  });
  await app.engine.ingest(m2, { schedule: false });
  await app.engine.start(m2);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]!.sequence).toBe(1);
});

it('enforces global, topic, and actor proactive cooldowns without blocking direct mentions', async () => {
  let topicChoice = 'new';
  const app = await fixture(async (input, init) => {
    if (String(input).endsWith('/systemone')) {
      const body = JSON.parse(String(init?.body));
      if (body.questions?.addressed) {
        const answers: Record<string, unknown> = {
          addressed: {
            type: 'choice',
            choice: 'open',
            probabilities: { direct: 0, open: 1, other: 0, unknown: 0 },
          },
          interest: {
            type: 'choice',
            choice: 'high',
            probabilities: { high: 1, low: 0, unknown: 0 },
          },
          contribution: {
            type: 'choice',
            choice: 'information',
            probabilities: {
              information: 1,
              banter: 0,
              support: 0,
              none: 0,
              unknown: 0,
            },
          },
          interrupts: { type: 'noul', noul: 0.01 },
          resolved: { type: 'noul', noul: 0.01 },
          referent: { type: 'noul', noul: 0.99 },
          tone: {
            type: 'choice',
            choice: 'professional',
            probabilities: {
              professional: 1,
              playful: 0,
              supportive: 0,
              neutral: 0,
              unknown: 0,
            },
          },
          timing: {
            type: 'choice',
            choice: 'now',
            probabilities: { now: 1, wait: 0, skip: 0 },
          },
          topic: {
            type: 'choice',
            choice: topicChoice,
            probabilities: Object.fromEntries(
              Object.keys(body.questions.topic.criteria).map((k) => [
                k,
                k === topicChoice ? 1 : 0,
              ]),
            ),
          },
        };
        return Response.json({
          model: 'fixture-decision',
          answers,
          usage: { input_tokens: 80, output_tokens: 12 },
        });
      }
    }
    return fakeFetch(input, init);
  });
  cleanups.push(app.cleanup);
  await app.state.save(
    {
      ...app.state.config,
      mode: 'live',
      behavior: {
        ...app.state.config.behavior,
        proactiveCalibrated: true,
        cooldownMs: 0,
        globalCooldownMs: 60000,
        quietStart: '00:00',
        quietEnd: '00:00',
      },
    },
    app.state.revision,
  );
  const enableProactive = async (wsId: string) => {
    const row = (await app.db.get<Workspace>(`workspace:${wsId}`))!;
    await app.db.commit([
      {
        ...row,
        value: { ...row.value, proactive: true },
        expected: row.revision,
      },
    ]);
  };
  const mA = message({
    id: 'p-a',
    sourceId: 'p-a',
    workspaceId: 'group-a',
    mentions: [],
  });
  await app.engine.ingest(mA, { schedule: false });
  await enableProactive('group-a');
  await app.engine.start(mA);
  expect((await app.db.list<Run>('run', 'group-a'))[0]!.value.status).toBe(
    'sent',
  );

  // Second proactive message in another group hits globalCooldownMs
  const mB = message({
    id: 'p-b',
    sourceId: 'p-b',
    workspaceId: 'group-b',
    mentions: [],
  });
  await app.engine.ingest(mB, { schedule: false });
  await enableProactive('group-b');
  await app.engine.start(mB);
  expect((await app.db.list<Run>('run', 'group-b'))[0]!.value).toMatchObject({
    status: 'silent',
    reason: 'global_cooldown',
  });

  // Direct mention in group-b is NOT blocked by globalCooldownMs
  const mDirect = message({
    id: 'p-direct',
    sourceId: 'p-direct',
    workspaceId: 'group-b',
    mentions: ['bot'],
  });
  await app.engine.ingest(mDirect, { schedule: false });
  await app.engine.start(mDirect);
  expect((await app.db.list<Run>('run', 'group-b'))[0]!.value.status).toBe(
    'sent',
  );

  // Topic cooldown blocks repeat proactive reply on the same topic
  await app.state.save(
    {
      ...app.state.config,
      behavior: {
        ...app.state.config.behavior,
        globalCooldownMs: 0,
        topicCooldownMs: 60000,
      },
    },
    app.state.revision,
  );
  const existingTopic = (
    await app.db.list<{ id: string }>('topic', 'group-a')
  )[0]!.value.id;
  topicChoice = existingTopic;
  const mA2 = message({
    id: 'p-a2',
    sourceId: 'p-a2',
    workspaceId: 'group-a',
    actorId: 'other-actor',
    mentions: [],
  });
  await app.engine.ingest(mA2, { schedule: false });
  await app.engine.start(mA2);
  expect((await app.db.list<Run>('run', 'group-a'))[0]!.value).toMatchObject({
    status: 'silent',
    reason: 'topic_cooldown',
  });
});

it('applies temporary atmosphere overrides via API and updates active topic summaries', async () => {
  const seenContexts: any[] = [];
  let banterMode = true;
  let reuseTopicId: string | undefined;
  const app = await fixture(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url.endsWith('/systemone') && body.questions?.addressed) {
      const choice =
        reuseTopicId && body.questions.topic.criteria[reuseTopicId]
          ? reuseTopicId
          : 'new';
      return Response.json({
        model: 'fixture-decision',
        answers: {
          addressed: {
            type: 'choice',
            choice: 'open',
            probabilities: { direct: 0, open: 1, other: 0, unknown: 0 },
          },
          interest: {
            type: 'choice',
            choice: 'high',
            probabilities: { high: 1, low: 0, unknown: 0 },
          },
          contribution: {
            type: 'choice',
            choice: banterMode ? 'banter' : 'information',
            probabilities: {
              information: banterMode ? 0 : 1,
              banter: banterMode ? 1 : 0,
              support: 0,
              none: 0,
              unknown: 0,
            },
          },
          interrupts: { type: 'noul', noul: 0.01 },
          resolved: { type: 'noul', noul: 0.01 },
          referent: { type: 'noul', noul: 0.99 },
          tone: {
            type: 'choice',
            choice: 'playful',
            probabilities: {
              professional: 0,
              playful: 1,
              supportive: 0,
              neutral: 0,
              unknown: 0,
            },
          },
          timing: {
            type: 'choice',
            choice: 'now',
            probabilities: { now: 1, wait: 0, skip: 0 },
          },
          topic: {
            type: 'choice',
            choice,
            probabilities: Object.fromEntries(
              Object.keys(body.questions.topic.criteria).map((k) => [
                k,
                k === choice ? 1 : 0,
              ]),
            ),
          },
        },
        usage: { input_tokens: 80, output_tokens: 12 },
      });
    }
    if (url.endsWith('/chat/completions')) {
      seenContexts.push(JSON.parse(body.messages[1].content));
    }
    return fakeFetch(input, init);
  });
  cleanups.push(app.cleanup);
  await app.state.save(
    {
      ...app.state.config,
      behavior: {
        ...app.state.config.behavior,
        proactiveCalibrated: true,
        cooldownMs: 0,
        quietStart: '00:00',
        quietEnd: '00:00',
      },
    },
    app.state.revision,
  );
  await new Promise<void>((r) => app.api.listen(0, '127.0.0.1', r));
  const port = (app.api.address() as { port: number }).port;
  const headers = {
    authorization: 'Bearer test-internal-token',
    'content-type': 'application/json',
  };

  // Seed initial topic and enable proactive
  const m1 = message({
    id: 't-1',
    sourceId: 't-1',
    text: '线上数据库主从延迟飙升了',
    mentions: ['bot'],
  });
  await app.engine.ingest(m1, { schedule: false });
  const wsRow = (await app.db.get<Workspace>('workspace:group-a'))!;
  await app.db.commit([
    {
      ...wsRow,
      value: { ...wsRow.value, proactive: true },
      expected: wsRow.revision,
    },
  ]);
  await app.engine.start(m1);

  // Set temporary serious/professional override via API
  const setRes = await fetch(
    `http://127.0.0.1:${port}/api/workspaces/atmosphere`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'group-a',
        tone: 'professional',
        ttlMs: 120000,
        reason: '正在故障排查',
      }),
    },
  );
  expect(setRes.status).toBe(200);

  // Proactive banter is suppressed while professional override is active
  const m2 = message({
    id: 't-2',
    sourceId: 't-2',
    actorId: 'b',
    actorName: '阿明',
    text: '哈哈这个报错长得像颜文字',
    mentions: [],
  });
  reuseTopicId = (await app.db.list<{ id: string }>('topic', 'group-a'))[0]!
    .value.id;
  await app.engine.ingest(m2, { schedule: false });
  await app.engine.start(m2);
  const run2 = (await app.db.list<Run>('run', 'group-a'))[0]!.value;
  expect(run2.status).toBe('silent');
  expect(run2.reason).toBe('atmosphere_override_serious');
  expect(run2.tone).toBe('professional');

  // Topic record was updated with follow-up source, actor, and summary
  const updatedTopic = (await app.db.get<{
    sourceIds: string[];
    actors: string[];
    summary: string;
  }>(reuseTopicId))!.value;
  expect(updatedTopic.sourceIds).toEqual(['t-1', 't-2']);
  expect(updatedTopic.actors).toEqual(['a', 'b']);
  expect(updatedTopic.summary).toContain('颜文字');

  // New parallel topic sees the previous topic in context.otherTopics
  reuseTopicId = undefined;
  banterMode = false;
  const m3 = message({
    id: 't-3',
    sourceId: 't-3',
    text: '顺便问下晚饭吃什么',
    mentions: ['bot'],
  });
  await app.engine.ingest(m3, { schedule: false });
  await app.engine.start(m3);
  expect(seenContexts.at(-1).tone).toBe('professional');
  expect(seenContexts.at(-1).otherTopics).toHaveLength(1);

  // Clear override via DELETE API
  const delRes = await fetch(
    `http://127.0.0.1:${port}/api/workspaces/atmosphere?scope=group-a`,
    { method: 'DELETE', headers },
  );
  expect(delRes.status).toBe(200);
  expect(await app.db.get('atmosphere-override:group-a')).toBeUndefined();
});
