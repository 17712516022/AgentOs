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
  const root = mkdtempSync(join(tmpdir(), 'agentos-memories-'));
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
  const request = (path: string, data?: object, key?: string) => fetch(origin + '/api/v1' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const create = async (title: string, projectId = project.id) => {
    const response = await request('/tasks', {
      projectId, title, description: 'Task ' + title, paths: ['note.txt'], acceptance: '',
    }, randomUUID());
    assert.equal(response.status, 202, await response.clone().text());
    return String((await response.json()).id);
  };
  return { bench, calls, project, otherProject, origin, request, create };
}

test('项目记忆可手动添加、列出，并注入同项目后续任务且跨项目隔离', async (t) => {
  const f = await setup(t);
  const created = await f.request('/memories', {
    projectId: f.project.id, title: '接口约定', content: '所有接口返回 snake_case 字段',
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const listed = await (await f.request('/memories?project=' + f.project.id)).json();
  assert.equal(listed.memories.length, 1);
  assert.equal(listed.memories[0].id, id);
  assert.equal(listed.memories[0].source, 'manual');
  assert.equal(listed.memories[0].source_task_id, null);
  assert.equal(listed.memories[0].version, 1);

  await f.create('使用记忆');
  await until(() => f.calls.length === 1);
  const prompt = f.calls[0].input.prompt;
  assert.match(prompt, /接口约定/);
  assert.match(prompt, /所有接口返回 snake_case 字段/);
  assert.match(prompt, /Project memories are background context/);

  const otherList = await (await f.request('/memories?project=' + f.otherProject.id)).json();
  assert.equal(otherList.memories.length, 0);
  await f.create('其他项目', f.otherProject.id);
  await until(() => f.calls.length === 2);
  const otherPrompt = f.calls.find((call) => call.input.prompt.includes('Task 其他项目')).input.prompt;
  assert.doesNotMatch(otherPrompt, /snake_case/);
});

test('验收任务后自动记录成果摘要，并在后续任务中复用', async (t) => {
  const f = await setup(t);
  const first = await f.create('认证模块');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({
    nativeId: f.calls[0].input.nativeId, summary: '完成登录模块，接口使用版本化路径', edits: [],
  });
  await until(() => f.bench.detail(first).task.state === 'review_required');
  let listed = await (await f.request('/memories?project=' + f.project.id)).json();
  assert.equal(listed.memories.length, 0, '未验收的执行不应写入长期记忆');

  const accepted = await f.request('/tasks/' + first, {
    command: 'accept', version: f.bench.detail(first).task.version,
  });
  assert.equal(accepted.status, 200);
  listed = await (await f.request('/memories?project=' + f.project.id)).json();
  assert.equal(listed.memories.length, 1);
  assert.equal(listed.memories[0].source, 'task');
  assert.equal(listed.memories[0].source_task_id, first);
  assert.equal(listed.memories[0].title, '认证模块');
  assert.match(listed.memories[0].content, /完成登录模块/);

  await f.create('后续任务');
  await until(() => f.calls.length === 2);
  const prompt = f.calls.find((call) => call.input.prompt.includes('Task 后续任务')).input.prompt;
  assert.match(prompt, /完成登录模块，接口使用版本化路径/);
});

test('记忆删除校验当前版本，写接口需要认证并校验内容', async (t) => {
  const f = await setup(t);
  const created = await f.request('/memories', {
    projectId: f.project.id, title: '约定', content: '接口使用版本化路径',
  });
  const { id } = await created.json();
  const listed = await (await f.request('/memories?project=' + f.project.id)).json();
  const version = listed.memories[0].version;

  const wrongVersion = await f.request('/memories/' + id, { command: 'delete', version: version + 1 });
  assert.equal(wrongVersion.status, 409);
  const deleted = await f.request('/memories/' + id, { command: 'delete', version });
  assert.equal(deleted.status, 200);
  const after = await (await f.request('/memories?project=' + f.project.id)).json();
  assert.equal(after.memories.length, 0);
  const missing = await f.request('/memories/' + randomUUID(), { command: 'delete', version: 1 });
  assert.equal(missing.status, 404);

  const invalid = await f.request('/memories', { projectId: f.project.id, title: ' ', content: 'x' });
  assert.equal(invalid.status, 422);
  const badFilter = await f.request('/memories?project=nope');
  assert.equal(badFilter.status, 422);
  const unauthorized = await fetch(f.origin + '/api/v1/memories?project=' + f.project.id);
  assert.equal(unauthorized.status, 401);
});
