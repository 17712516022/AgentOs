import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import type { Runtime, RuntimeRequest, RuntimeResult } from '../src/v2/runtime.js';
import { listen } from '../src/v2/server.js';
import { realpath } from '../src/v2/workspace.js';
import { linkOrSkip } from './symlink.js';

function makeRepo(path: string, file = 'note.txt') {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, file), 'original\n');
  for (const args of [['init', '-q'], ['add', file], ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']]) {
    execFileSync('git', args, { cwd: path });
  }
}
async function until(check: () => boolean, message: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await wait(20);
  }
  assert.fail(message);
}

test('M2 本地认证、工作区授权、并行、同会话排队、证据、返工和停止', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-m2-test-'));
  const allowed = join(root, 'repos');
  const first = join(allowed, 'a');
  const second = join(allowed, 'b');
  const outside = join(root, 'outside');
  for (const project of [first, second, outside]) makeRepo(project);
  const calls: { input: RuntimeRequest; complete: (result: RuntimeResult) => void; fail: (error: Error) => void }[] = [];
  const runtime: Runtime = {
    id: 'test', label: 'Controlled Runtime', available: true, version: 'fixture',
    run(input) { return new Promise((complete, fail) => calls.push({ input, complete, fail })); },
  };
  const storage = openStorage(join(root, 'db'));
  const bench = new Workbench(storage, runtime, [await realpath(allowed)]);
  const { origin, token, server } = await listen(bench, 0);
  t.after(async () => {
    for (const pending of calls) pending.fail(new Error('test teardown'));
    await bench.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  const request = (path: string, data?: object, key?: string, auth = true, from?: string) => fetch(origin + '/api/v1' + path, {
    method: data ? 'POST' : 'GET',
    headers: {
      ...(auth ? { Authorization: 'Bearer ' + token } : {}),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...(from ? { Origin: from } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  assert.equal((await request('/overview', undefined, undefined, false)).status, 401);
  assert.equal((await request('/projects', { path: first }, undefined, true, 'http://localhost:8080')).status, 403);
  assert.equal((await request('/projects', { path: outside })).status, 422);
  const alias = join(allowed, 'outside-alias');
  linkOrSkip(outside, alias, 'dir');
  assert.equal((await request('/projects', { path: alias })).status, 422);
  const a = await (await request('/projects', { path: first })).json();
  const b = await (await request('/projects', { path: second })).json();
  const payload = { projectId: a.id, title: 'Task A', description: 'Write text', paths: ['note.txt'] };
  assert.equal((await request('/tasks', { ...payload, paths: ['.git/config'] }, 'dangerous-1')).status, 422);
  const one = await (await request('/tasks', payload, 'same-key-1')).json();
  assert.deepEqual(await (await request('/tasks', payload, 'same-key-1')).json(), one);
  assert.equal((await request('/tasks', { ...payload, title: 'different' }, 'same-key-1')).status, 409);
  const two = await (await request('/tasks', { ...payload, projectId: b.id, title: 'Task B' }, 'other-key-1')).json();
  const shared = await (await request('/tasks', {
    ...payload, title: 'Queued in A', sessionId: bench.detail(one.id).task.session_id,
  }, 'share-key-1')).json();
  await until(() => calls.length >= 2, 'two Runtime processes did not start');
  assert.equal(bench.detail(one.id).task.state, 'running');
  assert.equal(bench.detail(two.id).task.state, 'running');
  assert.equal(bench.detail(shared.id).task.state, 'queued');
  assert.equal(calls.length, 2);
  const callA = calls.find(({ input }) => input.prompt.includes('"task":"Write text"') &&
    input.cwd.endsWith(String(bench.detail(one.id).task.session_id)))!;
  const callB = calls.find((call) => call !== callA)!;
  assert.ok(callA);
  callA.complete({ nativeId: callA.input.nativeId, summary: 'Runtime says done', edits: [{ path: 'note.txt', content: 'updated\n' }] });
  await until(() => bench.detail(one.id).task.state === 'review_required', 'A did not reach review');
  const ready = bench.detail(one.id);
  const evidence = ready.runs[0].evidence;
  assert.ok(evidence);
  assert.match(evidence.diff, /updated/);
  assert.equal(evidence.checks[1].status, 'unverified');
  assert.equal(readFileSync(join(first, 'note.txt'), 'utf8'), 'original\n');
  assert.equal(readFileSync(join(evidence.workspace, 'note.txt'), 'utf8'), 'updated\n');
  assert.equal((await request('/tasks/' + one.id, { command: 'accept', version: 1 })).status, 409);
  assert.equal((await request('/tasks/' + one.id, { command: 'accept', version: ready.task.version })).status, 200);
  assert.equal(bench.detail(one.id).task.state, 'completed');
  assert.equal((await request('/tasks/' + two.id, { command: 'stop', version: bench.detail(two.id).task.version })).status, 200);
  assert.equal(callB.input.signal.aborted, true);
  assert.equal(bench.detail(two.id).task.state, 'running');
  callB.fail(new Error('stopped'));
  await until(() => bench.detail(two.id).task.state === 'cancelled' && calls.length >= 3, 'stop and queued dispatch did not finish');
  const follow = calls[2];
  assert.equal(follow.input.resume, true);
  assert.equal(follow.input.nativeId, callA.input.nativeId);
  follow.complete({ nativeId: follow.input.nativeId, summary: 'Follow up', edits: [] });
  await until(() => bench.detail(shared.id).task.state === 'review_required', 'shared session did not finish');
  assert.equal(bench.detail(shared.id).runs[0].resumed, 1);
  assert.equal(bench.detail(shared.id).runs[0].native_session_id, callA.input.nativeId);
  const version = bench.detail(shared.id).task.version;
  assert.equal((await request('/tasks/' + shared.id, { command: 'rework', version, feedback: 'Try again' })).status, 200);
  await until(() => calls.length === 4, 'retry did not start');
  const retry = calls[3];
  assert.equal(retry.input.nativeId, callA.input.nativeId);
  assert.match(retry.input.prompt, /"currentReworkInstruction":"Try again"/);
  retry.complete({ nativeId: retry.input.nativeId, summary: 'Invalid edit', edits: [{ path: '../outside/note.txt', content: 'tampered' }] });
  await until(() => bench.detail(shared.id).task.state === 'failed', 'unauthorized edit was not rejected');
  assert.deepEqual(bench.detail(shared.id).runs.map((run) => run.state), ['failed', 'succeeded']);
  assert.equal(readFileSync(join(outside, 'note.txt'), 'utf8'), 'original\n');
});

test('M2 重启后把未知运行与关联排队标为中断，不重新调用执行器', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-m2-recover-'));
  const source = join(root, 'repo');
  makeRepo(source);
  const storage = openStorage(join(root, 'db'));
  t.after(() => storage.close());
  // Exercise the exact database state left between claiming a Run and recording its outcome.
  const runtime: Runtime = { id: 'test', label: 'Fixture', version: 'fixture', available: true, run: async () => {
    assert.fail('An interrupted run must not be replayed');
  } };
  const initial = new Workbench(storage, runtime, [await realpath(source)]);
  const project = await initial.register(source);
  storage.db.exec(`
    INSERT INTO sessions VALUES ('s', '${project.id}', 'test', 'local', '/tmp/isolated', 'old-native', 'open', 1);
    INSERT INTO tasks VALUES ('running', '${project.id}', 's', 'A', 'A', 'running', 1, 1);
    INSERT INTO tasks VALUES ('waiting', '${project.id}', 's', 'B', 'B', 'queued', 1, 1);
    INSERT INTO task_runs VALUES ('r1', 'running', '${project.id}', 's', 1, 'running', '{}', 1);
    INSERT INTO task_runs VALUES ('r2', 'waiting', '${project.id}', 's', 1, 'queued', '{}', 2);
    INSERT INTO m2_tasks VALUES ('running', '["note.txt"]', '');
    INSERT INTO m2_tasks VALUES ('waiting', '["note.txt"]', '');
    INSERT INTO m2_runs (run_id, instruction) VALUES ('r1', 'A'), ('r2', 'B');
  `);
  storage.close();
  const reopened = openStorage(join(root, 'db'));
  t.after(() => reopened.close());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const restarted = new Workbench(reopened, runtime, [await realpath(source)]);
  restarted.kick();
  for (const id of ['running', 'waiting']) {
    const status = restarted.detail(id);
    assert.equal(status.task.state, 'blocked');
    assert.equal(status.runs[0].state, 'interrupted');
    assert.ok(status.session && status.session.native_session_id === null);
  }
});
