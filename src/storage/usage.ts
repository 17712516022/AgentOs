import type { DatabaseSync } from 'node:sqlite';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { openStorageSnapshot } from './database.js';

export interface DirectoryUsage {
  bytes: number;
  files: number;
}

export async function directoryUsage(path: string): Promise<DirectoryUsage> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return { bytes: 0, files: 0 };
  if (info.isSymbolicLink()) throw new Error('拒绝统计符号链接：' + path);
  if (!info.isDirectory()) return { bytes: info.size, files: 1 };
  let bytes = 0;
  let files = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      const usage = await directoryUsage(child);
      bytes += usage.bytes;
      files += usage.files;
    } else if (entry.isFile()) {
      bytes += (await lstat(child)).size;
      files += 1;
    }
  }
  return { bytes, files };
}

export interface StorageUsage {
  directory: string;
  database: { bytes: number };
  worktrees: DirectoryUsage;
  'deepseek-history': DirectoryUsage;
  runtime: DirectoryUsage;
  backups: DirectoryUsage;
  counts: { projects: number; sessions: number; tasks: number; runs: number; events: number };
}

export async function storageUsage(db: DatabaseSync, directory: string): Promise<StorageUsage> {
  const parts = ['worktrees', 'deepseek-history', 'runtime', 'backups'] as const;
  const usage: Record<string, DirectoryUsage> = {};
  for (const part of parts) usage[part] = await directoryUsage(join(directory, part));
  let databaseBytes = 0;
  for (const file of ['agentos.sqlite', 'agentos.sqlite-wal', 'agentos.sqlite-shm']) {
    const info = await lstat(join(directory, file)).catch(() => undefined);
    if (info?.isFile()) databaseBytes += info.size;
  }
  const count = (table: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n ?? 0);
  return {
    directory,
    database: { bytes: databaseBytes },
    worktrees: usage.worktrees,
    'deepseek-history': usage['deepseek-history'],
    runtime: usage.runtime,
    backups: usage.backups,
    counts: {
      projects: count('projects'),
      sessions: count('sessions'),
      tasks: count('tasks'),
      runs: count('task_runs'),
      events: count('events'),
    },
  };
}

export interface PruneOptions {
  olderThanDays: number;
  worktrees: boolean;
  history: boolean;
}

export interface PrunePlan {
  cutoff: number;
  worktrees: Array<{ path: string; sessionId: string; bytes: number; files: number }>;
  history: Array<{ path: string; bytes: number; nativeId?: string }>;
  totalBytes: number;
}

function sessionInFlight(db: DatabaseSync, sessionId: string): boolean {
  const tasks = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM tasks WHERE session_id=? AND state IN ('draft','queued','running','waiting_approval','review_required','blocked')",
  ).get(sessionId)?.n ?? 0);
  if (tasks > 0) return true;
  const runs = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM task_runs WHERE session_id=? AND state IN ('queued','starting','running','waiting_approval')",
  ).get(sessionId)?.n ?? 0);
  return runs > 0;
}

function sessionLatestActivity(db: DatabaseSync, sessionId: string, createdAt: number): number {
  const row = db.prepare(`
    SELECT MAX(at) AS at FROM (
      SELECT ? AS at
      UNION ALL SELECT MAX(created_at) FROM tasks WHERE session_id=?
      UNION ALL SELECT MAX(created_at) FROM task_runs WHERE session_id=?
      UNION ALL SELECT MAX(COALESCE(started_at, 0)) FROM task_runs r JOIN m2_runs d ON d.run_id=r.id WHERE r.session_id=?
      UNION ALL SELECT MAX(COALESCE(ended_at, 0)) FROM task_runs r JOIN m2_runs d ON d.run_id=r.id WHERE r.session_id=?
      UNION ALL SELECT MAX(occurred_at) FROM events e JOIN tasks t ON t.id=e.task_id WHERE t.session_id=?
    )
  `).get(createdAt, sessionId, sessionId, sessionId, sessionId, sessionId) as { at: number | null } | undefined;
  return Number(row?.at ?? createdAt);
}

