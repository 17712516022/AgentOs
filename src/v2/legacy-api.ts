import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CreateScheduledTaskSchema, ScheduleManageRequestSchema, type ScheduleRule } from '../core/schedule.js';
import type { StorageDatabase } from '../storage/database.js';
import type { Workbench } from './core.js';
import { CoreError } from './errors.js';

const Actor = z.string().trim().min(1).max(160);
export const LegacyCreate = CreateScheduledTaskSchema;
export const LegacyManage = z.object({ creatorOpenId: Actor, chatId: Actor, request: ScheduleManageRequestSchema }).strict();
export const LegacyPatch = z.object({ action: z.enum(['pause','resume']) }).strict();

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Scope = { chatId: string; creatorOpenId: string };
type ScheduleRow = {
  id: string; channel: string; chat_id: string; creator_id: string; state: string; created_at: number; updated_at: number;
  next_at: number | null; rule_json: string; template_json: string;
};

export class LegacySchedules {
  constructor(private readonly storage: StorageDatabase, private readonly core: Workbench) {}

  private records(id?: string, scope?: Scope, includeArchived = false) {
    return this.storage.db.prepare(`
      SELECT s.id, s.state, s.created_at, s.next_at, s.rule_json, s.template_json, l.channel, l.chat_id, l.creator_id, l.updated_at
      FROM m3_schedules s JOIN m4_legacy_schedules l ON l.id=s.id WHERE (?=1 OR s.archived_at IS NULL)
      AND (? IS NULL OR s.id=?) AND (? IS NULL OR l.chat_id=?) AND (? IS NULL OR l.creator_id=?)
      ORDER BY s.created_at,s.id
    `).all(includeArchived ? 1 : 0, id ?? null, id ?? null, scope?.chatId ?? null, scope?.chatId ?? null, scope?.creatorOpenId ?? null,
      scope?.creatorOpenId ?? null) as unknown as ScheduleRow[];
  }

  private record(id: string, scope?: Scope, includeArchived = false) {
    const record = this.records(id, scope, includeArchived)[0];
    if (!record) throw new CoreError(404, '定时任务不存在');
    return record;
  }

  private format(row: ScheduleRow) {
    const input = JSON.parse(row.template_json);
    const last = this.storage.db.prepare('SELECT MAX(recorded_at) AS at FROM m3_schedule_firings WHERE schedule_id=?')
      .get(row.id)?.at;
    return {
      id: row.id, creatorOpenId: row.creator_id, chatId: row.chat_id, targetBotId: row.channel, prompt: input.description,
      rule: JSON.parse(row.rule_json), status: row.state, createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(Math.max(row.updated_at, typeof last === 'number' ? last : row.created_at)).toISOString(),
      nextRunAt: row.next_at === null ? undefined : new Date(row.next_at).toISOString(),
      lastRunAt: typeof last === 'number' ? new Date(last).toISOString() : undefined,
    };
  }

  list(scope?: Scope) { return this.records(undefined, scope).map((row) => this.format(row)); }

  private boundTemplate(channel: string, scope: Scope) {
    const bindings = this.storage.db.prepare('SELECT task_id FROM m4_topics WHERE channel=? AND chat_id=? AND actor_id=?')
      .all(channel, scope.chatId, scope.creatorOpenId);
    if (bindings.length !== 1) throw new CoreError(422, '需要本机所有者先为此 Bot、群和操作者配置唯一话题绑定');
    const { sessionId: _session, ...template } = this.core.topicTemplate(String(bindings[0].task_id));
    return { ...template, requireApproval: true };
  }

  create(input: z.infer<typeof LegacyCreate>, key: string) {
    return this.storage.transaction(() => {
      const requestKey = digest([input.creatorOpenId, input.chatId, key]);
      const requestDigest = digest([input.targetBotId, input.prompt, input.rule]);
      const db = this.storage.db;
      const saved = db.prepare('SELECT request_digest, response_json FROM m4_legacy_creates WHERE request_key=?').get(requestKey);
      if (saved) {
        if (saved.request_digest !== requestDigest) throw new CoreError(409, '同一请求编号已用于另一项计划');
        return JSON.parse(String(saved.response_json)) as ReturnType<LegacySchedules['format']>;
      }
      const template = this.boundTemplate(input.targetBotId, input);
      const { id } = this.core.createSchedule({ ...template, description: input.prompt }, input.rule, 'legacy:' + requestKey);
      db.prepare('INSERT INTO m4_legacy_schedules VALUES (?, ?, ?, ?, ?)')
        .run(id, input.targetBotId, input.creatorOpenId, input.chatId, Date.now());
      const response = this.format(this.record(id));
      db.prepare('INSERT INTO m4_legacy_creates VALUES (?, ?, ?)').run(requestKey, requestDigest, JSON.stringify(response));
      return response;
    });
  }

