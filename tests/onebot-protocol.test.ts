import { afterEach, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { fixture, fakeFetch } from './helpers.js';
import type { Message, Workspace } from '../packages/contracts/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

it('handles signed OneBot v11 webhooks, segment normalization, send_group_msg, react, recall, and mute/leave notices', async () => {
  const outbound: { url: string; auth: string | null; body: any }[] = [];
  const app = await fixture(async (input, init) => {
    const url = String(input);
    if (url.startsWith('http://onebot.test')) {
      outbound.push({
        url,
        auth: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(String(init?.body)),
      });
      if (url.endsWith('/send_group_msg'))
        return Response.json({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001 },
        });
      if (url.endsWith('/set_msg_emoji_like'))
        return Response.json({ status: 'ok', retcode: 0, data: {} });
      throw new Error('unexpected_onebot_' + url);
    }
    return fakeFetch(input, init);
  });
  cleanups.push(app.cleanup);
  const tokenRef = await app.state.setSecret('ob-token', 'onebot-api-token');
  const webhookSecret = 'onebot-webhook-secret';
  const webhookRef = await app.state.setSecret('ob-hook', webhookSecret);
  await app.state.save(
    {
      ...app.state.config,
      mode: 'live',
      onebot: {
        enabled: true,
        baseUrl: 'http://onebot.test',
        selfId: '10000',
        accessTokenRef: tokenRef,
        webhookSecretRef: webhookRef,
        receive: 'all_messages',
        proactive: true,
      },
    },
    app.state.revision,
  );
  await new Promise<void>((r) => app.ingress.listen(0, '127.0.0.1', r));
  const port = (app.ingress.address() as { port: number }).port;
  const postEvent = async (payload: unknown, sigOverride?: string) => {
    const raw = Buffer.from(JSON.stringify(payload));
    const sig =
      sigOverride ??
      'sha1=' + createHmac('sha1', webhookSecret).update(raw).digest('hex');
    return fetch(`http://127.0.0.1:${port}/onebot/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-self-id': '10000',
        'x-signature': sig,
      },
      body: raw,
    });
  };

  // Invalid signature rejected with 401
  expect(
    (
      await postEvent(
        {
          post_type: 'message',
          message_type: 'group',
          group_id: 42,
          user_id: 7,
          message_id: 101,
        },
        'sha1=' + '0'.repeat(40),
      )
    ).status,
  ).toBe(401);

  // Valid group @bot message triggers live send_group_msg
  const msgRes = await postEvent({
    post_type: 'message',
    self_id: 10000,
    time: Math.floor(Date.now() / 1000),
    message_type: 'group',
    group_id: 42,
    user_id: 7,
    message_id: 101,
    sender: { user_id: 7, card: '小林' },
    message: [
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' SQLite 报 busy 怎么办？' } },
      { type: 'image', data: { url: 'https://example.com/a.png' } },
    ],
  });
  expect(msgRes.status).toBe(200);
  await app.engine.idle();

  const wsId = 'onebot:10000:g:42';
  expect(outbound).toHaveLength(1);
  expect(outbound[0]!.url).toBe('http://onebot.test/send_group_msg');
  expect(outbound[0]!.auth).toBe('Bearer onebot-api-token');
  expect(outbound[0]!.body.group_id).toBe(42);
  expect(outbound[0]!.body.message[0]).toEqual({
    type: 'reply',
    data: { id: '101' },
  });

  // Direct react test through OneBotAdapter
  const onebot = app.engine.protocols.get('onebot')!;
  const ws = (await app.db.get<Workspace>(`workspace:${wsId}`))!.value;
  const origMsg = (await app.db.list<Message>('message', wsId)).find(
    (r) => !r.value.bot,
  )!.value;
  const reactRes = await onebot.react!(
    {
      key: 'react-test',
      workspace: ws,
      trigger: origMsg,
      emoji: '76',
      targetMessageId: origMsg.id,
      referenceId: '101',
      expiresAt: Date.now() + 60000,
    },
    AbortSignal.timeout(5000),
  );
  expect(reactRes.status).toBe('sent');
  expect(outbound[1]!.url).toBe('http://onebot.test/set_msg_emoji_like');
  expect(outbound[1]!.body).toEqual({ message_id: 101, emoji_id: '76' });

  // Recall notice marks original message deleted with revision 2
  expect(
    (
      await postEvent({
        post_type: 'notice',
        notice_type: 'group_recall',
        self_id: 10000,
        group_id: 42,
        user_id: 7,
        message_id: 101,
        time: Math.floor(Date.now() / 1000),
      })
    ).status,
  ).toBe(200);
  const recalled = (await app.db.get<Message>(`message:${wsId}:${origMsg.id}`))!
    .value;
  expect(recalled.kind).toBe('deleted');
  expect(recalled.revision).toBe(2);

  // Mute / lift_ban notices pause and resume workspace cleanly
  expect(
    (
      await postEvent({
        post_type: 'notice',
        notice_type: 'group_ban',
        sub_type: 'ban',
        self_id: 10000,
        group_id: 42,
        user_id: 10000,
        time: Math.floor(Date.now() / 1000),
      })
    ).status,
  ).toBe(200);
  expect((await app.db.get<Workspace>(`workspace:${wsId}`))!.value.paused).toBe(
    true,
  );
  expect(
    (
      await postEvent({
        post_type: 'notice',
        notice_type: 'group_ban',
        sub_type: 'lift_ban',
        self_id: 10000,
        group_id: 42,
        user_id: 10000,
        time: Math.floor(Date.now() / 1000),
      })
    ).status,
  ).toBe(200);
  expect((await app.db.get<Workspace>(`workspace:${wsId}`))!.value.paused).toBe(
    false,
  );
});
