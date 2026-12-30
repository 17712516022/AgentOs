import { lstatSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createBackup, publishVerifiedDirectory, restoreBackup } from './storage/backup.js';
import { openStorage, openStorageSnapshot, verifyDatabase } from './storage/database.js';
import { backupLegacy, restoreLegacy } from './storage/legacy-backup.js';
import { applyLegacyImport, checkMigrationTarget, legacyReport, planLegacyImport } from './storage/legacy.js';
import { readSchemaVersion } from './storage/migrations.js';
import { applyPrune, planPrune, storageUsage } from './storage/usage.js';

const usage = `
Agent OS 2.0 storage
  pnpm storage:v2 init --target <data-dir>
  pnpm storage:v2 migrate --dry-run --source <old-root> [--source-id <id>] [--bots-config <path>] [--show-mappings]
  pnpm storage:v2 migrate --apply --source <old-root> --target <data-dir>
    [--source-id <id>] [--expect-fingerprint <sha256>] [--bots-config <path>]
  pnpm storage:v2 backup-legacy --source <old-root> --target <new-backup-dir> [--bots-config <path>]
  pnpm storage:v2 restore-legacy --source <old-backup-dir> --target <new-old-root>
  pnpm storage:v2 verify --source <data-dir>
  pnpm storage:v2 usage --source <data-dir>
  pnpm storage:v2 prune --source <data-dir> --older-than-days 30 [--worktrees] [--history] [--apply]
  pnpm storage:v2 backup --source <data-dir> --target <new-backup-dir>
  pnpm storage:v2 restore --source <backup-dir> --target <new-data-dir>
`.trim();

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function printBackup({ fileAssets, ...manifest }: Awaited<ReturnType<typeof createBackup>>): void {
  print({ ...manifest, fileAssetCount: fileAssets?.length });
}

