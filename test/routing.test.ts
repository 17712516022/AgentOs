import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import { selectRuntime } from '../src/v2/routing.js';
import type { Runtime, RuntimeResult } from '../src/v2/runtime.js';
import { realpath } from '../src/v2/workspace.js';

const runtime = (id: string, available = true): Runtime => ({
  id, label: id, available, version: 'test',
  run: (input) => new Promise<RuntimeResult>((_, reject) => {
    input.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
  }),
});

function makeRepo(path: string) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'note.txt'), 'original\n');
  for (const args of [['init', '-q'], ['add', 'note.txt'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']]) {
    execFileSync('git', args, { cwd: path });
  }
}

test('路由按负载选择，负载相同按优先级，全部不可用时给出兜底', () => {
  const runtimes = [
    { id: 'deepseek', available: true },
    { id: 'claude', available: true },
    { id: 'codex', available: false },
  ];
  const priority = ['deepseek', 'claude', 'codex'];
  assert.equal(selectRuntime(runtimes, { routing: 'load', priority })?.id, 'deepseek');
  assert.equal(selectRuntime(runtimes, { routing: 'load', priority, load: { deepseek: 2 } })?.id, 'claude');
  assert.equal(selectRuntime(runtimes, { routing: 'priority', priority: ['claude', 'deepseek'] })?.id, 'claude');
  assert.equal(selectRuntime([], { routing: 'load' }), undefined);
  assert.equal(selectRuntime(runtimes.map((item) => ({ ...item, available: false })),
    { routing: 'load', priority: ['claude'] })?.id, 'claude');
});

test('未指定执行器时新会话按当前负载分摊到可用执行器', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-routing-'));
  const allowed = join(root, 'repos');
  const projectPath = join(allowed, 'project');
  makeRepo(projectPath);
  const storage = openStorage(join(root, 'db'));
  const bench = new Workbench(storage, [runtime('deepseek'), runtime('claude')],
    [await realpath(allowed)], Date.now, { runtimeRouting: 'load' });
  t.after(async () => {
    await bench.shutdown();
    storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  const project = await bench.register(projectPath);
  const create = (title: string, key: string) =>
    bench.create({ projectId: project.id, title, description: title, paths: ['note.txt'], acceptance: '' }, key);
  const runtimeOf = (taskId: string) => storage.db.prepare(
    'SELECT runtime_id FROM sessions WHERE id = (SELECT session_id FROM tasks WHERE id = ?)',
  ).get(taskId)?.runtime_id;

  const first = create('first', 'routing-key-1').id;
  const second = create('second', 'routing-key-2').id;
  assert.equal(runtimeOf(first), 'deepseek');
  assert.equal(runtimeOf(second), 'claude');
  // 1:1 时按优先级选择 deepseek，此时 deepseek 有 2 个在途任务、claude 有 1 个，
  // 下一项应分给负载较低的 claude，而不是继续按优先级堆到 deepseek。
  const third = create('third', 'routing-key-3').id;
  const fourth = create('fourth', 'routing-key-4').id;
  assert.equal(runtimeOf(third), 'deepseek');
  assert.equal(runtimeOf(fourth), 'claude');
});
