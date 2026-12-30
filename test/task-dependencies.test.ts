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
  const root = mkdtempSync(join(tmpdir(), 'agentos-dependencies-'));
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
  const taskInput = (projectId: string, title: string, extra: object = {}) => ({
    projectId, title, description: 'Task ' + title, paths: ['note.txt'], acceptance: '', ...extra,
  });
  const create = async (title: string, extra: object = {}, projectId = project.id) => {
    const response = await request('/tasks', 'POST', taskInput(projectId, title, extra), randomUUID());
    assert.equal(response.status, 202, await response.clone().text());
    return String((await response.json()).id);
  };
  const detail = async (id: string) => (await (await request('/tasks/' + id)).json());
  return { root, bench, calls, request, project, otherProject, taskInput, create, detail };
}

test('任务依赖在全部前置验收后自动入队，等待中可取消', async (t) => {
  const f = await setup(t);
  const first = await f.create('准备');
  await until(() => f.calls.length === 1);
  const second = await f.create('依赖', { dependsOn: [first] });
  let secondDetail = await f.detail(second);
  assert.equal(secondDetail.task.state, 'blocked');
  assert.equal(secondDetail.runs.length, 0);
  assert.equal(secondDetail.dependencyBlocked, true);
  assert.deepEqual(secondDetail.dependencies.map((dependency: { id: string }) => dependency.id), [first]);
  assert.equal(secondDetail.capabilities.cancel, true);
  assert.equal(secondDetail.capabilities.rework, false);
  assert.equal(f.bench.overview().tasks.find((task) => task.id === second).dependency_blocked, 1);
  assert.equal(f.calls.length, 1);

  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: 'first done', edits: [] });
  await until(() => f.bench.detail(first).task.state === 'review_required');
  assert.equal(f.bench.detail(second).task.state, 'blocked');
  assert.equal(f.calls.length, 1);

  const accepted = await f.request('/tasks/' + first, 'POST', {
    command: 'accept', version: f.bench.detail(first).task.version,
  });
  assert.equal(accepted.status, 200);
  await until(() => f.calls.length === 2);
  const started = f.bench.detail(second);
  assert.equal(started.task.state, 'running');
  assert.equal(started.dependencies[0].state, 'completed');
  assert.equal(started.dependencyBlocked, false);

  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: 'second done', edits: [] });
  await until(() => f.bench.detail(second).task.state === 'review_required');
  const secondAccepted = await f.request('/tasks/' + second, 'POST', {
    command: 'accept', version: f.bench.detail(second).task.version,
  });
  assert.equal(secondAccepted.status, 200);
  assert.equal(f.bench.detail(second).task.state, 'completed');
});

test('取消依赖等待不会启动执行，依赖校验与幂等生效', async (t) => {
  const f = await setup(t);
  const first = await f.create('前置');
  await until(() => f.calls.length === 1);

  const waiting = await f.create('等待后取消', { dependsOn: [first] });
  const waitingDetail = await f.detail(waiting);
  const cancelled = await f.request('/tasks/' + waiting, 'POST', {
    command: 'stop', version: waitingDetail.task.version,
  });
  assert.equal(cancelled.status, 200);
  const afterCancel = await f.detail(waiting);
  assert.equal(afterCancel.task.state, 'cancelled');
  assert.equal(afterCancel.runs.length, 0);

  const duplicated = await f.create('去重依赖', { dependsOn: [first, first] });
  const duplicateDetail = await f.detail(duplicated);
  assert.equal(duplicateDetail.dependencies.length, 1);
  assert.equal(duplicateDetail.task.state, 'blocked');

  const missing = await f.request('/tasks', 'POST',
    f.taskInput(f.project.id, '不存在依赖', { dependsOn: [randomUUID()] }), randomUUID());
  assert.equal(missing.status, 422);

  const crossProject = await f.request('/tasks', 'POST',
    f.taskInput(f.otherProject.id, '跨项目依赖', { dependsOn: [first] }), randomUUID());
  assert.equal(crossProject.status, 422);
  const audit = await (await f.request('/audit?limit=10')).json();
  assert.ok(audit.entries.some((entry: { reason: string }) => entry.reason === 'dependency_scope'));

  const key = randomUUID();
  const payload = f.taskInput(f.project.id, '幂等依赖', { dependsOn: [first] });
  const firstRequest = await f.request('/tasks', 'POST', payload, key);
  const repeated = await f.request('/tasks', 'POST', payload, key);
  assert.equal(firstRequest.status, 202);
  assert.equal(repeated.status, 202);
  const firstId = (await firstRequest.json()).id;
  assert.equal(firstId, (await repeated.json()).id);
  const idempotentDetail = await f.detail(firstId);
  assert.equal(idempotentDetail.dependencies.length, 1);

  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: 'done', edits: [] });
  await until(() => f.bench.detail(first).task.state === 'review_required');
  await f.request('/tasks/' + first, 'POST', { command: 'accept', version: f.bench.detail(first).task.version });
  await wait(50);
  assert.equal(f.calls.length, 1, '被取消的等待任务不应在依赖完成后启动');
});

test('带方案的依赖任务在方案确认后等待，前置完成后按已确认方案入队', async (t) => {
  const f = await setup(t);
  const first = await f.create('方案前置');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: 'done', edits: [] });
  await until(() => f.bench.detail(first).task.state === 'review_required');

  const planned = await f.create('方案任务', { dependsOn: [first], requirePlan: true });
  let detail = await f.detail(planned);
  assert.equal(detail.task.state, 'draft');
  assert.equal(detail.dependencies.length, 1);

  const saved = await f.request('/tasks/' + planned + '/plan', 'POST', {
    command: 'save', version: detail.task.version, questions: '', spec: '# Spec\nDo it', tickets: '- ticket',
  });
  assert.equal(saved.status, 200);
  const { revision } = await saved.json();
  detail = await f.detail(planned);
  const confirmed = await f.request('/tasks/' + planned + '/plan', 'POST', {
    command: 'confirm', version: detail.task.version, revision,
  });
  assert.equal(confirmed.status, 200);
  detail = await f.detail(planned);
  assert.equal(detail.task.state, 'blocked');
  assert.equal(detail.runs.length, 0);
  assert.equal(detail.dependencyBlocked, true);
  assert.equal(f.calls.length, 1);

  await f.request('/tasks/' + first, 'POST', { command: 'accept', version: f.bench.detail(first).task.version });
  await until(() => f.calls.length === 2);
  assert.match(f.calls[1].input.prompt, /实施已确认的方案 v1/);
});
