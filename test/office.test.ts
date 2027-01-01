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
  const root = mkdtempSync(join(tmpdir(), 'agentos-office-'));
  const allowed = join(root, 'repos');
  makeRepo(join(allowed, 'a'));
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
  const request = (path: string, method = 'GET', data?: object, key?: string) => fetch(origin + '/api/v1' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { bench, calls, request, project };
}

test('数字办公室返回真实 Agent、活跃任务、待验收成果和最近事件', async (t) => {
  const f = await setup(t);
  const agent = await f.bench.createAgent(f.project.id, {
    name: '开发甲', runtimeId: 'test', instructions: '负责实现', requireApproval: false, enabled: true,
  }, 'developer');
  let response = await f.request('/tasks', 'POST', {
    projectId: f.project.id, title: '办公室任务', description: '完成办公室任务',
    paths: ['note.txt'], acceptance: '', agent: { id: agent.id, version: agent.version },
  }, randomUUID());
  assert.equal(response.status, 202, await response.clone().text());
  const taskId = String((await response.json()).id);
  await until(() => f.calls.length === 1);

  let office = await (await f.request('/office')).json();
  assert.equal(office.agents.length, 1);
  assert.equal(office.agents[0].name, '开发甲');
  assert.equal(office.agents[0].role, 'developer');
  assert.equal(office.agents[0].projectName, f.project.name);
  assert.equal(office.agents[0].runtimeId, 'test');
  assert.equal(office.agents[0].enabled, true);
  let row = office.tasks.find((entry: { id: string }) => entry.id === taskId);
  assert.ok(row);
  assert.equal(row.agentId, agent.id);
  assert.equal(row.agentName, '开发甲');
  assert.equal(row.state, 'running');
  assert.equal(row.runState, 'running');
  assert.equal(row.archived, false);
  assert.ok(office.recentEvents.some((event: { type: string; taskId: string }) =>
    event.type === 'run.started' && event.taskId === taskId));

  const firstCall = f.calls[0];
  firstCall.complete({ nativeId: firstCall.input.nativeId, summary: '办公室完成', edits: [] });
  await until(() => f.bench.detail(taskId).task.state === 'review_required');
  office = await (await f.request('/office')).json();
  row = office.tasks.find((entry: { id: string }) => entry.id === taskId);
  assert.equal(row.state, 'review_required');
  assert.ok(office.decisions.some((entry: { kind: string; task_id: string }) =>
    entry.kind === 'review' && entry.task_id === taskId));

  response = await f.request('/tasks/' + taskId, 'POST', {
    command: 'accept', version: f.bench.detail(taskId).task.version,
  });
  assert.equal(response.status, 200, await response.clone().text());
  office = await (await f.request('/office')).json();
  row = office.tasks.find((entry: { id: string }) => entry.id === taskId);
  assert.equal(row.state, 'completed');
  assert.ok(office.recentEvents.some((event: { type: string; taskId: string }) =>
    event.type === 'task.completed' && event.taskId === taskId));

  response = await f.request('/tasks', 'POST', {
    projectId: f.project.id, title: '公共任务', description: '没有绑定 Agent', paths: ['note.txt'], acceptance: '',
  }, randomUUID());
  assert.equal(response.status, 202, await response.clone().text());
  const publicId = String((await response.json()).id);
  await until(() => f.calls.length === 2);
  office = await (await f.request('/office')).json();
  const publicRow = office.tasks.find((entry: { id: string }) => entry.id === publicId);
  assert.ok(publicRow);
  assert.equal(publicRow.agentId, null);
  assert.equal(publicRow.state, 'running');
});
