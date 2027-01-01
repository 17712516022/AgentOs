import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { after, test, type TestContext } from 'node:test';
import { createBackup, restoreBackup } from '../src/storage/backup.js';
import { DATABASE_FILE, openStorage, verifyDatabase } from '../src/storage/database.js';
import { applyLegacyImport, legacyReport, planLegacyImport } from '../src/storage/legacy.js';
import { SCHEMA_VERSION, migrateSchema } from '../src/storage/migrations.js';
import { createStorageRepository, type StorageRows } from '../src/storage/repository.js';
import { linkOrSkip } from './symlink.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/m0/legacy-source.json', import.meta.url), 'utf8'));
const cli = ['--import', 'tsx', 'src/storage-cli.ts'];

test('性能索引从上一版升级保留数据，并支持相同时间戳任务的正反排序', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrateSchema(db);
    db.exec(`DROP TABLE m6_team_tasks; DROP TABLE m6_team_run_members; DROP TABLE m6_team_runs;
      DROP TABLE m6_team_members; DROP TABLE m6_teams;
      DROP TABLE m2_task_dependencies;
      DROP TABLE m7_memories;
      DROP TABLE m8_outcome_archives;
      DROP TABLE m9_workflow_node_runs;
      DROP TABLE m9_workflow_runs;
      DROP TABLE m9_workflow_versions;
      DROP TABLE m9_workflows;
      DROP TABLE m10_creative_inbox;
      DROP TABLE m11_devices;
      DROP TABLE m11_device_pairing_codes;
      DROP TABLE m12_briefings;
      DROP TABLE m12_briefing_schedule;
      PRAGMA user_version = 12`);
    const repo = createStorageRepository(db);
    repo.insert('projects', project('p1'));
    repo.insert('sessions', session);
    repo.insert('tasks', task);
    repo.insert('tasks', { ...task, id: 't2' });
    migrateSchema(db);
    verifyDatabase(db);
    const first = 'SELECT id FROM tasks WHERE session_id=? ORDER BY created_at,rowid LIMIT 1';
    const last = 'SELECT id FROM tasks WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1';
    assert.equal(db.prepare(first).get('s1')?.id, 't1');
    assert.equal(db.prepare(last).get('s1')?.id, 't2');
    for (const sql of [first, last]) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all('s1').map(row => row.detail).join(' ');
      assert.match(plan, /tasks_by_session_created/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
    }
    assert.match(db.prepare('EXPLAIN QUERY PLAN SELECT type,occurred_at FROM events WHERE task_id=? ORDER BY seq')
      .all('t1').map(row => row.detail).join(' '), /events_by_task/);
  } finally { db.close(); }
});

const temporaryRoots: string[] = [];
// Windows cannot remove an open SQLite file, so remove temporary roots after every
// test-level cleanup hook (which closes storages) has finished.
after(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});
function temporary(_t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'agentos-m1-'));
  temporaryRoots.push(root);
  return root;
}

function legacySource(root: string): string {
  const source = join(root, 'old');
  for (const [file, contents] of Object.entries(fixture)) {
    const path = join(source, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(contents));
  }
  mkdirSync(join(source, 'data/downloads'));
  writeFileSync(join(source, 'data/downloads/sample.txt'), 'synthetic attachment');
  writeFileSync(join(source, '.env'), 'DEMO_APP_SECRET=SYNTHETIC_VALUE_MUST_NOT_MIGRATE');
  return source;
}

function sourceHashes(source: string): string[] {
  return [...Object.keys(fixture), 'data/downloads/sample.txt', '.env'].map((file) =>
    createHash('sha256').update(readFileSync(join(source, file))).digest('hex'));
}

const project = (id: string): StorageRows['projects'] => ({
  id, slug: id, name: id, workspace_root: '/synthetic/' + id,
  status: 'active', version: 1, created_at: 1, updated_at: 1,
});
const session: StorageRows['sessions'] = {
  id: 's1', project_id: 'p1', runtime_id: 'codex', execution_env: 'local',
  workspace: '/synthetic/p1', native_session_id: 'native-1', status: 'open', created_at: 1,
};
const task: StorageRows['tasks'] = {
  id: 't1', project_id: 'p1', session_id: 's1', title: 'Task', description: 'Synthetic',
  state: 'queued', version: 1, created_at: 1,
};
const run: StorageRows['task_runs'] = {
  id: 'r1', project_id: 'p1', task_id: 't1', session_id: 's1', attempt_no: 1,
  state: 'queued', config_snapshot_json: '{}', created_at: 1,
};
const event: StorageRows['events'] = {
  event_id: 'e1', type: 'task.queued', schema_version: 1, project_id: 'p1',
  task_id: 't1', run_id: 'r1', correlation_id: 't1', payload_json: '{}', occurred_at: 1,
};