interface SessionRetention { inFlight: boolean; latest: number }

function sessionRetention(db: DatabaseSync, sessionId: string): SessionRetention | undefined {
  const session = db.prepare('SELECT created_at FROM sessions WHERE id=?').get(sessionId) as
    { created_at: number } | undefined;
  if (!session) return undefined;
  return {
    inFlight: sessionInFlight(db, sessionId),
    latest: sessionLatestActivity(db, sessionId, Number(session.created_at)),
  };
}

function historyRetention(db: DatabaseSync, nativeId: string): SessionRetention | undefined {
  const sessions = db.prepare('SELECT id, created_at FROM sessions WHERE native_session_id=?').all(nativeId) as
    Array<{ id: string; created_at: number }>;
  if (!sessions.length) return undefined;
  let inFlight = false;
  let latest = 0;
  for (const session of sessions) {
    if (sessionInFlight(db, session.id)) inFlight = true;
    latest = Math.max(latest, sessionLatestActivity(db, session.id, Number(session.created_at)));
  }
  return { inFlight, latest };
}

export async function planPrune(db: DatabaseSync, directory: string, options: PruneOptions): Promise<PrunePlan> {
  const cutoff = Date.now() - options.olderThanDays * 86_400_000;
  const canonical = await realpath(directory).catch(() => directory);
  const plan: PrunePlan = { cutoff, worktrees: [], history: [], totalBytes: 0 };
  if (options.worktrees) {
    const root = join(canonical, 'worktrees');
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const sessionId = entry.name;
      const retention = sessionRetention(db, sessionId);
      if (!retention || retention.inFlight || retention.latest > cutoff) continue;
      const path = join(root, sessionId);
      const usage = await directoryUsage(path);
      plan.worktrees.push({ path, sessionId, ...usage });
      plan.totalBytes += usage.bytes;
    }
  }
  if (options.history) {
    const root = join(canonical, 'deepseek-history');
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(root, entry.name);
      const nativeId = entry.name.slice(0, -'.json'.length);
      const retention = historyRetention(db, nativeId);
      const info = await lstat(path);
      if (retention) {
        if (retention.inFlight || retention.latest > cutoff) continue;
      } else if (info.mtimeMs > cutoff) continue;
      plan.history.push({ path, bytes: info.size, nativeId });
      plan.totalBytes += info.size;
    }
  }
  return plan;
}

type PruneDbInput = DatabaseSync | { db?: DatabaseSync };

export async function applyPrune(directory: string, plan: PrunePlan,
  dbInput?: PruneDbInput): Promise<{ removed: number; bytes: number; worktrees: number; history: number }> {
  const root = await realpath(directory);
  const guard = (path: string) => {
    const rel = relative(root, path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('拒绝删除数据目录之外的路径：' + path);
  };
  let db = dbInput && 'prepare' in dbInput ? dbInput : dbInput?.db;
  let owned: DatabaseSync | undefined;
  if (!db) {
    try { owned = openStorageSnapshot(directory); db = owned; }
    catch { /* Revalidation is best effort when no database is available. */ }
  }
  let bytes = 0;
  let worktrees = 0;
  let history = 0;
  try {
    for (const item of plan.worktrees) {
      guard(item.path);
      if (db) {
        const retention = sessionRetention(db, item.sessionId);
        if (retention && (retention.inFlight || retention.latest > plan.cutoff)) continue;
      }
      await rm(item.path, { recursive: true, force: true });
      bytes += item.bytes;
      worktrees += 1;
    }
    for (const item of plan.history) {
      guard(item.path);
      if (db) {
        const nativeId = item.nativeId ?? basename(item.path).replace(/\.json$/, '');
        const retention = historyRetention(db, nativeId);
        if (retention && (retention.inFlight || retention.latest > plan.cutoff)) continue;
      }
      await rm(item.path, { force: true });
      bytes += item.bytes;
      history += 1;
    }
  } finally {
    owned?.close();
  }
  return { removed: worktrees + history, bytes, worktrees, history };
}
