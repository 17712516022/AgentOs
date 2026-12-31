import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import type { Runtime, RuntimeRequest, RuntimeResult } from '../src/v2/runtime.js';
import { listen } from '../src/v2/server.js';
import { realpath } from '../src/v2/workspace.js';

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (check()) return;
    await wait(20);
  }
  assert.fail('状态等待超时');
}

function makeRepo(path: string) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'note.txt'), 'original\n');
  for (const args of [['init', '-q'], ['add', 'note.txt'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']]) {
    execFileSync('git', args, { cwd: path });
  }
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agentos-outcomes-'));
  const allowed = join(root, 'repos');
  for (const name of ['a', 'b']) makeRepo(join(allowed, name));
  const calls: { input: RuntimeRequest; complete: (result: RuntimeResult) => void; fail: (error: Error) => void }[] = [];
  const runtime: Runtime = {
    id: 'test', label: 'Controlled Runtime', version: 'fixture', available: true,
    run: (input) => new Promise((complete, fail) => {
      calls.push({ input, complete, fail });
      input.signal.addEventListener('abort', () => fail(input.signal.reason), { once: true });
    }),
  };
  const storage = openStorage(join(root, 'db'));
  const bench = new Workbench(storage, runtime, [await realpath(allowed)]);
  const { origin, token, server, closeRealtime } = await listen(bench, 0);
  t.after(async () => {
    await bench.shutdown();
    closeRealtime();
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await drained;
    storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  const project = await bench.register(join(allowed, 'a'));
  const otherProject = await bench.register(join(allowed, 'b'));
  const request = (path: string, method = 'GET', data?: object, key?: string) => fetch(origin + '/api/v1' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const create = async (title: string, projectId = project.id) => {
    const response = await request('/tasks', 'POST', {
      projectId, title, description: 'Task ' + title, paths: ['note.txt'], acceptance: '',
    }, randomUUID());
    assert.equal(response.status, 202, await response.clone().text());
    return String((await response.json()).id);
  };
  return { root, bench, calls, request, project, otherProject, create };
}

test('成果中心列出待验收与已验收成果，并支持归档与取消归档', async (t) => {
  const f = await setup(t);
  const task = await f.create('成果任务');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '完成成果中心',
    edits: [{ path: 'note.txt', content: 'updated\n' }] });
  await until(() => f.bench.detail(task).task.state === 'review_required');

  const other = await f.create('其他项目任务', f.otherProject.id);
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '其他项目成果', edits: [] });
  await until(() => f.bench.detail(other).task.state === 'review_required');

  let pending = await f.request('/outcomes?state=review_required&archived=false');
  assert.equal(pending.status, 200);
  let data = await pending.json();
  assert.equal(data.items.length, 2);
  const item = data.items.find((entry: { id: string }) => entry.id === task);
  assert.ok(item);
  assert.equal(item.summary, '完成成果中心');
  assert.deepEqual(item.files, ['note.txt']);
  assert.equal(item.checks.length, 2);
  assert.equal(item.projectName, f.project.name);
  assert.equal(item.runtime.label, 'Controlled Runtime');
  assert.equal(item.archivedAt, null);
  assert.equal(item.runId, f.bench.detail(task).runs[0].id);
  assert.equal(data.nextOffset, null);

  const forProject = await (await f.request('/outcomes?project=' + f.project.id)).json();
  assert.deepEqual(forProject.items.map((entry: { id: string }) => entry.id), [task]);

  const version = f.bench.detail(task).task.version;
  const rejected = await f.request('/tasks/' + task, 'POST', { command: 'archive', version });
  assert.equal(rejected.status, 409);
  assert.equal(f.bench.detail(task).capabilities.archive, false);

  const accepted = await f.request('/tasks/' + task, 'POST', { command: 'accept', version });
  assert.equal(accepted.status, 200);
  const acceptedDetail = f.bench.detail(task);
  assert.equal(acceptedDetail.task.state, 'completed');
  assert.equal(acceptedDetail.capabilities.archive, true);
  assert.equal(acceptedDetail.capabilities.unarchive, false);
  assert.equal(acceptedDetail.archivedAt, null);
  const acceptedList = await (await f.request('/outcomes?state=completed&archived=false')).json();
  assert.deepEqual(acceptedList.items.map((entry: { id: string }) => entry.id), [task]);

  const archived = await f.request('/tasks/' + task, 'POST', {
    command: 'archive', version: acceptedDetail.task.version,
  });
  assert.equal(archived.status, 200);
  const archivedDetail = f.bench.detail(task);
  assert.ok(archivedDetail.archivedAt > 0);
  assert.equal(archivedDetail.capabilities.archive, false);
  assert.equal(archivedDetail.capabilities.unarchive, true);
  assert.ok(archivedDetail.task.version > acceptedDetail.task.version);
  assert.equal(f.bench.overview().tasks.some((entry) => entry.id === task), false);
  const archivedList = await (await f.request('/outcomes?archived=true')).json();
  assert.ok(archivedList.items.some((entry: { id: string; archivedAt: number }) => entry.id === task && entry.archivedAt > 0));
  assert.equal(archivedList.items.some((entry: { id: string }) => entry.id === other), false);
  const activeList = await (await f.request('/outcomes?archived=false')).json();
  assert.equal(activeList.items.some((entry: { id: string }) => entry.id === task), false);
  assert.ok(activeList.items.some((entry: { id: string }) => entry.id === other));

  const stale = await f.request('/tasks/' + task, 'POST', {
    command: 'archive', version: acceptedDetail.task.version,
  });
  assert.equal(stale.status, 409);
  const unarchive = await f.request('/tasks/' + task, 'POST', {
    command: 'unarchive', version: archivedDetail.task.version,
  });
  assert.equal(unarchive.status, 200);
  const restored = f.bench.detail(task);
  assert.equal(restored.archivedAt, null);
  assert.equal(restored.capabilities.archive, true);
  assert.equal(f.bench.overview().tasks.some((entry) => entry.id === task), true);
  const after = await (await f.request('/outcomes?state=completed&archived=false')).json();
  assert.deepEqual(after.items.map((entry: { id: string }) => entry.id), [task]);
});

test('成果接口拒绝无效的筛选与分页参数', async (t) => {
  const f = await setup(t);
  for (const query of ['project=not-a-project', 'state=failed', 'archived=maybe', 'offset=-1', 'unknown=1']) {
    const response = await f.request('/outcomes?' + query);
    assert.equal(response.status, 422, query);
  }
});