test('SQLite 建库启用 WAL 和外键；事务、跨项目关系和重复活跃 Run 约束生效', (t) => {
  const base = join(temporary(t), 'db');
  const storage = openStorage(base);
  t.after(() => storage.close());
  assert.equal(storage.db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
  assert.equal(storage.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(storage.db.prepare('PRAGMA synchronous').get()?.synchronous, 2);
  assert.equal(storage.db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
  const repo = createStorageRepository(storage.db);
  storage.transaction(() => {
    repo.insert('projects', project('p1'));
    repo.insert('projects', project('p2'));
    repo.insert('sessions', session);
    repo.insert('tasks', task);
    repo.insert('task_runs', run);
    repo.insert('artifacts', {
      id: 'a1', task_id: 't1', run_id: 'r1', kind: 'report', ref: 'reports/check.txt',
      title: '隔离测试', created_at: 1,
    });
    repo.insert('events', event);
  });
  assert.equal(repo.get('artifacts', 'a1')?.run_id, 'r1');
  assert.equal(repo.eventsAfter(0)[0]?.event_id, 'e1');
  assert.deepEqual(repo.eventsAfter(1), []);
  assert.throws(() => repo.insert('sessions', { ...session, id: 's2' }), /UNIQUE/);
  assert.throws(() => repo.insert('tasks', { ...task, id: 't2', project_id: 'p2' }), /FOREIGN KEY/);
  assert.throws(() => repo.insert('task_runs', { ...run, id: 'r2', attempt_no: 2 }), /UNIQUE/);
  assert.throws(() => storage.transaction(() => {
    repo.insert('projects', project('roll-back'));
    repo.insert('events', { ...event, event_id: 'invalid', task_id: 'unknown' });
  }), /FOREIGN KEY/);
  assert.equal(repo.get('projects', 'roll-back'), undefined);
  verifyDatabase(storage.db);
  storage.close();
  const reopened = openStorage(base);
  try {
    assert.equal(createStorageRepository(reopened.db).get('sessions', 's1')?.native_session_id, 'native-1');
  } finally {
    reopened.close();
  }
});

test('跨进程锁拒绝第二实例；原进程异常退出后恢复，未提交写入回滚', { timeout: 10_000 }, async (t) => {
  const root = temporary(t);
  const directory = join(root, 'db');
  const script = [
    "import { openStorage } from './src/storage/database.ts';",
    "const storage = openStorage(process.argv[1]);",
    "storage.db.exec(\"BEGIN IMMEDIATE; INSERT INTO projects VALUES ('crash','crash','Crash','/tmp','active',1,1,1);\");",
    "console.log('locked'); setInterval(() => {}, 1000);",
  ].join('\n');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, directory], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'close');
  const output = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', (part) => { stderr += part.toString(); });
  try {
    const first = await Promise.race([once(output, 'line'), exit.then(() => [stderr])]);
    assert.equal(first[0], 'locked');
    assert.throws(() => openStorage(directory), /另一个 Agent OS/);
  } finally {
    child.kill('SIGKILL');
    output.close();
    await exit;
  }
  const recovered = openStorage(directory);
  try {
    assert.equal(createStorageRepository(recovered.db).get('projects', 'crash'), undefined);
    verifyDatabase(recovered.db);
  } finally {
    recovered.close();
  }
});

test('迁移预演只读；导入保留会话，旧审批失效，重复导入稳定且无新行', (t) => {
  const root = temporary(t);
  const source = legacySource(root);
  const target = join(root, 'new');
  const before = sourceHashes(source);
  const dryRun = execFileSync(process.execPath, [...cli, 'migrate', '--dry-run', '--source', source], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const dry = JSON.parse(dryRun);
  assert.equal(dry.blocked, false);
  assert.equal(dry.total, 12);
  assert.equal(existsSync(target), false);
  assert.doesNotMatch(dryRun, /synthetic-native-id|SYNTHETIC_.*MUST_NOT_MIGRATE/);
  const args = [...cli, 'migrate', '--apply', '--source', source, '--target', target];
  const apply = (fingerprint: string) => spawnSync(process.execPath, [
    ...args, '--expect-fingerprint', fingerprint,
  ], { encoding: 'utf8' });
  assert.equal(apply('stale').status, 1);
  assert.equal(existsSync(target), false);
  const initial = apply(dry.fingerprint);
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(JSON.parse(initial.stdout).inserted, 12);
  const repeated = apply(dry.fingerprint);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual([JSON.parse(repeated.stdout).inserted, JSON.parse(repeated.stdout).existing], [0, 12]);
  assert.deepEqual(sourceHashes(source), before);

  const storage = openStorage(target);
  t.after(() => storage.close());
  const stored = storage.db.prepare('SELECT * FROM legacy_records ORDER BY id').all();
  assert.equal(stored.length, 12);
  assert.deepEqual(stored.map((row) => row.id), planLegacyImport(source).records.map((row) => row.id).sort());
  assert.doesNotMatch(JSON.stringify(stored), /SYNTHETIC_.*MUST_NOT_MIGRATE/);
  const get = (kind: string, key?: string) => JSON.parse(String(stored.find((row) =>
    row.kind === kind && (key === undefined || row.legacy_key === key))?.payload_json));
  assert.equal(get('session', 'old-session-a').cliSessionId, 'synthetic-native-id');
  assert.equal(get('session', 'old-session-a').threadId, 'synthetic-thread');
  assert.equal(get('session', 'old-session-b').migrationState, 'interrupted');
  assert.equal(get('session', 'older-session').botId, undefined);
  assert.equal(get('approval').status, 'invalidated');
  assert.equal(get('approval').legacyStatus, 'pending');
  assert.equal(get('schedule').status, 'paused');
  assert.equal(get('schedule_run').status, 'interrupted');
  assert.equal(get('spec').collaboration.round, 1);
  assert.equal(get('bot', 'demo-dev').appSecretEnv, 'DEMO_APP_SECRET');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM sessions').get()?.n, 0);
});

test('重复 ID、坏 JSON、符号链接和旧目录写入都会被拒绝，源文件保持不变', (t) => {
  const root = temporary(t);
  const source = legacySource(root);
  const sessions = fixture['data/sessions.json'];
  writeFileSync(join(source, 'data/sessions.json'), JSON.stringify([...sessions, sessions[0]]));
  writeFileSync(join(source, 'data/approval-flows.json'), '{bad json');
  rmSync(join(source, 'data/bot-identities.json'));
  const hasLink = linkOrSkip(join(source, '.env'), join(source, 'data/bot-identities.json'));
  const plan = planLegacyImport(source);
  assert.equal(legacyReport(plan).blocked, true);
  for (const code of ['duplicate_legacy_id', 'invalid_json', ...(hasLink ? ['unsafe_file'] : [])]) {
    assert.equal(plan.issues.some((issue) => issue.code === code), true);
  }
  const target = join(root, 'new');
  const blocked = spawnSync(process.execPath, [...cli, 'migrate', '--apply', '--source', source, '--target', target], {
    encoding: 'utf8',
  });
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(join(source, 'data/approval-flows.json'), 'utf8'), '{bad json');

  const clean = legacySource(join(root, 'clean'));
  const alias = join(root, 'alias');
  linkOrSkip(join(clean, 'data'), alias, 'dir');
  const unsafe = spawnSync(process.execPath, [
    ...cli, 'migrate', '--apply', '--source', clean, '--target', join(alias, 'v2'),
  ], { encoding: 'utf8' });
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /必须与旧版目录/);
  assert.equal(existsSync(join(clean, 'data/v2')), false);
});

