import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, statSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ApprovalFlowSchema } from '../core/approval-store.js';
import { BotConfigFileSchema, BotSchema } from '../core/bot-registry.js';
import { ProductSpecFlowSchema } from '../core/product-spec-store.js';
import { ScheduledRunSchema } from '../core/schedule-run-store.js';
import { ScheduledTaskSchema } from '../core/schedule-store.js';
import { SessionSchema } from '../core/session-store.js';
import { canonicalDestination, verifyDatabase, type StorageDatabase } from './database.js';

type Kind = 'settings' | 'bot' | 'session' | 'spec' | 'approval' | 'schedule' |
  'schedule_run' | 'bot_identity' | 'attachment';
type Issue = {
  severity: 'error' | 'review';
  file: string;
  code: string;
  row?: number;
  fields?: string[];
};
type LegacyRecord = {
  id: string;
  file: string;
  kind: Kind;
  key: string;
  row?: number;
  fingerprint: string;
  json: string;
};
export interface LegacyPlan {
  sourceDirectory: string;
  sourceId: string;
  fingerprint: string;
  files: Record<string, string>;
  missingFiles: string[];
  issues: Issue[];
  records: LegacyRecord[];
  attachmentDigests: [string, string][];
}

const BOTS = 'config/bots.json';
const SESSIONS = 'data/sessions.json';
const SPECS = 'data/product-spec-flows.json';
const APPROVALS = 'data/approval-flows.json';
const SCHEDULES = 'data/schedules.json';
const RUNS = 'data/schedule-runs.json';
const IDENTITIES = 'data/bot-identities.json';
const DOWNLOADS = 'data/downloads';
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL = 500 * 1024 * 1024;
const MAX_ATTACHMENT_ENTRIES = 10_000;

