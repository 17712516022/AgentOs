import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { StorageDatabase } from '../storage/database.js';
import { applyPrune, planPrune, storageUsage, type StorageUsage } from '../storage/usage.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const DAY = 86_400_000;
const backupName = /^\d{13}-[a-f0-9-]{36}$/;

export interface MaintenanceOptions {
  /** 占用超过该字节数时提示，默认 5 GB。 */
  warnBytes?: number;
  /** 清理多少天前的会话副本与历史，0 表示关闭，默认 30 天。 */
  pruneDays?: number;
  /** 数据库备份保留份数，0 表示不清理，默认 10。 */
  keepBackups?: number;
  /** 后台巡检间隔，默认 24 小时。 */
  intervalMs?: number;
  log?: (message: string) => void;
}

export interface MaintenanceReport {
  bytesBefore: number;
  bytesAfter: number;
  warned: boolean;
  worktrees: number;
  history: number;
  backups: number;
}

function totalBytes(usage: StorageUsage) {
  return usage.database.bytes + usage.worktrees.bytes + usage['deepseek-history'].bytes +
    usage.runtime.bytes + usage.backups.bytes;
}

function formatBytes(bytes: number) {
  if (bytes >= GIB) return (bytes / GIB).toFixed(1) + ' GB';
  return Math.max(1, Math.round(bytes / MIB)) + ' MB';
}

async function pruneBackups(directory: string, keep: number): Promise<number> {
  if (keep <= 0) return 0;
  const root = join(directory, 'backups');
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const snapshots = entries
    .filter((entry) => entry.isDirectory() && backupName.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  let removed = 0;
  for (const name of snapshots.slice(keep)) {
    const path = join(root, name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    await rm(path, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

export async function runMaintenance(storage: StorageDatabase, options: MaintenanceOptions = {}): Promise<MaintenanceReport> {
  const log = options.log ?? ((message: string) => console.log(message));
  const warnBytes = options.warnBytes ?? 5 * GIB;
  const pruneDays = options.pruneDays ?? 30;
  const keepBackups = options.keepBackups ?? 10;

  const before = totalBytes(await storageUsage(storage.db, storage.directory));
  let worktrees = 0;
  let history = 0;
  let backups = 0;
  if (pruneDays > 0) {
    const plan = await planPrune(storage.db, storage.directory,
      { olderThanDays: pruneDays, worktrees: true, history: true });
    if (plan.worktrees.length || plan.history.length) {
      const result = await applyPrune(storage.directory, plan, storage.db);
      worktrees = result.worktrees;
      history = result.history;
    }
  }
  backups = await pruneBackups(storage.directory, keepBackups);
  const after = totalBytes(await storageUsage(storage.db, storage.directory));
  if (worktrees || history || backups) {
    log('存储清理完成：' + worktrees + ' 个旧副本、' + history + ' 份历史、' +
      backups + ' 个旧备份，释放 ' + formatBytes(Math.max(0, before - after)) + '。');
  }
  const warned = warnBytes > 0 && after >= warnBytes;
  if (warned) {
    log('存储占用 ' + formatBytes(after) + '，超过 ' + formatBytes(warnBytes) +
      ' 阈值；可运行 pnpm storage:v2 prune --source <数据目录> --worktrees --history 手动清理。');
  }
  return { bytesBefore: before, bytesAfter: after, warned, worktrees, history, backups };
}

export function startMaintenance(storage: StorageDatabase, options: MaintenanceOptions = {}) {
  const log = options.log ?? ((message: string) => console.log(message));
  const intervalMs = Math.max(60_000, options.intervalMs ?? DAY);
  let stopped = false;
  let running: Promise<void> | undefined;
  const kick = () => {
    if (stopped || running) return;
    running = runMaintenance(storage, options)
      .then(() => undefined)
      .catch((error: unknown) => {
        log('存储自动清理失败：' + (error instanceof Error ? error.message : String(error)));
      })
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(kick, intervalMs);
  timer.unref();
  kick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