test('导入写到一半报错时批次及记录整体回滚；源记录改动不会覆盖已有内容', (t) => {
  const root = temporary(t);
  const source = legacySource(root);
  const storage = openStorage(join(root, 'new'));
  t.after(() => storage.close());
  storage.db.exec(`
    CREATE TRIGGER test_fail BEFORE INSERT ON legacy_records
    WHEN new.kind = 'schedule'
    BEGIN SELECT RAISE(ABORT, 'simulated import failure'); END;
  `);
  assert.throws(() => applyLegacyImport(storage, planLegacyImport(source)), /simulated import failure/);
  for (const table of ['legacy_records', 'legacy_import_batches']) {
    assert.equal(storage.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
  }
  storage.db.exec('DROP TRIGGER test_fail');
  assert.equal(applyLegacyImport(storage, planLegacyImport(source)).inserted, 12);
  const bots = structuredClone(fixture['config/bots.json']);
  bots.bots[0].role = 'changed in source';
  writeFileSync(join(source, 'config/bots.json'), JSON.stringify(bots));
  assert.throws(() => applyLegacyImport(storage, planLegacyImport(source)), /旧记录内容已改变/);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM legacy_import_batches').get()?.n, 1);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM legacy_records').get()?.n, 12);
});

test('备份包含 WAL 数据并可独立恢复；拒绝覆盖、坏校验和及外键异常', async (t) => {
  const root = temporary(t);
  const source = legacySource(root);
  const storage = openStorage(join(root, 'new'));
  t.after(() => storage.close());
  applyLegacyImport(storage, planLegacyImport(source));
  createStorageRepository(storage.db).insert('projects', project('backup-project'));
  assert.ok(statSync(join(storage.directory, DATABASE_FILE + '-wal')).size > 0);
  const bundle = join(root, 'backup');
  const manifest = await createBackup(storage, bundle);
  assert.deepEqual(manifest.fileAssets?.map(({ ref }) => ref), ['data/downloads/sample.txt']);
  assert.deepEqual(readdirSync(bundle).sort(), [DATABASE_FILE, 'manifest.json']);
  if (process.platform !== 'win32') assert.equal(statSync(join(bundle, DATABASE_FILE)).mode & 0o077, 0);
  const restored = join(root, 'restored');
  await restoreBackup(bundle, restored);
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  const afterRestore = openStorage(restored);
  try {
    assert.equal(createStorageRepository(afterRestore.db).get('projects', 'backup-project')?.id, 'backup-project');
    assert.equal(afterRestore.db.prepare('SELECT count(*) AS n FROM legacy_records').get()?.n, 12);
    verifyDatabase(afterRestore.db);
  } finally {
    afterRestore.close();
  }
  await assert.rejects(restoreBackup(bundle, restored), { code: 'EEXIST' });
  await assert.rejects(createBackup(storage, bundle), { code: 'EEXIST' });

  const snapshot = join(bundle, DATABASE_FILE);
  const corruptDir = join(root, 'corrupt');
  appendFileSync(snapshot, 'modified');
  await assert.rejects(restoreBackup(bundle, corruptDir), /校验和不匹配/);
  assert.equal(existsSync(corruptDir), false);

  const invalid = join(root, 'invalid');
  await createBackup(storage, invalid);
  const invalidFile = join(invalid, DATABASE_FILE);
  const manual = new DatabaseSync(invalidFile, { enableForeignKeyConstraints: false });
  manual.exec("INSERT INTO sessions VALUES ('bad','missing','codex','local','/tmp',NULL,'open',1)");
  manual.close();
  const invalidManifest = {
    ...manifest,
    database: { file: DATABASE_FILE, sha256: createHash('sha256').update(readFileSync(invalidFile)).digest('hex') },
  };
  writeFileSync(join(invalid, 'manifest.json'), JSON.stringify(invalidManifest));
  await assert.rejects(restoreBackup(invalid, corruptDir), /外键检查失败/);
  assert.equal(existsSync(corruptDir), false);
});