const BotFileHeader = BotConfigFileSchema.extend({ bots: z.array(z.unknown()).min(1) });
const LegacySession = SessionSchema.partial({ botId: true, workspaceDir: true });
const LegacySpec = ProductSpecFlowSchema.extend({ collaboration: ApprovalFlowSchema.shape.collaboration });
const BotIdentity = z.object({ openId: z.string().min(1), name: z.string().min(1) });

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function attachmentDigest(path: string, expected: Stats): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.dev !== expected.dev || before.ino !== expected.ino ||
      before.size !== expected.size || before.mtimeMs !== expected.mtimeMs) {
      throw new Error('附件在清点时发生变化');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      bytes += count;
      if (bytes > before.size) throw new Error('附件在清点时发生变化');
      hash.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd);
    if (bytes !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error('附件在清点时发生变化');
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function within(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

export function checkMigrationTarget(plan: LegacyPlan, destination: string): string {
  const target = canonicalDestination(destination);
  if (within(plan.sourceDirectory, target) ||
      ['config', 'data'].some((name) => within(canonicalDestination(join(plan.sourceDirectory, name)), target))) {
    throw new Error('迁移目标必须与旧版目录、配置和数据目录分开');
  }
  return target;
}

export function planLegacyImport(directory: string, explicitSourceId?: string, botConfig = BOTS): LegacyPlan {
  const source = realpathSync.native(directory);
  if (!lstatSync(source).isDirectory()) throw new Error('旧版来源必须是目录');
  const configPath = resolve(source, botConfig);
  if (!within(source, configPath) || !configPath.endsWith('.json') ||
      configPath === join(source, 'config', 'bots.example.json') ||
      !within(source, canonicalDestination(configPath))) {
    throw new Error('旧 Bot 配置必须是旧版目录内的 JSON 配置文件，不能使用示例模板');
  }
  const configFile = relative(source, configPath).split(sep).join('/');
  if (explicitSourceId !== undefined && !/^[a-zA-Z0-9_-]{1,80}$/.test(explicitSourceId)) {
    throw new Error('source-id 必须为 1–80 个字母、数字、下划线或连字符');
  }
  const sourceId = explicitSourceId ?? sha(source);
  const files: Record<string, string> = {};
  const missingFiles: string[] = [];
  const issues: Issue[] = [];
  const records: LegacyRecord[] = [];
  const keys = new Map<string, Set<string>>();
  const configuredBots = new Map<string, { bot: z.infer<typeof BotSchema>; row: number }>();
  const enabledBot = (id: string) => configuredBots.get(id)?.bot.enabled === true;
  const sessionBots = new Map<string, string | undefined>();
  const attachmentDigests: [string, string][] = [];
  const issue = (file: string, code: string, row?: number, severity: Issue['severity'] = 'error') =>
    issues.push({ file, code, row, severity });

  function parse<T>(schema: z.ZodType<T>, value: unknown, file: string, row?: number): T | undefined {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const fields = [...new Set(result.error.issues.map((item) =>
      item.path.map((part) => typeof part === 'number' ? '[]' : String(part)).join('.') || '$'))];
    issues.push({ file, code: 'invalid_schema', row, severity: 'error', fields });
  }

  // Only inspect explicitly supported files. Legacy stores may rewrite on load.
  function read(file: string): unknown {
    const path = join(source, file);
    try {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) {
        missingFiles.push(file);
        return;
      }
      if (!info.isFile() || realpathSync.native(path) !== path) {
        issue(file, 'unsafe_file');
        return;
      }
      if (info.size > MAX_JSON_BYTES) {
        issue(file, 'file_too_large');
        return;
      }
      const data = readFileSync(path);
      if (data.length > MAX_JSON_BYTES) {
        issue(file, 'file_too_large');
        return;
      }
      files[file] = sha(data);
      const parsed: unknown = JSON.parse(data.toString('utf8'));
      return parsed;
    } catch (error) {
      issue(file, error instanceof SyntaxError ? 'invalid_json' : 'unreadable_file');
    }
  }

  function add(kind: Kind, file: string, key: string, payload: object, row?: number): void {
    let known = keys.get(kind);
    if (!known) keys.set(kind, known = new Set());
    if (known.has(key)) {
      issue(file, 'duplicate_legacy_id', row);
      return;
    }
    known.add(key);
    const json = JSON.stringify(payload);
    records.push({
      id: 'legacy_' + sha(JSON.stringify([sourceId, kind, key])),
      file, kind, key, row, json, fingerprint: sha(json),
    });
  }

  function rows<T>(
    file: string,
    schema: z.ZodType<T>,
    consume: (record: T, row: number) => void,
  ): void {
    const data = read(file);
    if (data === undefined) return;
    if (!Array.isArray(data)) {
      issue(file, 'expected_array');
      return;
    }
    data.forEach((raw, index) => {
      const row = index + 1;
      const value = parse(schema, raw, file, row);
      if (value !== undefined) consume(value, row);
    });
  }

  const rawBots = read(configFile);
  if (missingFiles.includes(configFile)) {
    issue(configFile, 'bot_config_missing_check_override', undefined, botConfig === BOTS ? 'review' : 'error');
  }
  if (rawBots !== undefined) {
    const header = parse(BotFileHeader, rawBots, configFile);
    if (header) {
      const { bots, ...settings } = header;
      add('settings', configFile, 'settings', settings);
      bots.forEach((raw, index) => {
        const row = index + 1;
        const bot = parse(BotSchema, raw, configFile, row);
        if (!bot) return;
        if (!bot.workspace || !isAbsolute(bot.workspace)) {
          issue(configFile, 'default_workspace_needs_confirmation', row, 'review');
        }
        if (!configuredBots.has(bot.id)) configuredBots.set(bot.id, { bot, row });
        add('bot', configFile, bot.id, bot, row);
      });
      if (!enabledBot(header.teamLeader)) {
        issue(configFile, 'team_leader_unmapped', undefined, 'review');
      }
      for (const { bot, row } of configuredBots.values()) {
        if (bot.reviewBy && (bot.reviewBy === bot.id || !enabledBot(bot.reviewBy))) {
          issue(configFile, 'reviewer_needs_confirmation', row, 'review');
        }
      }
    }
  }

  const bindingKeys = new Set<string>();
  const nativeKeys = new Set<string>();
  rows(SESSIONS, LegacySession, (session, row) => {
    if (!session.botId || !enabledBot(session.botId)) {
      issue(SESSIONS, 'bot_binding_needs_confirmation', row, 'review');
    }
    let canonicalWorkspace: string | undefined;
    if (session.workspaceDir && isAbsolute(session.workspaceDir)) {
      try {
        const path = realpathSync.native(session.workspaceDir);
        if (statSync(path).isDirectory()) canonicalWorkspace = path;
      } catch {
        // Keep the original reference for review without treating it as a live workspace.
      }
    }
    if (!canonicalWorkspace) {
      issue(SESSIONS, 'workspace_needs_confirmation', row, 'review');
    }
    if (!sessionBots.has(session.id)) sessionBots.set(session.id, session.botId);
    const binding = JSON.stringify([session.botId, session.chatId, session.threadId]);
    if (bindingKeys.has(binding)) issue(SESSIONS, 'repeated_channel_binding', row, 'review');
    bindingKeys.add(binding);
    if (session.cliSessionId && session.workspaceDir) {
      const key = JSON.stringify([session.cliId, canonicalWorkspace ?? session.workspaceDir, session.cliSessionId]);
      if (nativeKeys.has(key)) issue(SESSIONS, 'repeated_native_session', row, 'review');
      nativeKeys.add(key);
    }
    add('session', SESSIONS, session.id, {
      ...session,
      migrationState: session.status === 'active' || session.status === 'creating'
        ? 'interrupted'
        : 'review_required',
    }, row);
  });

  function checkFlowLink(file: string, row: number, botId: string, sessionId: string): void {
    if (!enabledBot(botId) || sessionBots.get(sessionId) !== botId) {
      issue(file, 'flow_binding_needs_confirmation', row, 'review');
    }
  }

  rows(SPECS, LegacySpec, ({ token, ...spec }, row) => {
    checkFlowLink(SPECS, row, spec.botId, spec.sessionId);
    add('spec', SPECS, sha(token), { ...spec, migrationState: 'historical' }, row);
  });
  rows(APPROVALS, ApprovalFlowSchema, ({ token, ...approval }, row) => {
    checkFlowLink(APPROVALS, row, approval.botId, approval.sessionId);
    add('approval', APPROVALS, sha(token), {
      ...approval,
      status: approval.status === 'pending' ? 'invalidated' : approval.status,
      legacyStatus: approval.status,
      migrationState: 'historical',
    }, row);
  });
  rows(SCHEDULES, ScheduledTaskSchema, (schedule, row) => {
    issue(SCHEDULES, 'schedule_project_needs_confirmation', row, 'review');
    if (!enabledBot(schedule.targetBotId)) {
      issue(SCHEDULES, 'schedule_bot_needs_confirmation', row, 'review');
    }
    add('schedule', SCHEDULES, schedule.id, {
      ...schedule,
      status: schedule.status === 'active' ? 'paused' : schedule.status,
      legacyStatus: schedule.status,
    }, row);
  });
  rows(RUNS, ScheduledRunSchema, (run, row) => {
    if (!keys.get('schedule')?.has(run.scheduleId)) issue(RUNS, 'schedule_unmapped', row, 'review');
    add('schedule_run', RUNS, run.id, {
      ...run, status: run.status === 'running' ? 'interrupted' : run.status, legacyStatus: run.status,
    }, row);
  });

  const identities = read(IDENTITIES);
  if (identities !== undefined) {
    // Keys come from the old JSON object. Avoid reflecting them in error reports.
    if (!identities || typeof identities !== 'object' || Array.isArray(identities)) {
      issue(IDENTITIES, 'expected_object');
    } else {
      Object.entries(identities).forEach(([botId, raw], index) => {
        const row = index + 1;
        const identity = parse(BotIdentity, raw, IDENTITIES, row);
        if (identity) {
          if (!enabledBot(botId)) issue(IDENTITIES, 'identity_needs_confirmation', row, 'review');
          add('bot_identity', IDENTITIES, botId, { botId, ...identity }, row);
        }
      });
    }
  }

  let attachmentBytes = 0;
  let scannedEntries = 0;
  function inventory(path: string): void {
    const entries = readdirSync(path, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (scannedEntries >= MAX_ATTACHMENT_ENTRIES) return;
      scannedEntries += 1;
      const child = join(path, entry.name);
      const info = lstatSync(child);
      if (info.isDirectory()) {
        inventory(child);
      } else if (!info.isFile()) {
        issue(DOWNLOADS, 'non_regular_attachment_skipped', scannedEntries, 'review');
      } else if (info.size > MAX_ATTACHMENT_BYTES || attachmentBytes + info.size > MAX_ATTACHMENT_TOTAL) {
        issue(DOWNLOADS, 'attachment_quota_exceeded', scannedEntries, 'review');
      } else {
        attachmentBytes += info.size;
        const file = relative(source, child).split(sep).join('/');
        try {
          attachmentDigests.push([file, attachmentDigest(child, info)]);
          add('attachment', DOWNLOADS, file, { relativePath: file, sizeBytes: info.size }, scannedEntries);
        } catch {
          issue(DOWNLOADS, 'attachment_unreadable_or_changed', scannedEntries);
        }
      }
    }
  }

  try {
    const downloads = resolve(source, DOWNLOADS);
    const info = lstatSync(downloads, { throwIfNoEntry: false });
    if (info) {
      if (info.isDirectory() && realpathSync.native(downloads) === downloads) inventory(downloads);
      else issue(DOWNLOADS, 'unsafe_directory', undefined, 'review');
    }
    if (scannedEntries >= MAX_ATTACHMENT_ENTRIES) {
      issue(DOWNLOADS, 'attachment_inventory_limit', undefined, 'review');
    }
  } catch {
    issue(DOWNLOADS, 'attachment_inventory_failed', undefined, 'review');
  }

  if (Object.keys(files).length === 0 && records.length === 0) issue('.', 'no_legacy_files');
  const recordFingerprints = records.map((record) => [record.id, record.fingerprint]).sort();
  const fingerprint = sha(JSON.stringify({ files, recordFingerprints, attachmentDigests: attachmentDigests.sort() }));
  return { sourceDirectory: source, sourceId, fingerprint, files, missingFiles, issues, records, attachmentDigests };
}

export function legacyReport(plan: LegacyPlan) {
  const counts: Partial<Record<Kind, number>> = {};
  for (const record of plan.records) counts[record.kind] = (counts[record.kind] ?? 0) + 1;
  const pausedSchedules = plan.records.filter((record) =>
    record.kind === 'schedule' && JSON.parse(record.json).legacyStatus === 'active',
  ).map(({ id, row }) => ({ id, row }));
  return {
    sourceId: plan.sourceId,
    fingerprint: plan.fingerprint,
    files: plan.files,
    missingFiles: plan.missingFiles,
    counts,
    total: plan.records.length,
    pausedSchedules,
    blocked: plan.issues.some((issue) => issue.severity === 'error'),
    issues: plan.issues,
  };
}

export function applyLegacyImport(storage: StorageDatabase, plan: LegacyPlan) {
  checkMigrationTarget(plan, storage.directory);
  const report = legacyReport(plan);
  if (report.blocked) throw new Error('旧数据存在阻塞项，请先查看 --dry-run 报告');
  return storage.transaction(() => {
    const { db } = storage;
    const batch = db.prepare('SELECT 1 FROM legacy_import_batches WHERE source_id = ? AND fingerprint = ?');
    const alreadyImported = Boolean(batch.get(plan.sourceId, plan.fingerprint));
    if (!alreadyImported) {
      db.prepare(`
        INSERT INTO legacy_import_batches (source_id, fingerprint, imported_at, summary_json)
        VALUES (?, ?, ?, ?)
      `).run(plan.sourceId, plan.fingerprint, Date.now(), JSON.stringify(report));
    }
    const find = db.prepare('SELECT fingerprint, payload_json FROM legacy_records WHERE id = ?');
    const insert = db.prepare(`
      INSERT INTO legacy_records (id, source_id, source_file, kind, legacy_key, batch_fingerprint, fingerprint, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let inserted = 0;
    for (const record of plan.records) {
      const previous = find.get(record.id);
      if (previous) {
        if (typeof previous.payload_json !== 'string' || sha(previous.payload_json) !== previous.fingerprint) {
          throw new Error(`已导入记录校验不一致：${record.file} (${record.id})`);
        }
        if (previous.fingerprint !== record.fingerprint) {
          throw new Error(`旧记录内容已改变，整个批次未导入：${record.file} (${record.id})`);
        }
        continue;
      }
      if (alreadyImported) throw new Error(`已导入批次缺少记录：${record.file} (${record.id})`);
      insert.run(record.id, plan.sourceId, record.file, record.kind, record.key,
        plan.fingerprint, record.fingerprint, record.json);
      const written = find.get(record.id);
      if (written?.payload_json !== record.json || written.fingerprint !== record.fingerprint) {
        throw new Error(`导入记录写入校验失败：${record.file} (${record.id})`);
      }
      inserted += 1;
    }
    verifyDatabase(db);
    return { ...report, inserted, existing: plan.records.length - inserted, alreadyImported };
  });
}
