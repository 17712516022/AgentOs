import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { runMaintenance } from '../src/v2/maintenance.js';

const day = 86_400_000;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const backupId = (offset: number) => String(Date.now() - offset).padStart(13, '0') + '-' + id(offset);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agentos-maintenance-'));
  const data = join(root, 'data');
  const storage = openStorage(data);
  const sessionId = id(1);
  storage.db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('project', 'project', '项目', '/tmp', 'active', 1, 1, 1);
  storage.db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sessionId, 'project', 'deepseek', 'local', join(data, 'worktrees', sessionId), 'native-old', 'closed', 1);
  storage.db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id(2), 'project', sessionId, '旧任务', '描述', 'completed', 1, Date.now() - 40 * day);
  return { root, data, storage, sessionId };
}

test('自动维护清理过期副本、历史与多余备份并提示占用', async (t) => {
  const { root, data, storage, sessionId } = fixture();
  t.after(() => { storage.close(); rmSync(root, { recursive: true, force: true }); });

  const worktree = join(data, 'worktrees', sessionId);
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, 'README.md'), 'hello');
  const history = join(data, 'deepseek-history');
  mkdirSync(history, { recursive: true });
  const historyFile = join(history, 'native-old.json');
  writeFileSync(historyFile, '[]');
  const old = new Date(Date.now() - 40 * day);
  utimesSync(historyFile, old, old);

  const backups = join(data, 'backups');
  mkdirSync(backups, { recursive: true });
  for (let index = 0; index < 7; index += 1) mkdirSync(join(backups, backupId(index + 1)));
  mkdirSync(join(backups, 'not-a-backup'));
  writeFileSync(join(backups, 'keep.txt'), 'keep');

  const logs: string[] = [];
  const report = await runMaintenance(storage, {
    warnBytes: 1, pruneDays: 30, keepBackups: 5, log: (message) => logs.push(message),
  });

  assert.equal(report.worktrees, 1);
  assert.equal(report.history, 1);
  assert.equal(report.backups, 2);
  assert.equal(report.warned, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(existsSync(historyFile), false);
  assert.equal(logs.some((line) => line.includes('存储清理完成')), true);
  assert.equal(logs.some((line) => line.includes('存储占用')), true);

  const remaining = readdirSync(backups);
  assert.equal(remaining.filter((name) => /^\d{13}-/.test(name)).length, 5);
  assert.equal(remaining.includes('not-a-backup'), true);
  assert.equal(remaining.includes('keep.txt'), true);
});

test('维护参数为 0 时关闭对应行为', async (t) => {
  const { root, data, storage, sessionId } = fixture();
  t.after(() => { storage.close(); rmSync(root, { recursive: true, force: true }); });

  const worktree = join(data, 'worktrees', sessionId);
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, 'README.md'), 'hello');
  const backups = join(data, 'backups');
  mkdirSync(backups, { recursive: true });
  for (let index = 0; index < 3; index += 1) mkdirSync(join(backups, backupId(index + 1)));

  const report = await runMaintenance(storage, {
    warnBytes: 0, pruneDays: 0, keepBackups: 0, log: () => undefined,
  });

  assert.equal(report.warned, false);
  assert.equal(report.worktrees, 0);
  assert.equal(report.backups, 0);
  assert.equal(existsSync(worktree), true);
  assert.equal(readdirSync(backups).length, 3);
});