test('从 V1 升级时保留已有项目；拒绝接管其他应用的 SQLite 文件', (t) => {
  const root = temporary(t);
  const directory = join(root, 'old-schema');
  const v1 = openStorage(directory);
  createStorageRepository(v1.db).insert('projects', project('existing'));
    v1.db.exec('DROP INDEX tasks_by_session_created; DROP INDEX events_by_task; DROP TABLE m6_team_tasks; DROP TABLE m6_team_run_members; DROP TABLE m6_team_runs; DROP TABLE m6_team_members; DROP TABLE m6_teams; DROP TABLE m5_legacy_bot_agents; DROP TABLE m5_feishu_channels; DROP TABLE m5_agent_skills; DROP TABLE m5_session_agents; DROP TABLE m5_agent_revisions; DROP TABLE m5_agents; DROP TABLE security_audit; DROP TABLE m4_legacy_schedules; DROP TABLE m4_legacy_creates; DROP TABLE m4_deliveries; DROP TABLE m4_delivery_cursor; DROP TABLE m4_inbox; DROP TABLE m4_topic_tasks; DROP TABLE m4_topics; DROP TABLE m3_notifications; DROP TABLE m3_outbox; DROP TABLE m3_schedule_firings; DROP TABLE m3_schedules; DROP TABLE m3_approvals; DROP TABLE m3_reviews; DROP TABLE m3_plan_jobs; DROP TABLE m3_plans; DROP TABLE m3_task_policy; DROP TABLE m2_requests; DROP TABLE m2_runs; DROP TABLE m2_task_dependencies; DROP TABLE m2_tasks; DROP TABLE m7_memories; DROP TABLE m8_outcome_archives; DROP TABLE m9_workflow_node_runs; DROP TABLE m9_workflow_runs; DROP TABLE m9_workflow_versions; DROP TABLE m9_workflows; DROP TABLE m10_creative_inbox; DROP TABLE m11_devices; DROP TABLE m11_device_pairing_codes; DROP TABLE m12_briefings; DROP TABLE m12_briefing_schedule; DROP TABLE legacy_records; DROP TABLE legacy_import_batches; PRAGMA user_version = 1');
  v1.close();
  const oldFile = join(directory, DATABASE_FILE);
  const oldBytes = readFileSync(oldFile);
  const inspected = execFileSync(process.execPath, [...cli, 'verify', '--source', directory], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(JSON.parse(inspected).schemaVersion, 1);
  assert.deepEqual(readFileSync(oldFile), oldBytes);

  const upgraded = openStorage(directory);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
    assert.equal(createStorageRepository(upgraded.db).get('projects', 'existing')?.id, 'existing');
    assert.equal(upgraded.db.prepare('SELECT count(*) AS n FROM legacy_records').get()?.n, 0);
    verifyDatabase(upgraded.db);
  } finally {
    upgraded.close();
  }

  const other = join(root, 'other');
  mkdirSync(other, { mode: 0o700 });
  const file = join(other, DATABASE_FILE);
  writeFileSync(file, '', { mode: 0o600 });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE other_application(id TEXT)');
  db.close();
  const before = readFileSync(file);
  assert.throws(() => openStorage(other), /其他应用/);
  assert.deepEqual(readFileSync(file), before);
});

