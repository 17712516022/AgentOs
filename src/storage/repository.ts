import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type TaskState = 'draft' | 'queued' | 'running' | 'waiting_approval' |
  'blocked' | 'review_required' | 'completed' | 'failed' | 'cancelled';
export type RunState = 'queued' | 'starting' | 'running' | 'waiting_approval' |
  'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export interface StorageRows {
  projects: {
    id: string; slug: string; name: string; workspace_root: string;
    status: 'active' | 'archived'; version: number; created_at: number; updated_at: number;
  };
  sessions: {
    id: string; project_id: string; runtime_id: string; execution_env: string;
    workspace: string; native_session_id: string | null; status: 'open' | 'closed';
    created_at: number;
  };
  tasks: {
    id: string; project_id: string; session_id: string | null; title: string;
    description: string; state: TaskState; version: number; created_at: number;
  };
  task_runs: {
    id: string; project_id: string; task_id: string; session_id: string;
    attempt_no: number; state: RunState; config_snapshot_json: string; created_at: number;
  };
  artifacts: {
    id: string; task_id: string; run_id: string; kind: string; ref: string;
    title: string; created_at: number;
  };
  events: {
    event_id: string; type: string; schema_version: number; project_id: string | null;
    task_id: string | null; run_id: string | null; correlation_id: string;
    payload_json: string; occurred_at: number;
  };
}

type Table = keyof StorageRows;
export interface StorageRepository {
  insert<T extends Table>(table: T, row: StorageRows[T]): void;
  get<T extends Table>(table: T, id: string): StorageRows[T] | undefined;
  eventsAfter(sequence: number, limit?: number): (StorageRows['events'] & { seq: number })[];
}

const columns = {
  projects: ['id', 'slug', 'name', 'workspace_root', 'status', 'version', 'created_at', 'updated_at'],
  sessions: ['id', 'project_id', 'runtime_id', 'execution_env', 'workspace', 'native_session_id', 'status', 'created_at'],
  tasks: ['id', 'project_id', 'session_id', 'title', 'description', 'state', 'version', 'created_at'],
  task_runs: ['id', 'project_id', 'task_id', 'session_id', 'attempt_no', 'state', 'config_snapshot_json', 'created_at'],
  artifacts: ['id', 'task_id', 'run_id', 'kind', 'ref', 'title', 'created_at'],
  events: ['event_id', 'type', 'schema_version', 'project_id', 'task_id', 'run_id', 'correlation_id', 'payload_json', 'occurred_at'],
} as const satisfies { [T in Table]: readonly (keyof StorageRows[T])[] };

export function createStorageRepository(db: DatabaseSync): StorageRepository {
  const statements = new Map(Object.entries(columns).map(([table, fields]) => [
    table,
    {
      fields,
      insert: db.prepare(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`),
      get: db.prepare(`SELECT * FROM ${table} WHERE ${fields[0]} = ?`),
    },
  ]));
  const events = db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?');
  return {
    insert<T extends Table>(table: T, row: StorageRows[T]): void {
      const statement = statements.get(table)!;
      const values = row as Record<string, SQLInputValue>;
      statement.insert.run(...statement.fields.map((field) => values[field]));
    },
    get<T extends Table>(table: T, id: string): StorageRows[T] | undefined {
      return statements.get(table)!.get.get(id) as StorageRows[T] | undefined;
    },
    eventsAfter(sequence, limit = 50) {
      if (!Number.isSafeInteger(sequence) || sequence < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new Error('事件游标或分页大小无效');
      }
      return events.all(sequence, limit) as (StorageRows['events'] & { seq: number })[];
    },
  };
}
