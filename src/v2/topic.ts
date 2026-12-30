import { createHash, randomUUID } from 'node:crypto';
import type { StorageDatabase } from '../storage/database.js';
import { CoreError } from './errors.js';
import type { Workbench } from './core.js';

export interface TopicBinding {
  channel: string; chatId: string; threadId: string; actorId: string; taskId: string;
  anchorMessageId?: string; notify?: boolean; legacyRecordId?: string; expectedRevision?: string | null;
}
export interface TopicMessage {
  channel: string; chatId: string; threadId: string; actorId: string; messageId: string;
  text: string;
}
type TopicRow = {
  channel: string; chat_id: string; thread_id: string; actor_id: string; task_id: string;
  anchor_message_id: string | null; notify: number; legacy_record_id: string | null;
  legacy_session_json: string | null; updated_at: number; next_fresh: number; binding_id: string;
};
type Delivery = {
  event_seq: number; channel: string; chat_id: string; thread_id: string; actor_id: string;
  anchor_message_id: string; binding_id: string; task_id: string; text: string; expires_at: number; attempt: number;
};
export interface TopicTransport {
  send(anchorMessageId: string, text: string, dedupeId: string, scope: { chatId: string; threadId: string }): Promise<void>;
}

const status: Record<string, string> = {
  draft: '等待确认方案', queued: '已排队', running: '执行中', waiting_approval: '等待写入审批',
  review_required: '成果待验收', completed: '已验收', failed: '执行失败', cancelled: '已停止', blocked: '需要处理',
  reviewing: '审查中',
};
const roleLabels: Record<string, string> = {
  developer: '开发', product: '产品 · 只读', reviewer: '审查 · 只读',
};
type RunSnapshot = { id?: string; label?: string; model?: string; agent?: { name?: string; role?: string } };

const noticeText: Record<string, string> = {
  'task.review_required': '此话题绑定的任务已有成果待验收，请回本机工作台查看。',
  'task.completed': '此话题绑定的任务已验收。',
  'run.failed': '此话题绑定的任务执行失败，请回本机工作台查看。',
  'run.interrupted': '此话题绑定的任务中断，请回本机工作台核对。',
  'approval.requested': '此话题绑定的任务有写入审批，请在本机工作台核对和处理。',
  'review.returned': '此话题绑定的任务已有审查意见，请回本机工作台查看。',
  'team.plan_ready': '团队任务已生成方案，请在本机工作台确认方案。',
  'team.review_passed': '团队审查已通过，等待在本机工作台验收。',
  'team.rework_requested': '团队审查提出返工，已自动重新排队。',
  'team.blocked': '团队任务需要处理，请在本机工作台查看原因。',
  'team.completed': '团队任务已完成验收。',
};

