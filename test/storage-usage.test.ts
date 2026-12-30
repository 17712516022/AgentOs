import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStorage, openStorageSnapshot } from '../src/storage/database.js';
import { applyPrune, planPrune, storageUsage } from '../src/storage/usage.js';

test('存储占用统计与安全清理', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-usage-'));
  const data = join(root, 'data');
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const taskId = '22222222-2222-4222-8222-222222222222';
  const storage = openStorage(data);
  storage.db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('project', 'project', '项目', '/tmp', 'active', 1, 1, 1);
  storage.db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sessionId, 'project', 'deepseek', 'local', join(data, 'worktrees', sessionId), 'native-old', 'closed', 1);
  storage.db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(taskId, 'project', sessionId, '旧任务', '描述', 'completed', 1, 1);
  storage.close();

  const worktree = join(data, 'worktrees', sessionId);
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, 'README.md'), 'hello');
  const history = join(data, 'deepseek-history');
  mkdirSync(history, { recursive: true });
  const historyFile = join(history, 'native-old.json');
  writeFileSync(historyFile, '[]');
  const old = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(historyFile, old, old);
  mkdirSync(join(data, 'backups'), { recursive: true });
  writeFileSync(join(data, 'backups', 'keep.txt'), 'keep');

  const db = openStorageSnapshot(data);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  const usage = await storageUsage(db, data);
  assert.equal(usage.worktrees.files, 1);
  assert.equal(usage['deepseek-history'].files, 1);
  assert.equal(usage.counts.tasks, 1);

  const plan = await planPrune(db, data, { olderThanDays: 30, worktrees: true, history: true });
  assert.equal(plan.worktrees.length, 1);
  assert.equal(plan.history.length, 1);
  const result = await applyPrune(data, plan);
  assert.equal(result.removed, 2);
  assert.equal(existsSync(worktree), false);
  assert.equal(existsSync(historyFile), false);
  assert.equal(existsSync(join(data, 'backups', 'keep.txt')), true);
});
