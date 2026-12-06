import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type {
  Delivery,
  Message,
  ProtocolAdapter,
  ReactAction,
  SendAction,
  Workspace,
  WorkspaceEvent,
} from '../../../packages/contracts/src/index.js';
import { State, hash } from '../../../packages/core/src/state.js';
import { limitedJson } from '../../../packages/ai-runtime/src/index.js';

export function verifyOneBot(
  secret: string,
  body: Buffer,
  signatureHeader: string,
) {
  if (!secret) return true;
  if (!signatureHeader.startsWith('sha1=')) return false;
  const provided = signatureHeader.slice(5).trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(provided)) return false;
  const expected = createHmac('sha1', secret).update(body).digest('hex');
  return timingSafeEqual(
    Buffer.from(provided, 'hex'),
    Buffer.from(expected, 'hex'),
  );
}

const segmentSchema = z.object({
  type: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
});

const oneBotEnvelope = z
  .object({
    post_type: z.string(),
    self_id: z.union([z.string(), z.number()]).optional(),
    time: z.number().optional(),
    message_type: z.enum(['group', 'private']).optional(),
    notice_type: z.string().optional(),
    sub_type: z.string().optional(),
    message_id: z.union([z.string(), z.number()]).optional(),
    group_id: z.union([z.string(), z.number()]).optional(),
    user_id: z.union([z.string(), z.number()]).optional(),
    raw_message: z.string().optional(),
    message: z.union([z.string(), z.array(segmentSchema)]).optional(),
    sender: z
      .object({
        user_id: z.union([z.string(), z.number()]).optional(),
        nickname: z.string().optional(),
        card: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

export type OneBotNormalizedEvent =
  | { type: 'message'; message: Message }
  | { type: 'workspace'; event: WorkspaceEvent };

export function normalizeOneBotEvent(
  payload: unknown,
  configuredSelfId: string,
  now = Date.now(),
): OneBotNormalizedEvent | undefined {
  const e = oneBotEnvelope.parse(payload);
  const selfId = String(e.self_id ?? configuredSelfId);
  if (!selfId) throw new Error('onebot_self_id_missing');
  const occurredAt =
    typeof e.time === 'number'
      ? e.time > 1e12
        ? Math.trunc(e.time)
        : Math.trunc(e.time * 1000)
      : now;

  if (e.post_type === 'notice') {
    const groupId = e.group_id !== undefined ? String(e.group_id) : undefined;
    const userId = e.user_id !== undefined ? String(e.user_id) : undefined;
    if (e.notice_type === 'group_recall' || e.notice_type === 'friend_recall') {
      if (e.message_id === undefined) throw new Error('onebot_message_missing');
      const target = groupId ? `g:${groupId}` : userId ? `u:${userId}` : '';
      if (!target) throw new Error('onebot_workspace_missing');
      const ws = `onebot:${selfId}:${target}`;
      const sourceId = String(e.message_id);
      return {
        type: 'message',
        message: {
          id: hash([ws, sourceId]).slice(0, 32),
          sourceId,
          connectionId: 'onebot',
          workspaceId: ws,
          actorId: userId ? hash([ws, userId]).slice(0, 24) : 'unknown',
          actorName: userId ?? 'unknown',
          text: '',
          kind: 'deleted',
          revision: 1,
          occurredAt,
          receivedAt: now,
          bot: userId === selfId,
          direct: !groupId,
          mentions: [],
          attachments: [],
          protocol: {
            groupId,
            userId: groupId ? undefined : userId,
            replyId: sourceId,
            referenceId: sourceId,
          },
        },
      };
    }
    if (groupId && e.notice_type === 'group_ban') {
      if (userId !== selfId && userId !== '0') return;
      return {
        type: 'workspace',
        event: {
          connectionId: 'onebot',
          workspaceId: `onebot:${selfId}:g:${groupId}`,
          kind: e.sub_type === 'lift_ban' ? 'unmuted' : 'muted',
          occurredAt,
          receivedAt: now,
          reason: `onebot_${e.sub_type ?? 'ban'}`,
        },
      };
    }
    if (
      groupId &&
      userId === selfId &&
      (e.notice_type === 'group_decrease' || e.notice_type === 'group_increase')
    ) {
      return {
        type: 'workspace',
        event: {
          connectionId: 'onebot',
          workspaceId: `onebot:${selfId}:g:${groupId}`,
          kind: e.notice_type === 'group_decrease' ? 'removed' : 'added',
          occurredAt,
          receivedAt: now,
          reason: `onebot_${e.notice_type}`,
        },
      };
    }
    return;
  }

  if (e.post_type !== 'message') return;
  const isGroup = e.message_type === 'group';
  const groupId = e.group_id !== undefined ? String(e.group_id) : undefined;
  const userId =
    e.user_id !== undefined
      ? String(e.user_id)
      : e.sender?.user_id !== undefined
        ? String(e.sender.user_id)
        : undefined;
  if (!userId || (isGroup && !groupId) || e.message_id === undefined)
    throw new Error('onebot_invalid_message');
  const ws = `onebot:${selfId}:${isGroup ? 'g:' + groupId : 'u:' + userId}`;
  const sourceId = String(e.message_id);
  const textParts: string[] = [];
  const mentions: string[] = [];
  const attachments: { type: string; url: string }[] = [];
  let replyTo: string | undefined;

  if (Array.isArray(e.message)) {
    for (const seg of e.message) {
      if (seg.type === 'text' && typeof seg.data.text === 'string') {
        textParts.push(seg.data.text);
      } else if (seg.type === 'at' && seg.data.qq !== undefined) {
        const targetQq = String(seg.data.qq);
        mentions.push(
          targetQq === selfId ? 'bot' : hash([ws, targetQq]).slice(0, 24),
        );
      } else if (seg.type === 'reply' && seg.data.id !== undefined) {
        replyTo ??= String(seg.data.id);
      } else if (
        (seg.type === 'image' || seg.type === 'record') &&
        typeof (seg.data.url ?? seg.data.file) === 'string'
      ) {
        const url = String(seg.data.url ?? seg.data.file);
        if (/^https?:\/\//i.test(url))
          attachments.push({
            type: seg.type === 'image' ? 'image' : 'audio',
            url,
          });
      }
    }
  } else {
    const raw =
      typeof e.message === 'string' ? e.message : (e.raw_message ?? '');
    if (raw.includes(`[CQ:at,qq=${selfId}]`)) mentions.push('bot');
    textParts.push(raw.replace(/\[CQ:[^\]]+\]/g, '').trim());
  }

  return {
    type: 'message',
    message: {
      id: hash([ws, sourceId]).slice(0, 32),
      sourceId,
      connectionId: 'onebot',
      workspaceId: ws,
      actorId: userId === selfId ? 'bot' : hash([ws, userId]).slice(0, 24),
      actorName: (e.sender?.card || e.sender?.nickname || userId).slice(0, 120),
      text:
        textParts.join('').trim() || (attachments.length ? '[媒体消息]' : ''),
      kind: 'created',
      revision: 1,
      occurredAt,
      receivedAt: now,
      bot: userId === selfId,
      direct: !isGroup,
      mentions: [...new Set(mentions)],
      replyTo,
      attachments: attachments.slice(0, 10),
      protocol: {
        groupId: isGroup ? groupId : undefined,
        userId: isGroup ? undefined : userId,
        replyId: sourceId,
        referenceId: sourceId,
      },
    },
  };
}

export class OneBotAdapter implements ProtocolAdapter {
  readonly id = 'onebot';
  constructor(
    readonly state: State,
    readonly fetcher: typeof fetch = fetch,
  ) {}
  coverage(workspace: Workspace) {
    return workspace.kind === 'direct'
      ? ('direct_only' as const)
      : this.state.config.onebot.receive;
  }
  async #call(
    path: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const cfg = this.state.config.onebot;
    const token = cfg.accessTokenRef
      ? await this.state.secret(cfg.accessTokenRef)
      : '';
    const response = await this.fetcher(cfg.baseUrl.replace(/\/$/, '') + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false as const,
        status:
          response.status >= 500 ? ('unknown' as const) : ('failed' as const),
        code: `onebot_http_${response.status}`,
      };
    }
    const parsed = z
      .object({
        status: z.string().optional(),
        retcode: z.number().optional(),
        data: z.record(z.string(), z.unknown()).nullable().optional(),
      })
      .parse(await limitedJson(response));
    if (parsed.retcode !== undefined && parsed.retcode !== 0) {
      return {
        ok: false as const,
        status: 'failed' as const,
        code: `onebot_ret_${parsed.retcode}`,
      };
    }
    return { ok: true as const, data: parsed.data ?? {} };
  }
  async send(action: SendAction, signal: AbortSignal): Promise<Delivery> {
    const cfg = this.state.config;
    if (!cfg.onebot.enabled || cfg.disabledPlugins.includes('protocol-onebot'))
      return { status: 'failed', code: 'onebot_disabled' };
    if (Date.now() >= action.expiresAt)
      return { status: 'failed', code: 'reply_expired' };
    if (action.proactive && !cfg.onebot.proactive)
      return { status: 'failed', code: 'proactive_not_authorized' };
    const p = action.trigger.protocol;
    const groupId = p?.groupId;
    const userId = p?.userId;
    if (!groupId && !userId)
      return { status: 'failed', code: 'onebot_target_missing' };
    const segments: { type: string; data: Record<string, string> }[] = [];
    if (action.referenceId)
      segments.push({ type: 'reply', data: { id: action.referenceId } });
    if (action.text)
      segments.push({ type: 'text', data: { text: action.text } });
    if (action.assetId) {
      const asset = await this.state.asset(action.assetId);
      if (!asset) return { status: 'failed', code: 'asset_missing' };
      segments.push({
        type: 'image',
        data: { file: `base64://${asset.data}` },
      });
    }
    try {
      const res = await this.#call(
        groupId ? '/send_group_msg' : '/send_private_msg',
        groupId
          ? {
              group_id: /^\d+$/.test(groupId) ? Number(groupId) : groupId,
              message: segments,
            }
          : {
              user_id: /^\d+$/.test(userId!) ? Number(userId) : userId,
              message: segments,
            },
        signal,
      );
      if (!res.ok) return { status: res.status, code: res.code };
      const msgId = res.data.message_id;
      if (msgId === undefined || msgId === null)
        return { status: 'unknown', code: 'onebot_id_missing' };
      return { status: 'sent', id: String(msgId) };
    } catch {
      return { status: 'unknown', code: 'onebot_delivery_unknown' };
    }
  }
  async react(action: ReactAction, signal: AbortSignal): Promise<Delivery> {
    const cfg = this.state.config;
    if (!cfg.onebot.enabled || cfg.disabledPlugins.includes('protocol-onebot'))
      return { status: 'failed', code: 'onebot_disabled' };
    if (Date.now() >= action.expiresAt)
      return { status: 'failed', code: 'reply_expired' };
    const messageId = action.referenceId ?? action.trigger.sourceId;
    try {
      const res = await this.#call(
        '/set_msg_emoji_like',
        {
          message_id: /^\d+$/.test(messageId) ? Number(messageId) : messageId,
          emoji_id: action.emoji,
        },
        signal,
      );
      if (!res.ok) return { status: res.status, code: res.code };
      return { status: 'sent', id: `react:${messageId}:${action.emoji}` };
    } catch {
      return { status: 'unknown', code: 'onebot_react_unknown' };
    }
  }
}