function revision(row: object) {
  return createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

export class Topics {
  private readonly transports = new Map<string, TopicTransport>();
  private timer?: NodeJS.Timeout;
  private worker: Promise<void> | null = null;

  constructor(private readonly storage: StorageDatabase, private readonly workbench: Workbench, private readonly now = Date.now) {
    // A crash may have occurred after the provider accepted but before storage recorded it.
    if (!workbench.inspection) this.storage.db.prepare("UPDATE m4_deliveries SET state='pending' WHERE state='sending'").run();
  }

  setTransport(channel: string, transport?: TopicTransport) {
    if (transport) this.transports.set(channel, transport);
    else this.transports.delete(channel);
  }

  list() {
    const rows = this.storage.db.prepare(`
      SELECT b.*, t.title AS task_title FROM m4_topics b JOIN tasks t ON t.id=b.task_id
      ORDER BY b.updated_at DESC, b.channel, b.chat_id, b.thread_id LIMIT 200
    `).all() as unknown as (TopicRow & { task_title: string })[];
    return rows.map(({ task_title, ...row }) => ({ ...row, revision: revision(row), task_title }));
  }

  candidates() {
    return this.storage.db.prepare(`
      SELECT id, json_extract(payload_json,'$.botId') AS botId, json_extract(payload_json,'$.chatId') AS chatId,
        json_extract(payload_json,'$.threadId') AS threadId, json_extract(payload_json,'$.cliId') AS runtimeId,
        json_extract(payload_json,'$.cliSessionId') AS nativeSessionId
      FROM legacy_records WHERE kind='session' ORDER BY source_id, id LIMIT 200
    `).all();
  }

  bind(input: TopicBinding) {
    this.assertRevision(input.channel, input.chatId, input.threadId, input.expectedRevision);
    this.workbench.topicTemplate(input.taskId);
    if (input.notify && !input.anchorMessageId) throw new CoreError(422, '启用通知需要同一话题的消息 ID');
    let archived: string | null = null;
    if (input.legacyRecordId) {
      const source = this.storage.db.prepare("SELECT payload_json FROM legacy_records WHERE id=? AND kind='session'")
        .get(input.legacyRecordId);
      if (!source) throw new CoreError(404, '找不到旧会话候选');
      const old = JSON.parse(String(source.payload_json));
      if (old.botId !== input.channel || old.chatId !== input.chatId || old.threadId !== input.threadId) {
        throw new CoreError(422, '绑定与旧版 Bot、群及话题记录不一致');
      }
      archived = JSON.stringify({ runtimeId: old.cliId, nativeSessionId: old.cliSessionId ?? null, workspace: old.workspaceDir ?? null });
    }
    this.storage.transaction(() => {
      const db = this.storage.db;
      const scope = [input.channel, input.chatId, input.threadId] as const;
      const previous = this.binding(input);
      const watermark = this.workbench.eventCursor();
      db.prepare(`
        INSERT INTO m4_topics (channel, chat_id, thread_id, actor_id, task_id, anchor_message_id, notify,
          legacy_record_id, legacy_session_json, updated_at, binding_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel, chat_id, thread_id) DO UPDATE SET actor_id=excluded.actor_id,
          task_id=excluded.task_id, anchor_message_id=excluded.anchor_message_id, notify=excluded.notify,
          legacy_record_id=excluded.legacy_record_id, legacy_session_json=excluded.legacy_session_json,
          updated_at=excluded.updated_at, binding_id=excluded.binding_id, next_fresh=0
      `).run(...scope, input.actorId, input.taskId, input.anchorMessageId ?? null,
        input.notify ? 1 : 0, input.legacyRecordId ?? null, archived, this.now(), randomUUID());
      if (previous?.task_id === input.taskId) {
        db.prepare('UPDATE m4_topic_tasks SET after_seq=? WHERE channel=? AND chat_id=? AND thread_id=?').run(watermark, ...scope);
      } else {
        db.prepare('DELETE FROM m4_topic_tasks WHERE channel=? AND chat_id=? AND thread_id=?').run(...scope);
      }
      this.trackTask(input, input.taskId, watermark);
    });
    return { taskId: input.taskId, historical: Boolean(archived) };
  }

  bindFromMessage(input: {
    channel: string; chatId: string; threadId: string; actorId: string; taskId: string; messageId: string;
  }): { ok: true; taskTitle: string } | { ok: false; error: string } {
    const owner = (process.env.FEISHU_OWNER_OPEN_ID ?? '').trim();
    if (!owner) {
      return { ok: false, error: '首次绑定需要确认身份。你的 open_id 是 ' + input.actorId +
        '。把 FEISHU_OWNER_OPEN_ID=' + input.actorId + ' 加入 .env，重启 Agent OS，再发送 /bind ' + input.taskId + '。' };
    }
    if (owner !== input.actorId) return { ok: false, error: '只有所有者可以绑定话题。' };
    const taskId = input.taskId.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId)) {
      return { ok: false, error: '任务 ID 格式不正确。请在任务详情里复制“任务 ID”。' };
    }
    try {
      this.bind({
        channel: input.channel, chatId: input.chatId, threadId: input.threadId,
        actorId: input.actorId, taskId, anchorMessageId: input.messageId, notify: true,
      });
      const task = this.workbench.detail(taskId).task;
      return { ok: true, taskTitle: task.title };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '绑定失败' };
    }
  }

  private assertRevision(channel: string, chatId: string, threadId: string, expected?: string | null) {
    if (expected === undefined) return;
    const current = this.storage.db.prepare('SELECT * FROM m4_topics WHERE channel=? AND chat_id=? AND thread_id=?')
      .get(channel, chatId, threadId);
    if ((current ? revision(current) : null) !== expected) {
      throw new CoreError(409, '话题绑定已变化，请刷新后重新核对');
    }
  }

  unbind(channel: string, chatId: string, threadId: string, expectedRevision?: string) {
    this.assertRevision(channel, chatId, threadId, expectedRevision);
    const count = this.storage.db.prepare('DELETE FROM m4_topics WHERE channel=? AND chat_id=? AND thread_id=?')
      .run(channel, chatId, threadId).changes;
    return { removed: Boolean(count) };
  }

  private runConfig(query: { runId?: string; taskId?: string }): { attempt: number; config: RunSnapshot } | undefined {
    try {
      const row = query.runId
        ? this.storage.db.prepare('SELECT attempt_no, config_snapshot_json FROM task_runs WHERE id=?').get(query.runId)
        : query.taskId
          ? this.storage.db.prepare(`SELECT attempt_no, config_snapshot_json FROM task_runs
              WHERE task_id=? ORDER BY attempt_no DESC, rowid DESC LIMIT 1`).get(query.taskId)
          : undefined;
      if (!row) return undefined;
      const config = JSON.parse(String(row.config_snapshot_json)) as RunSnapshot;
      return { attempt: Number(row.attempt_no), config };
    } catch {
      return undefined;
    }
  }

  private engineLabel(config: RunSnapshot): string {
    const name = config.label ?? config.id ?? '执行器';
    const model = config.model ? ' · ' + config.model : '';
    const role = config.agent?.role ? roleLabels[config.agent.role] ?? config.agent.role : undefined;
    const agent = config.agent?.name ? '（' + [role, config.agent.name].filter(Boolean).join(' Agent：') + '）' : '';
    return name + model + agent;
  }

  private progressText(taskId: string): string {
    const run = this.runConfig({ taskId });
    return run ? this.engineLabel(run.config) : '';
  }

  status(message: Omit<TopicMessage, 'messageId' | 'text'>) {
    const bound = this.binding(message);
    if (!bound) return undefined;
    const { state, blocking, agentPaused, teamStage } = this.workbench.topicStatus(bound.task_id);
    const showing = state === 'review_required' && teamStage === 'reviewing' ? 'reviewing' : state;
    const engine = this.progressText(bound.task_id);
    const detail = '此话题绑定的任务' + (status[showing] ?? '状态已更新') +
      (engine ? '（' + engine + '）' : '') + '。任务 ID ' + bound.task_id + '。';
    if (agentPaused) return detail + '等待在本机工作台重新启用 Agent。';
    return blocking ? detail + '前序任务' + (status[blocking.state] ?? '尚未完成') + '，任务 ID ' + blocking.id + '。' : detail;
  }

  private recorded(message: Omit<TopicMessage, 'text'>) {
    return this.storage.db.prepare(`
      SELECT response, closed_topic FROM m4_inbox WHERE channel=? AND message_id=?
        AND chat_id=? AND thread_id=? AND actor_id=?
    `).get(message.channel, message.messageId, message.chatId, message.threadId, message.actorId);
  }

  matchesMessage(message: Omit<TopicMessage, 'text'>) {
    return Boolean(this.binding(message) || this.recorded(message)?.closed_topic);
  }

  auditTopicDenied(channel: string, chatId: string, threadIds: string[], operation: 'topic_message' | 'status_card') {
    const known = this.storage.db.prepare('SELECT 1 FROM m4_topics WHERE channel=? AND chat_id=? AND thread_id=?');
    if (threadIds.some((threadId) => known.get(channel, chatId, threadId))) {
      this.workbench.audit.denied('feishu', operation, 'topic_scope');
    }
  }

  private trackTask(scope: Pick<TopicMessage, 'channel' | 'chatId' | 'threadId'>, taskId: string, after = this.workbench.eventCursor()) {
    this.storage.db.prepare('INSERT OR IGNORE INTO m4_topic_tasks VALUES (?, ?, ?, ?, ?)')
      .run(scope.channel, scope.chatId, scope.threadId, taskId, after);
  }

  receive(message: TopicMessage) {
    if (this.workbench.inspection || !message.messageId || !message.actorId || !message.chatId || !message.threadId) return;
    let agentDenied = false;
    let deferred: { command: 'accept' | 'rework'; taskId: string; title: string; version: number; feedback: string } | undefined;
    const reply = this.storage.transaction(() => {
      const bound = this.binding(message);
      const previous = this.recorded(message);
      if (previous && (bound || previous.closed_topic)) return { text: String(previous.response), duplicate: true };
      if (!bound || this.storage.db.prepare('SELECT 1 FROM m4_inbox WHERE channel=? AND message_id=?')
        .get(message.channel, message.messageId)) return;
      let taskId: string | null = bound.task_id;
      let text: string;
      const input = message.text.trim();
      const command = /^\/(status|accept|rework|help|team|new|resume|claude|codex|compact|cd|close|schedules|schedule)(?:\s+([\s\S]*))?$/.exec(input);
      if (command?.[1] === 'close') {
        this.unbind(message.channel, message.chatId, message.threadId);
        text = '此话题已解绑，已有执行不受影响。';
      } else if (command?.[1] === 'status') {
        text = this.status(message)!;
      } else if (command?.[1] === 'accept' || command?.[1] === 'rework') {
        const task = this.workbench.detail(bound.task_id).task;
        const feedback = command[2]?.trim() ?? '';
        if (command[1] === 'accept' && task.state !== 'review_required') {
          text = '未验收：任务当前' + (status[task.state] ?? '状态未知') + '。';
        } else if (command[1] === 'accept' && !this.workbench.taskActions(task.id).accept) {
          text = '未验收：团队任务仍在审查中，审查通过后才能验收。';
        } else if (command[1] === 'rework' && !feedback) {
          text = '用法：/rework 返工要求';
        } else if (command[1] === 'rework' && feedback.length > 8_000) {
          text = '返工要求超过长度上限，请拆分后再试。';
        } else {
          deferred = { command: command[1] as 'accept' | 'rework', taskId: task.id, title: task.title,
            version: task.version, feedback };
          text = '';
        }
      } else if (command?.[1] === 'team') {
        text = '本机团队包含产品、开发和只读审查角色。在工作台办理方案确认、写入审批和成果验收。';
      } else if (command?.[1] === 'help') {
        text = '可用：/status、/accept、/rework <意见>、/resume [要求]、/new [要求]、/codex <要求>、/claude <要求>、/close、/schedules。发送普通文本会作为此会话的下一项任务。';
      } else if ((command?.[1] === 'new' || command?.[1] === 'resume') && !command[2]?.trim()) {
        const fresh = command[1] === 'new';
        this.storage.db.prepare('UPDATE m4_topics SET next_fresh=? WHERE channel=? AND chat_id=? AND thread_id=?')
          .run(fresh ? 1 : 0, message.channel, message.chatId, message.threadId);
        text = fresh ? '下一条工作要求将使用新会话。' : '下一条工作要求将沿用此话题绑定的会话。';
      } else if (command?.[1] === 'compact' || command?.[1] === 'cd') {
        text = '此入口不压缩原生会话或切换工作目录。请在本机工作台选择已授权项目或开启新上下文。';
      } else if (command?.[1] === 'schedules' || command?.[1] === 'schedule') {
        const project = this.workbench.detail(bound.task_id).task.project_id;
        const plans = this.workbench.schedules().filter((item) => item.project_id === project);
        text = '当前项目有 ' + plans.filter((item) => item.state === 'active').length + ' 项启用计划。请在本机工作台管理。';
      } else {
        const prompt = command ? command[2]?.trim() ?? '' : input;
        const runtime = command && ['codex','claude'].includes(command[1]) ? command[1] : undefined;
        if (!prompt || input.startsWith('/') && !command) text = '请使用 /help 查看支持的命令并填写工作要求。';
        else if (prompt.length > 8000) text = '要求超过长度上限，请拆分后再试。';
        else {
          try {
            const fresh = command?.[1] === 'new' || Boolean(runtime) || (command?.[1] !== 'resume' && bound.next_fresh === 1);
            const created = this.workbench.enqueueFollowUp(bound.task_id, prompt,
              'feishu:' + message.channel + ':' + message.messageId, fresh, runtime);
            this.storage.db.prepare('UPDATE m4_topics SET task_id=?, updated_at=?, next_fresh=0 WHERE channel=? AND chat_id=? AND thread_id=?')
              .run(created, this.now(), message.channel, message.chatId, message.threadId);
            this.trackTask(message, created);
            taskId = created;
            const detail = this.workbench.detail(created);
            const engine = this.progressText(created);
            const approval = Boolean(this.storage.db.prepare(
              'SELECT 1 FROM m3_task_policy WHERE task_id=? AND approval_required=1',
            ).get(created));
            const busy = Boolean(this.storage.db.prepare(`SELECT 1 FROM task_runs
              WHERE session_id=? AND task_id<>? AND state IN ('starting','running','waiting_approval')`)
              .get(detail.task.session_id, created));
            const steps = approval
              ? '读取选定文件 → 隔离副本生成改动 → 写入前等你审批 → 等你验收'
              : '读取选定文件 → 隔离副本生成改动 → 本地校验 → 等你验收';
            const paths = detail.paths as string[];
            const scope = paths.slice(0, 5).join('、') + (paths.length > 5 ? ' 等 ' + paths.length + ' 个文件' : '');
            text = '已收到，任务已排队。\n' +
              '执行引擎：' + (engine || '默认执行器') + '\n' +
              '改动范围：' + scope + '\n' +
              '处理方式：' + steps + '\n' +
              '当前进度：已排队' + (busy ? '，前面的 Run 结束后开始' : '，空闲时立即开始') + '。\n' +
              '任务 ID ' + created;
          } catch (error) {
            if (!(error instanceof CoreError)) throw error;
            agentDenied = error.denial === 'agent_scope';
            text = '未提交：' + error.message;
          }
        }
      }
      this.storage.db.prepare('INSERT INTO m4_inbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(message.channel, message.messageId, message.chatId, message.threadId, message.actorId,
          command?.[1] === 'close' ? 1 : 0, taskId, text, this.now());
      return { text, duplicate: false };
    });
    if (agentDenied) this.workbench.audit.denied('feishu', 'topic_message', 'agent_scope');
    if (deferred && reply && !reply.duplicate) {
      let text: string;
      try {
        this.workbench.action(deferred.taskId, deferred.command, deferred.version, deferred.feedback);
        text = deferred.command === 'accept'
          ? '已验收「' + deferred.title + '」。任务 ID ' + deferred.taskId + '。'
          : '已返工，任务已重新排队。任务 ID ' + deferred.taskId + '。';
      } catch (error) {
        text = '未处理：' + (error instanceof Error ? error.message : '操作失败');
      }
      this.storage.db.prepare('UPDATE m4_inbox SET response=? WHERE channel=? AND message_id=?')
        .run(text, message.channel, message.messageId);
      reply.text = text;
    }
    this.workbench.kick();
    return reply;
  }

  private binding(message: Pick<TopicMessage, 'channel' | 'chatId' | 'threadId' | 'actorId'>) {
    return this.storage.db.prepare('SELECT * FROM m4_topics WHERE channel=? AND chat_id=? AND thread_id=? AND actor_id=?')
      .get(message.channel, message.chatId, message.threadId, message.actorId) as TopicRow | undefined;
  }

  start() {
    if (this.workbench.inspection || this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 1000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.worker?.catch(() => {});
  }

  tick() {
    if (this.workbench.inspection) return Promise.resolve();
    if (!this.worker) this.worker = this.deliver().finally(() => { this.worker = null; });
    return this.worker;
  }

  private notice(type: string, taskId: string | null, runId: string | null): string | undefined {
    if (type === 'run.started' && runId) {
      const run = this.runConfig({ runId });
      if (run) return '开始执行：' + this.engineLabel(run.config) + '，第 ' + run.attempt + ' 次尝试。';
    }
    return noticeText[type];
  }

  private async deliver() {
    const { db } = this.storage;
    const now = this.now();
    this.storage.transaction(() => {
      const cursor = Number(db.prepare('SELECT seq FROM m4_delivery_cursor WHERE id=1').get()!.seq);
      const events = db.prepare('SELECT seq,type,task_id,run_id,occurred_at FROM events WHERE seq>? ORDER BY seq LIMIT 250').all(cursor);
      for (const event of events) {
        const notification = this.notice(String(event.type),
          event.task_id === null ? null : String(event.task_id),
          event.run_id === null ? null : String(event.run_id));
        if (!notification || event.task_id === null) continue;
        if (!this.workbench.shouldNotify(String(event.type), String(event.task_id))) continue;
        let expiry = Number(event.occurred_at) + 24 * 60 * 60_000;
        if (event.type === 'approval.requested') {
          const approval = db.prepare("SELECT expires_at FROM m3_approvals WHERE run_id=? AND state='pending'").get(event.run_id);
          if (!approval) continue;
          expiry = Math.min(expiry, Number(approval.expires_at));
        }
        db.prepare(`
          INSERT OR IGNORE INTO m4_deliveries (event_seq,channel,chat_id,thread_id,actor_id,anchor_message_id,binding_id,
            task_id,text,next_at,expires_at,state)
          SELECT ?,b.channel,b.chat_id,b.thread_id,b.actor_id,b.anchor_message_id,b.binding_id,l.task_id,?,?,?,'pending'
          FROM m4_topic_tasks l JOIN m4_topics b USING(channel,chat_id,thread_id)
          WHERE l.task_id=? AND b.notify=1 AND b.anchor_message_id IS NOT NULL AND l.after_seq<?
        `).run(event.seq, notification + ' 任务 ID ' + event.task_id + '。', now, expiry, event.task_id, event.seq);
      }
      if (events.length) db.prepare('UPDATE m4_delivery_cursor SET seq=? WHERE id=1').run(events.at(-1)!.seq);
      db.prepare("UPDATE m4_deliveries SET state='expired' WHERE state='pending' AND expires_at<=?").run(now);
    });
    for (const [channel, transport] of [...this.transports]) {
      const items = db.prepare(`
        SELECT * FROM m4_deliveries WHERE channel=? AND state='pending' AND next_at<=?
        ORDER BY event_seq LIMIT 8
      `).all(channel, now) as unknown as Delivery[];
      for (const item of items) {
        if (this.transports.get(channel) !== transport) break;
        const identity = [item.event_seq, item.channel, item.chat_id, item.thread_id] as const;
        const update = (state: string, attempt: number, next: number) => db.prepare(`
          UPDATE m4_deliveries SET state=?,attempt=?,next_at=? WHERE event_seq=? AND channel=? AND chat_id=? AND thread_id=?
        `).run(state, attempt, next, ...identity);
        const active = db.prepare(`
          SELECT 1 FROM m4_topics b JOIN m4_topic_tasks l USING(channel,chat_id,thread_id)
          WHERE b.channel=? AND b.chat_id=? AND b.thread_id=? AND b.actor_id=?
          AND b.binding_id=? AND l.task_id=? AND b.anchor_message_id=? AND b.notify=1
        `).get(item.channel, item.chat_id, item.thread_id, item.actor_id, item.binding_id, item.task_id, item.anchor_message_id);
        const event = db.prepare('SELECT type,run_id FROM events WHERE seq=?').get(item.event_seq);
        const pending = event?.type !== 'approval.requested' ||
          db.prepare("SELECT 1 FROM m3_approvals WHERE run_id=? AND state='pending' AND expires_at>?")
            .get(event.run_id, this.now());
        if (!active || !pending || item.expires_at <= this.now()) { update('expired', item.attempt, now); continue; }
        const nextAttempt = item.attempt + 1;
        update('sending', nextAttempt, now);
        try {
          await transport.send(item.anchor_message_id, item.text, identity.join(':'),
            { chatId: item.chat_id, threadId: item.thread_id });
          update('sent', nextAttempt, now);
        } catch {
          if (this.transports.get(channel) !== transport) {
            update('pending', item.attempt, this.now());
            break;
          }
          update(nextAttempt >= 5 ? 'failed' : 'pending', nextAttempt, this.now() + [5000,30000,120000,600000][Math.min(nextAttempt - 1,3)]);
        }
      }
    }
  }
}
