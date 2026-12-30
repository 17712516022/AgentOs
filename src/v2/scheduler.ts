import { createHash, randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import type { StorageDatabase } from '../storage/database.js';
import type { ScheduleRule } from '../core/schedule.js';
import type { AgentRef } from './agents.js';
import { CoreError } from './errors.js';

export interface TaskInput {
  projectId: string;
  title: string;
  description: string;
  paths: string[];
  acceptance: string;
  sessionId?: string;
  runtimeId?: string;
  agent?: AgentRef;
  requirePlan?: boolean;
  requireApproval?: boolean;
  /** Tasks that must be accepted before this task is queued. */
  dependsOn?: string[];
}

export type ScheduleTemplate = Omit<TaskInput, 'sessionId' | 'requirePlan'>;
type ScheduleUpdate = Omit<ScheduleTemplate, 'agent'>;
type Schedule = {
  id: string; project_id: string; title: string; template_json: string; rule_json: string;
  state: 'active' | 'paused' | 'completed'; next_at: number | null; created_at: number;
};
interface ScheduleActionResult { id: string; taskId?: string | null; reason?: string | null; duplicate?: boolean }

const GRACE = 5_000;

function next(rule: ScheduleRule, now: number): number | null {
  if (rule.kind === 'once') return Date.parse(rule.runAt);
  if (rule.kind === 'interval') return now + rule.everyMs;
  try {
    new Intl.DateTimeFormat('en', { timeZone: rule.timezone });
    const date = new Cron(rule.expression, { timezone: rule.timezone, paused: true }).nextRun(new Date(now));
    if (!date) throw new Error('No occurrence');
    return date.getTime();
  } catch {
    throw new CoreError(422, 'Cron 表达式、时区或下次执行时间无效');
  }
}

export class LocalScheduler {
  constructor(private readonly storage: StorageDatabase, private readonly enqueue: (input: TaskInput, key: string) => string) {}

  list() {
    const { db } = this.storage;
    const rows = db.prepare('SELECT * FROM m3_schedules WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 100').all() as unknown as Schedule[];
    return rows.map((row) => {
      const template = this.template(row);
      return {
        id: row.id, project_id: row.project_id, title: row.title, state: row.state, next_at: row.next_at,
        runtime_id: template.runtimeId, agentRef: template.agent, rule: JSON.parse(row.rule_json),
        history: db.prepare(`
          SELECT f.trigger_key, f.due_at, f.recorded_at, f.task_id, f.reason, t.state AS task_state
          FROM m3_schedule_firings f LEFT JOIN tasks t ON t.id=f.task_id
          WHERE f.schedule_id=? ORDER BY f.recorded_at DESC, f.rowid DESC LIMIT 8
        `).all(row.id),
      };
    });
  }

  create(template: ScheduleTemplate, rule: ScheduleRule, now: number, key: string, resolveRuntime: () => string) {
    const inputDigest = createHash('sha256').update(JSON.stringify([template, rule])).digest('hex');
    const existing = this.storage.db.prepare('SELECT id, request_digest FROM m3_schedules WHERE request_key=?').get(key);
    if (existing) {
      if (existing.request_digest !== inputDigest) throw new CoreError(409, '同一请求编号已用于另一项计划');
      return { id: String(existing.id) };
    }
    const runtimeId = resolveRuntime();
    const first = next(rule, now);
    if (first === null || first <= now) throw new CoreError(422, '首次执行时间必须晚于现在');
    const id = randomUUID();
    this.storage.db.prepare('INSERT INTO m3_schedules (id, project_id, title, template_json, rule_json, request_key, request_digest, state, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, template.projectId, template.title, JSON.stringify({ ...template, runtimeId }), JSON.stringify(rule), key, inputDigest, 'active', first, now);
    return { id };
  }

  update(id: string, template: ScheduleUpdate, rule: ScheduleRule | undefined, now: number) {
    const { db } = this.storage;
    const row = this.get(id);
    const current = this.template(row);
    if (current.agent) throw new CoreError(409, '请在工作台管理此计划绑定的 Agent');
    let nextAt = row.next_at;
    if (rule) {
      const upcoming = next(rule, now);
      if (upcoming === null || upcoming <= now) throw new CoreError(422, '首次执行时间必须晚于现在');
      nextAt = row.state === 'active' ? upcoming : null;
    }
    const pinned = { ...template, runtimeId: template.runtimeId ?? current.runtimeId };
    db.prepare(`UPDATE m3_schedules SET project_id=?, title=?, template_json=?, rule_json=?, next_at=? WHERE id=?`)
      .run(template.projectId, template.title, JSON.stringify(pinned), rule ? JSON.stringify(rule) : row.rule_json, nextAt, id);
  }

  updateAgent(id: string, expectedVersion: number, version: number, resolveRuntime: (agent: AgentRef, projectId: string) => string) {
    if (version <= expectedVersion) throw new CoreError(422, '请选择比计划当前版本更新的 Agent 配置');
    return this.storage.transaction(() => {
      const template = this.template(this.get(id));
      if (!template.agent) throw new CoreError(409, '此计划未绑定 Agent');
      if (template.agent.version === version) return { id };
      if (template.agent.version !== expectedVersion) {
        throw new CoreError(409, '计划使用的 Agent 版本已变化，请刷新后重试');
      }
      const agent = { id: template.agent.id, version };
      const runtimeId = resolveRuntime(agent, template.projectId);
      this.storage.db.prepare('UPDATE m3_schedules SET template_json=? WHERE id=?')
        .run(JSON.stringify({ ...template, agent, runtimeId }), id);
      return { id };
    });
  }

  private get(id: string) {
    const row = this.storage.db.prepare('SELECT * FROM m3_schedules WHERE id=? AND archived_at IS NULL').get(id) as Schedule | undefined;
    if (!row) throw new CoreError(404, '找不到定时任务');
    return row;
  }

  private template(schedule: Pick<Schedule, 'template_json'>) {
    const template = JSON.parse(schedule.template_json) as ScheduleTemplate;
    // The M3 Core created schedules before it exposed a Runtime field.
    return { ...template, runtimeId: template.runtimeId ?? 'claude' };
  }

  change(id: string, action: 'pause' | 'resume' | 'run', key: string, now: number): ScheduleActionResult {
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const row = this.get(id);
      if (action === 'run') return this.fire(row, 'manual:' + key, now, now);
      if (action === 'pause') {
        if (row.state === 'active') db.prepare("UPDATE m3_schedules SET state='paused', next_at=NULL WHERE id=?").run(id);
      } else if (row.state === 'paused') {
        const rule = JSON.parse(row.rule_json) as ScheduleRule;
        const upcoming = next(rule, now);
        if (upcoming === null || upcoming <= now) {
          this.fire(row, 'auto:' + upcoming, upcoming ?? now, now, '一次性时间已错过');
          db.prepare("UPDATE m3_schedules SET state='completed', next_at=NULL WHERE id=?").run(id);
        } else {
          db.prepare("UPDATE m3_schedules SET state='active', next_at=? WHERE id=?").run(upcoming, id);
        }
      }
      return { id };
    });
  }

  tick(now: number, restarting: boolean) {
    const due = this.storage.db.prepare("SELECT * FROM m3_schedules WHERE archived_at IS NULL AND state='active' AND next_at<=? ORDER BY next_at")
      .all(now) as unknown as Schedule[];
    for (const row of due) this.storage.transaction(() => {
      const rule = JSON.parse(row.rule_json) as ScheduleRule;
      const at = row.next_at!;
      let reason: string | undefined;
      if (restarting || now - at > GRACE) reason = rule.kind === 'once'
        ? '已错过一次性任务，本轮跳过' : 'Core 停机或挂起期间错过，本轮跳过';
      this.fire(row, 'auto:' + at, at, now, reason);
      const upcoming = rule.kind === 'once' ? null : next(rule, now);
      this.storage.db.prepare('UPDATE m3_schedules SET state=?, next_at=? WHERE id=?')
        .run(upcoming === null ? 'completed' : 'active', upcoming, row.id);
    });
  }

  private fire(schedule: Schedule, key: string, due: number, now: number, reason?: string) {
    const { db } = this.storage;
    const existing = db.prepare('SELECT task_id, reason FROM m3_schedule_firings WHERE schedule_id=? AND trigger_key=?')
      .get(schedule.id, key);
    if (existing) return { id: schedule.id, taskId: existing.task_id === null ? null : String(existing.task_id),
      reason: existing.reason === null ? null : String(existing.reason), duplicate: true };
    if (!reason && db.prepare(`
      SELECT 1 FROM m3_schedule_firings f JOIN tasks t ON t.id=f.task_id
      WHERE f.schedule_id=? AND t.state IN ('queued','running','waiting_approval') LIMIT 1
    `).get(schedule.id)) reason = '上一轮仍在执行，本轮跳过';
    let taskId: string | null = null;
    if (!reason) {
      const input = this.template(schedule);
      try { taskId = this.enqueue(input, 'schedule:' + schedule.id + ':' + key); }
      catch (error) {
        if (!(error instanceof CoreError)) throw error;
        reason = error.message;
      }
    }
    db.prepare('INSERT INTO m3_schedule_firings VALUES (?, ?, ?, ?, ?, ?)')
      .run(schedule.id, key, due, now, taskId, reason ?? null);
    return { id: schedule.id, taskId, reason: reason ?? null, duplicate: false };
  }
}
