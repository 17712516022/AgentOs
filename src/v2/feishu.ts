import { createHash } from 'node:crypto';
import * as Lark from '@larksuiteoapi/node-sdk';
import type { Topics, TopicTransport } from './topic.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, trace() {} };
const unique = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

type Reply = (anchor: string, content: string, key: string, kind?: 'text' | 'interactive', inThread?: boolean) => Promise<void>;

export function feishuEvents(channel: string, botOpenId: string | undefined, topics: Topics, reply: Reply, closed: () => boolean) {
  return new Lark.EventDispatcher({ logger: silent }).register({
    'im.message.receive_v1': async ({ sender, message }) => {
      if (closed() || sender?.sender_type !== 'user' || !sender.sender_id?.open_id || message?.message_type !== 'text') return;
      if (!message.message_id || !message.chat_id || typeof message.content !== 'string' || message.content.length > 48 * 1024) return;
      let text: unknown;
      try { text = JSON.parse(message.content).text; } catch { return; }
      if (typeof text !== 'string') return;
      const direct = message.chat_type === 'p2p';
      const mention = botOpenId ? message.mentions?.find((item) => item.id?.open_id === botOpenId) : undefined;
      const mentionKeys = (message.mentions ?? [])
        .map((item) => item.key)
        .filter((key): key is string => Boolean(key));
      const prompt = mentionKeys.reduce((value, key) => value.replaceAll(key, ''), text).trim();
      const resolvedThreadId = direct ? 'p2p' : message.thread_id || message.root_id;
      if (process.env.FEISHU_DEBUG === '1') {
        console.log('[feishu]', JSON.stringify({
          chatType: message.chat_type, chatId: message.chat_id,
          threadId: message.thread_id, rootId: message.root_id, resolvedThreadId,
          messageType: message.message_type, botOpenId,
          mentions: message.mentions?.map((item) => ({ key: item.key, openId: item.id?.open_id })),
          prompt,
        }));
      }
      if (!prompt || (!direct && !mention && !prompt.startsWith('/'))) return;
      const actorId = sender.sender_id.open_id;
      const chatId = message.chat_id;
      const inThread = !direct;
      const bind = /^\/bind(?:\s+(\S+))?$/.exec(prompt);
      if (bind) {
        if (!resolvedThreadId) {
          await reply(message.message_id, JSON.stringify({ text: '请在群里的话题中发送 /bind 任务ID。' }),
            'bind:' + channel + ':' + message.message_id, 'text', inThread);
          return;
        }
        if (!bind[1]) {
          await reply(message.message_id, JSON.stringify({ text: '用法：/bind 任务ID' }),
            'bind:' + channel + ':' + message.message_id, 'text', inThread);
          return;
        }
        const result = topics.bindFromMessage({
          channel, chatId, threadId: resolvedThreadId, actorId, taskId: bind[1], messageId: message.message_id,
        });
        const text = result.ok
          ? '已绑定此' + (direct ? '私聊' : '话题') + '到任务「' + result.taskTitle + '」。后续可直接在这里发送要求，或用 /status 查看状态。'
          : result.error;
        await reply(message.message_id, JSON.stringify({ text }), 'bind:' + channel + ':' + message.message_id, 'text', inThread);
        return;
      }
      // Private chat has no Feishu thread; use the synthetic topic "p2p".
      const ids = direct ? ['p2p'] : [...new Set([message.thread_id, message.root_id, message.message_id].filter((id): id is string => Boolean(id)))];
      const scoped = ids.filter((threadId) => topics.matchesMessage({ channel, chatId, threadId, actorId, messageId: message.message_id }));
      if (scoped.length !== 1) {
        topics.auditTopicDenied(channel, chatId, ids, 'topic_message');
        return;
      }
      const result = topics.receive({ channel, chatId, threadId: scoped[0], actorId, text: prompt, messageId: message.message_id });
      if (!result) return;
      const key = 'inbound:' + channel + ':' + message.message_id;
      if (prompt === '/status') {
        const card = { elements: [
          { tag: 'div', text: { tag: 'plain_text', content: result.text } },
          { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '刷新状态' },
            value: { operation: 'status', chatId, threadId: scoped[0] } }] },
        ] };
        await reply(message.message_id, JSON.stringify(card), key, 'interactive', inThread);
      } else await reply(message.message_id, JSON.stringify({ text: result.text }), key, 'text', inThread);
    },
    'card.action.trigger': async (event: Lark.RawCardActionEvent) => {
      const value = event?.action?.value as { operation?: unknown; chatId?: unknown; threadId?: unknown } | undefined;
      if (closed() || !value || value.operation !== 'status' || typeof value.chatId !== 'string' || typeof value.threadId !== 'string') return;
      const actor = event?.operator?.open_id;
      if (!actor || (event?.context?.open_chat_id ?? event?.open_chat_id) !== value.chatId) return;
      const text = topics.status({ channel, chatId: value.chatId, threadId: value.threadId, actorId: actor });
      if (text) return { toast: { type: 'info', content: text } };
      topics.auditTopicDenied(channel, value.chatId, [value.threadId], 'status_card');
    },
  });
}

export interface FeishuConnection {
  state(): string;
  close(): void;
  transport: TopicTransport;
}

export type FeishuConnector = (entry: {
  id: string; appId: string; appSecret: string; botOpenId?: string;
}, topics: Topics, signal: AbortSignal) => FeishuConnection;

export const connectFeishu: FeishuConnector = (entry, topics, signal) => {
  const { id, appId, appSecret, botOpenId } = entry;
  Lark.defaultHttpInstance.defaults.timeout = 8_000;
  const client = new Lark.Client({ appId, appSecret, logger: silent });
  const socket = new Lark.WSClient({ appId, appSecret, logger: silent, handshakeTimeoutMs: 5000 });
  const assertConnected = () => {
    if (signal.aborted || socket.getConnectionStatus().state !== 'connected') throw new Error('Feishu offline');
  };
  async function reply(anchor: string, content: string, key: string, kind = 'text', inThread = true) {
    assertConnected();
    const response = await client.im.v1.message.reply({
      path: { message_id: anchor },
      data: { msg_type: kind, content, reply_in_thread: inThread, uuid: unique(key) },
    });
    if (response.code || !response.data?.message_id) throw new Error('Feishu rejected delivery');
  }
  const transport: TopicTransport = {
    async send(anchor, text, key, scope) {
      assertConnected();
      const response = await client.im.v1.message.get({ path: { message_id: anchor } });
      const message = response.data?.items?.[0];
      const p2p = scope.threadId === 'p2p';
      const sameThread = p2p || [message?.thread_id, message?.root_id, message?.message_id].includes(scope.threadId);
      if (response.code || !message || message.chat_id !== scope.chatId || !sameThread) {
        throw new Error('Feishu message does not match the bound topic');
      }
      await reply(anchor, JSON.stringify({ text }), key, 'text', !p2p);
    },
  };
  const events = feishuEvents(id, botOpenId, topics, reply, () => signal.aborted);
  void socket.start({ eventDispatcher: events }).catch(() => {});
  return { state: () => socket.getConnectionStatus().state, transport, close: () => socket.close({ force: true }) };
};
