import type { StorageDatabase } from '../storage/database.js';

export type DenialReason = 'invalid_host' | 'untrusted_origin' | 'owner_auth_required' | 'invalid_access_code' |
  'legacy_auth_required' | 'project_scope' | 'file_scope' | 'session_scope' |
  'approval_scope' | 'topic_scope' | 'agent_scope' | 'skill_scope' | 'channel_scope' | 'dependency_scope' |
  'run_token_required' | 'device_auth_required';

type ActorSource = 'http' | 'websocket' | 'feishu' | 'runtime';
export type AuditOperation = 'workbench' | 'login' | 'projects' | 'tasks' | 'approvals' | 'mcp' |
  'schedules' | 'legacy_schedules' | 'agents' | 'teams' | 'channels' | 'topics' | 'backups' | 'audit' | 'memories' | 'workflows' | 'subscribe' | 'topic_message' |
  'status_card' | 'execute' | 'apply_approval' | 'ideas' | 'devices';

const MAX_ENTRIES = 1000;

export class SecurityAudit {
  constructor(private readonly storage: StorageDatabase, private readonly now: () => number,
    private readonly inspection: boolean) {}

  denied(source: ActorSource, operation: AuditOperation, reason: DenialReason, correlation?: { requestId?: string; runId?: string }) {
    if (this.inspection) return;
    try {
      this.storage.transaction(() => {
        const { db } = this.storage;
        const row = db.prepare(`
          INSERT INTO security_audit (occurred_at,source,operation,reason,request_id,run_id) VALUES (?,?,?,?,?,?)
        `).run(this.now(), source, operation, reason, correlation?.requestId ?? null, correlation?.runId ?? null);
        db.prepare('DELETE FROM security_audit WHERE seq<=?').run(Number(row.lastInsertRowid) - MAX_ENTRIES);
      });
    } catch {
      console.error('无法保存权限拒绝审计');
    }
  }

  list(limit: number) {
    return this.storage.db.prepare('SELECT * FROM security_audit ORDER BY seq DESC LIMIT ?').all(limit);
  }
}