test('verify 和 backup 只读打开已有快照，拒绝空数据库和残缺 schema', (t) => {
  const root = temporary(t);
  const directory = join(root, 'db');
  mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, DATABASE_FILE);
  writeFileSync(file, '', { mode: 0o600 });
  const command = (name: string, ...args: string[]) => spawnSync(process.execPath, [
    ...cli, name, '--source', directory, ...args,
  ], { encoding: 'utf8' });
  const backupDir = join(root, 'backup');
  assert.equal(command('verify').status, 1);
  assert.equal(command('backup', '--target', backupDir).status, 1);
  assert.equal(statSync(file).size, 0);
  assert.equal(existsSync(backupDir), false);

  const storage = openStorage(directory);
  try {
    createStorageRepository(storage.db).insert('projects', project('wal-project'));
    const verified = command('verify');
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).counts.projects, 1);
    const snapshot = command('backup', '--target', backupDir);
    assert.equal(snapshot.status, 0, snapshot.stderr);
    storage.db.exec('DROP INDEX sessions_native_id');
    assert.match(command('verify').stderr, /缺少或改动了必需/);
    assert.match(command('backup', '--target', join(root, 'broken')).stderr, /缺少或改动了必需/);
  } finally {
    storage.close();
  }
  assert.throws(() => openStorage(directory), /缺少或改动了必需/);
});

test('异步事务回调在运行前被拒绝', async (t) => {
  const storage = openStorage(join(temporary(t), 'db'));
  t.after(() => storage.close());
  const repo = createStorageRepository(storage.db);
  const operation = async () => {
    await Promise.resolve();
    repo.insert('projects', project('late'));
  };
  // @ts-expect-error Exercise the runtime guard for JS callers as well.
  assert.throws(() => storage.transaction(operation), /必须同步/);
  await Promise.resolve();
  assert.equal(repo.get('projects', 'late'), undefined);
});