function required(value: string | undefined, option: string): string {
  if (!value?.trim()) throw new Error(`必须提供 --${option}`);
  return value;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') {
    console.log(usage);
    return;
  }
  if (command === 'migrate') {
    const { values } = parseArgs({
      args,
      options: {
        'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
        source: { type: 'string' }, target: { type: 'string' },
        'source-id': { type: 'string' }, 'expect-fingerprint': { type: 'string' },
        'bots-config': { type: 'string' }, 'show-mappings': { type: 'boolean' },
      },
    });
    if (Boolean(values['dry-run']) === Boolean(values.apply)) {
      throw new Error('请选择 --dry-run 或 --apply');
    }
    if (values['dry-run'] && (values.target !== undefined || values['expect-fingerprint'] !== undefined)) {
      throw new Error('--dry-run 不接受目标目录或预期指纹');
    }
    const plan = planLegacyImport(required(values.source, 'source'), values['source-id'], values['bots-config']);
    const report = legacyReport(plan);
    const mappings = values['show-mappings'] ? plan.records.map(({ id, file, row, kind, fingerprint }) =>
      ({ id, file, row, kind, fingerprint })) : undefined;
    if (values['dry-run'] || report.blocked) {
      print({ ...report, mappings });
      if (report.blocked) process.exitCode = 2;
      return;
    }
    const expected = values['expect-fingerprint'];
    if (expected !== undefined && expected !== report.fingerprint) {
      throw new Error('源数据与预演指纹不符，请重新预演');
    }
    const destination = checkMigrationTarget(plan, required(values.target, 'target'));
    const importInto = (directory: string) => {
      const storage = openStorage(directory);
      try {
        return applyLegacyImport(storage, plan);
      } finally {
        storage.close();
      }
    };
    let result;
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      result = importInto(destination);
    } else {
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      result = await publishVerifiedDirectory(destination, async (staging) => importInto(staging));
    }
    print({ ...result, mappings });
    return;
  }

  if (command === 'backup-legacy' || command === 'restore-legacy') {
    const { values } = parseArgs({
      args,
      options: { source: { type: 'string' }, target: { type: 'string' }, 'bots-config': { type: 'string' } },
    });
    const source = required(values.source, 'source');
    const target = required(values.target, 'target');
    if (command === 'backup-legacy') {
      print(await backupLegacy(planLegacyImport(source, undefined, values['bots-config']), target));
    } else {
      if (values['bots-config'] !== undefined) throw new Error('restore-legacy 不接受配置覆盖');
      print(await restoreLegacy(source, target));
    }
    return;
  }

  if (command === 'usage' || command === 'prune') {
    const { values } = parseArgs({
      args,
      options: {
        source: { type: 'string' }, 'older-than-days': { type: 'string' },
        worktrees: { type: 'boolean' }, history: { type: 'boolean' }, apply: { type: 'boolean' },
      },
    });
    const source = required(values.source, 'source');
    const db = openStorageSnapshot(source);
    try {
      if (command === 'usage') {
        print(await storageUsage(db, source));
      } else {
        const days = Number(values['older-than-days'] ?? 30);
        if (!Number.isInteger(days) || days < 1 || days > 3_650) {
          throw new Error('--older-than-days 必须是 1-3650 的整数');
        }
        const worktrees = Boolean(values.worktrees);
        const history = Boolean(values.history);
        if (!worktrees && !history) throw new Error('请选择 --worktrees 或 --history');
        const plan = await planPrune(db, source, { olderThanDays: days, worktrees, history });
        const result = values.apply ? await applyPrune(source, plan, db) : undefined;
        print({ dryRun: !values.apply, ...plan, result });
      }
    } finally {
      db.close();
    }
    return;
  }

  if (command === 'init') {
    const { values } = parseArgs({ args, options: { target: { type: 'string' } } });
    const storage = openStorage(required(values.target, 'target'));
    try {
      verifyDatabase(storage.db);
      print({ schemaVersion: readSchemaVersion(storage.db), verified: true });
    } finally {
      storage.close();
    }
    return;
  }

  if (command === 'backup' || command === 'restore' || command === 'verify') {
    const { values } = parseArgs({
      args,
      options: { source: { type: 'string' }, target: { type: 'string' } },
    });
    const source = required(values.source, 'source');
    if (command === 'verify' && values.target !== undefined) throw new Error('verify 不接受目标目录');
    if (command === 'restore') {
      printBackup(await restoreBackup(source, required(values.target, 'target')));
      return;
    }
    const db = openStorageSnapshot(source);
    try {
      if (command === 'backup') {
        printBackup(await createBackup({ db }, required(values.target, 'target')));
      } else {
        verifyDatabase(db);
        const schemaVersion = readSchemaVersion(db);
        const tables = ['projects', 'sessions', 'tasks', 'task_runs', 'artifacts', 'events'];
        if (schemaVersion >= 2) tables.push('legacy_import_batches', 'legacy_records');
        if (schemaVersion >= 3) tables.push('m2_tasks', 'm2_runs', 'm2_requests');
        if (schemaVersion >= 4) tables.push('m3_task_policy', 'm3_plans', 'm3_plan_jobs', 'm3_reviews',
          'm3_approvals', 'm3_schedules', 'm3_schedule_firings', 'm3_outbox', 'm3_notifications');
        if (schemaVersion >= 5) tables.push('m4_topics', 'm4_topic_tasks', 'm4_inbox', 'm4_delivery_cursor', 'm4_deliveries', 'm4_legacy_schedules', 'm4_legacy_creates');
        if (schemaVersion >= 6) tables.push('security_audit');
        if (schemaVersion >= 7) tables.push('m5_agents', 'm5_agent_revisions', 'm5_session_agents');
        if (schemaVersion >= 9) tables.push('m5_agent_skills');
        if (schemaVersion >= 10) tables.push('m5_feishu_channels');
        if (schemaVersion >= 11) tables.push('m5_legacy_bot_agents');
        const counts = Object.fromEntries(tables.map((name) => [
          name, db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get()?.count,
        ]));
        print({ schemaVersion, verified: true, counts });
      }
    } finally {
      db.close();
    }
    return;
  }

  throw new Error('未知命令。使用 pnpm storage:v2 --help 查看用法');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