  private update(scope: Scope, request: Extract<z.infer<typeof ScheduleManageRequestSchema>, { action: 'update' }>) {
    return this.storage.transaction(() => {
      const record = this.record(request.id, scope);
      const previous = JSON.parse(record.template_json);
      const channel = request.targetBotId ?? record.channel;
      const template = channel === record.channel ? previous : this.boundTemplate(channel, scope);
      this.core.updateSchedule(record.id, { ...template, description: request.prompt ?? previous.description }, request.rule);
      this.storage.db.prepare('UPDATE m4_legacy_schedules SET channel=?, updated_at=? WHERE id=?').run(channel, Date.now(), record.id);
      return this.format(this.record(record.id, scope));
    });
  }

  change(id: string, command: 'pause' | 'resume' | 'run', key: string, scope?: Scope) {
    this.record(id, scope);
    const result = this.core.scheduleAction(id, command, 'legacy:' + key);
    this.storage.db.prepare('UPDATE m4_legacy_schedules SET updated_at=? WHERE id=?').run(Date.now(), id);
    const schedule = this.format(this.record(id, scope));
    return command === 'run' ? { ...schedule, firing: result } : schedule;
  }

  remove(id: string, scope?: Scope) {
    this.record(id, scope);
    this.storage.db.prepare("UPDATE m3_schedules SET archived_at=?, state='paused', next_at=NULL WHERE id=?").run(Date.now(), id);
    return { ok: true };
  }

  history(id: string, scope?: Scope) {
    this.record(id, scope, true);
    return this.storage.db.prepare(`
      SELECT f.trigger_key, f.due_at, f.recorded_at, f.task_id, f.reason,
       r.state AS run_state, d.started_at, d.ended_at, d.error
      FROM m3_schedule_firings f
      LEFT JOIN task_runs r ON r.task_id=f.task_id AND r.attempt_no=1
      LEFT JOIN m2_runs d ON d.run_id=r.id
      WHERE f.schedule_id=? ORDER BY f.recorded_at DESC LIMIT 100
    `).all(id).map((row) => ({
      id: digest([id, row.trigger_key]).slice(0, 32), scheduleId: id, scheduledFor: new Date(Number(row.due_at)).toISOString(),
      startedAt: new Date(Number(row.started_at ?? row.recorded_at)).toISOString(),
      completedAt: row.ended_at == null ? undefined : new Date(Number(row.ended_at)).toISOString(),
      status: row.reason ? 'skipped' : row.run_state === 'succeeded' ? 'succeeded' :
        ['cancelled','failed','interrupted'].includes(String(row.run_state)) ? 'failed' : 'running',
      taskId: row.task_id ?? undefined, error: row.reason ?? row.error ?? undefined,
    }));
  }

  manage(scope: Scope, request: z.infer<typeof ScheduleManageRequestSchema>, key: string) {
    const added = (task: { targetBotId: string; prompt: string; rule: ScheduleRule }, suffix: string) =>
      this.create({ ...scope, ...task }, key + ':' + suffix);
    switch (request.action) {
      case 'list': {
        const schedules = this.list(scope);
        const notice = schedules.length ? schedules.map(({ id, targetBotId, status }) => id + ' · ' + targetBotId + ' · ' + status).join('\n')
          : '当前没有定时任务。';
        return { ok: true, notice, schedules };
      }
      case 'add': {
        const schedule = added(request, '0');
        return { ok: true, notice: '已创建计划 ' + schedule.id, schedule };
      }
      case 'addMany': {
        const results = request.schedules.map((task, i) => {
          try { return { schedule: added(task, String(i)) }; }
          catch (error) { if (!(error instanceof CoreError)) throw error; return { error: error.message }; }
        });
        const notice = results.map(({ schedule, error }, i) =>
          (i + 1) + '. ' + (schedule ? '已创建 ' + schedule.id : error)).join('\n');
        return { ok: true, notice, results };
      }
      case 'pause':
      case 'resume':
      case 'run': {
        const schedule = this.change(request.id, request.action, key, scope);
        const reason = 'firing' in schedule ? schedule.firing?.reason : undefined;
        return { ok: true, notice: reason || '已提交计划 ' + request.id, schedule };
      }
      case 'logs': {
        const runs = request.id ? this.history(request.id, scope)
          : this.records(undefined, scope, true).flatMap((row) => this.history(row.id, scope));
        const notice = runs.length ? runs.map(({ scheduleId, scheduledFor, status }) =>
          scheduleId + ' · ' + scheduledFor + ' · ' + status).join('\n') : '当前没有执行历史。';
        return { ok: true, notice, runs };
      }
      case 'remove':
      case 'removeMany':
      case 'removeAll': {
        const ids = request.action === 'remove' ? [request.id] : request.action === 'removeMany'
          ? [...new Set(request.ids)] : this.records(undefined, scope).map((row) => row.id);
        this.storage.transaction(() => { for (const id of ids) this.remove(id, scope); });
        return { ok: true, notice: '已归档 ' + ids.length + ' 项计划' };
      }
      case 'update': return { ok: true, notice: '已更新计划', schedule: this.update(scope, request) };
    }
  }
}