test('迁移识别真实工作目录、跨 Bot 关联、等大小附件变化和配置覆盖', (t) => {
  const root = temporary(t);
  const source = legacySource(root);
  const actual = join(root, 'project');
  mkdirSync(actual);
  const alias = join(root, 'project-alias');
  linkOrSkip(actual, alias, 'dir');
  const sessions = structuredClone(fixture['data/sessions.json']);
  sessions[0].workspaceDir = actual;
  sessions[1].workspaceDir = alias;
  sessions[1].cliSessionId = sessions[0].cliSessionId;
  writeFileSync(join(source, 'data/sessions.json'), JSON.stringify(sessions));
  rmSync(join(source, 'config/bots.json'));
  const bots = structuredClone(fixture['config/bots.json']);
  bots.bots[1].enabled = true;
  writeFileSync(join(source, 'config/custom.json'), JSON.stringify(bots));
  const approvals = structuredClone(fixture['data/approval-flows.json']);
  approvals[0].botId = 'demo-review';
  writeFileSync(join(source, 'data/approval-flows.json'), JSON.stringify(approvals));

  assert.ok(planLegacyImport(source).issues.some(({ code }) => code === 'bot_config_missing_check_override'));
  const dry = planLegacyImport(source, undefined, 'config/custom.json');
  for (const code of ['repeated_native_session', 'flow_binding_needs_confirmation']) {
    assert.ok(dry.issues.some((issue) => issue.code === code));
  }
  assert.equal(legacyReport(dry).pausedSchedules.length, 1);
  assert.equal(dry.records.filter((record) => record.kind === 'bot').length, 2);
  writeFileSync(join(source, 'data/downloads/sample.txt'), 'synthetic attachmenT');
  assert.notEqual(planLegacyImport(source, undefined, 'config/custom.json').fingerprint, dry.fingerprint);

  const caseAlias = join(source, 'Data');
  if (existsSync(caseAlias)) {
    const attempted = spawnSync(process.execPath, [
      ...cli, 'migrate', '--apply', '--source', source, '--bots-config', 'config/custom.json',
      '--target', join(caseAlias, 'v2'),
    ], { encoding: 'utf8' });
    assert.equal(attempted.status, 1);
    assert.match(attempted.stderr, /必须与旧版目录/);
    assert.equal(existsSync(join(source, 'data/v2')), false);
  }

  const specs = structuredClone(fixture['data/product-spec-flows.json']);
  specs[0].request = { title: 'Test', summary: 'Test', deliveryMode: 'lark-doc', documentUrl: 'not-a-url' };
  writeFileSync(join(source, 'data/product-spec-flows.json'), JSON.stringify(specs));
  const malformed = planLegacyImport(source, undefined, 'config/custom.json');
  assert.ok(malformed.issues.some(({ code, file, row, fields }) =>
    code === 'invalid_schema' && file === 'data/product-spec-flows.json' && row === 1 &&
    fields?.includes('request.documentUrl')));
});

test('重复迁移发现缺行或内容不符，不把损坏的历史误报为完整', (t) => {
  const root = temporary(t);
  const plan = planLegacyImport(legacySource(root));
  const storage = openStorage(join(root, 'db'));
  t.after(() => storage.close());
  applyLegacyImport(storage, plan);
  storage.db.exec("UPDATE legacy_records SET payload_json = '{}' WHERE kind = 'settings'");
  assert.throws(() => applyLegacyImport(storage, plan), /校验不一致/);
  storage.db.exec("DELETE FROM legacy_records WHERE kind = 'settings'");
  assert.throws(() => applyLegacyImport(storage, plan), /批次缺少记录/);
});

test('旧 JSON 备份可校验恢复，保留原始字节和附件摘要，排除 .env 及附件原件', (t) => {
  const root = temporary(t);
  const source = legacySource(root);
  const bundle = join(root, 'old-backup');
  const restored = join(root, 'old-restored');
  const command = (mode: string, input: string, output: string) => spawnSync(process.execPath, [
    ...cli, mode, '--source', input, '--target', output,
  ], { encoding: 'utf8' });
  const before = sourceHashes(source);
  const result = command('backup-legacy', source, bundle);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { verified: true, files: 7, attachmentsInventoried: 1 });
  assert.equal(JSON.parse(readFileSync(join(bundle, 'agentos-legacy-manifest.json'), 'utf8'))
    .attachmentInventory[0].sha256, before[7]);
  for (const file of ['.env', 'data/downloads/sample.txt']) assert.equal(existsSync(join(bundle, file)), false);
  const restore = command('restore-legacy', bundle, restored);
  assert.equal(restore.status, 0, restore.stderr);
  for (const file of Object.keys(fixture)) {
    assert.deepEqual(readFileSync(join(restored, file)), readFileSync(join(source, file)));
    if (process.platform !== 'win32') assert.equal(statSync(join(restored, file)).mode & 0o077, 0);
  }
  assert.deepEqual(sourceHashes(source), before);
  appendFileSync(join(bundle, 'data/sessions.json'), 'tampered');
  const tampered = join(root, 'tampered');
  const rejected = command('restore-legacy', bundle, tampered);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /校验和不匹配/);
  assert.equal(existsSync(tampered), false);
});
