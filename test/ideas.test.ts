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
  const root = mkdtempSync(join(tmpdir(), 'agentos-ideas-'));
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
  const taskInput = (projectId: string, title: string, description = title) => ({
    projectId, title, description, paths: ['note.txt'], acceptance: '', runtimeId: 'test',
  });
  const createTask = async (title: string, projectId = project.id) => {
    const response = await request('/tasks', 'POST', taskInput(projectId, title), randomUUID());
    assert.equal(response.status, 202, await response.clone().text());
    return String((await response.json()).id);
  };
  const accept = async (taskId: string) => {
    await until(() => bench.detail(taskId).task.state === 'review_required');
    const response = await request('/tasks/' + taskId, 'POST', {
      command: 'accept', version: bench.detail(taskId).task.version,
    });
    assert.equal(response.status, 200, await response.clone().text());
  };
  return { bench, calls, request, project, otherProject, taskInput, createTask, accept };
}

test('创意默认保存为草稿，确认后只能转换一次任务', async (t) => {
  const f = await setup(t);
  let response = await f.request('/ideas', 'POST', { body: '做一个导出功能' });
  assert.equal(response.status, 201, await response.clone().text());
  const idea = await response.json() as { id: string };
  response = await f.request('/ideas', 'POST', { body: '优化首页', projectId: f.project.id });
  assert.equal(response.status, 201);
  const boundIdea = await response.json() as { id: string };

  let list = await (await f.request('/ideas')).json() as { ideas: { id: string; state: string; projectId: string | null; projectName: string | null; convertedTaskId: string | null; source: string }[] };
  assert.equal(list.ideas.length, 2);
  assert.equal(list.ideas[0].id, boundIdea.id);
  assert.equal(list.ideas[0].projectId, f.project.id);
  assert.equal(list.ideas[0].projectName, f.project.name);
  assert.equal(list.ideas[0].state, 'draft');
  assert.equal(list.ideas[0].source, 'web');
  assert.equal(list.ideas.find((entry) => entry.id === idea.id)?.projectId, null);
  assert.equal(f.calls.length, 0, '保存草稿不应创建任务或启动执行');

  response = await f.request('/ideas/' + idea.id + '/convert', 'POST', f.taskInput(f.project.id, '实现导出功能', '做一个导出功能'));
  assert.equal(response.status, 201, await response.clone().text());
  const converted = await response.json() as { id: string; ideaId: string; alreadyConverted: boolean };
  assert.equal(converted.ideaId, idea.id);
  assert.equal(converted.alreadyConverted, false);
  await until(() => f.calls.length === 1);
  assert.equal(f.bench.detail(converted.id).task.title, '实现导出功能');
  list = await (await f.request('/ideas')).json();
  const stored = list.ideas.find((entry) => entry.id === idea.id);
  assert.equal(stored.state, 'converted');
  assert.equal(stored.convertedTaskId, converted.id);
  assert.equal(stored.projectId, f.project.id);
  assert.equal(stored.projectName, f.project.name);

  response = await f.request('/ideas/' + idea.id + '/convert', 'POST', f.taskInput(f.project.id, '重复转换'));
  assert.equal(response.status, 200);
  const repeated = await response.json() as { id: string; alreadyConverted: boolean };
  assert.equal(repeated.id, converted.id);
  assert.equal(repeated.alreadyConverted, true);
  assert.equal(f.calls.length, 1, '重复转换不应创建新任务');

  response = await f.request('/ideas/' + boundIdea.id + '/convert', 'POST', f.taskInput(f.otherProject.id, '错项目'));
  assert.equal(response.status, 422);
  assert.equal(f.calls.length, 1);
  list = await (await f.request('/ideas')).json();
  assert.equal(list.ideas.find((entry) => entry.id === boundIdea.id).state, 'draft');
});

test('每日简报只把已验收任务计为已交付，并报告待验收、失败、待决策和下一步', async (t) => {
  const f = await setup(t);
  await f.request('/ideas', 'POST', { body: '待整理的创意草稿' });

  const delivered = await f.createTask('已交付成果');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '交付摘要', edits: [] });
  await until(() => f.bench.detail(delivered).task.state === 'review_required');

  let briefing = await (await f.request('/briefing')).json();
  assert.equal(briefing.completed.length, 0, '执行成功但未验收不能算已交付');
  assert.equal(briefing.counts.completed, 0);
  assert.equal(briefing.awaitingAcceptance.length, 1);
  assert.equal(briefing.counts.awaitingAcceptance, 1);
  assert.equal(briefing.counts.draftIdeas, 1);
  assert.match(briefing.markdown, /今日已验收成果（0）/);
  assert.match(briefing.markdown, /待验收（1）/);
  assert.match(briefing.markdown, /已交付成果/);

  await f.accept(delivered);
  briefing = await (await f.request('/briefing')).json();
  assert.equal(briefing.completed.length, 1);
  assert.equal(briefing.completed[0].id, delivered);
  assert.equal(briefing.completed[0].summary, '交付摘要');
  assert.equal(briefing.awaitingAcceptance.length, 0);
  assert.match(briefing.markdown, /今日已验收成果（1）/);
  assert.match(briefing.markdown, /\[.+\] 已交付成果 — 交付摘要/);
  assert.ok(briefing.nextSteps.length >= 1);

  const review = await f.createTask('待验收成果');
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '待验收摘要', edits: [] });
  await until(() => f.bench.detail(review).task.state === 'review_required');
  const failed = await f.createTask('失败任务');
  await until(() => f.calls.length === 3);
  f.calls[2].fail(new Error('boom'));
  await until(() => f.bench.detail(failed).task.state === 'failed');

  briefing = await (await f.request('/briefing')).json();
  assert.equal(briefing.completed.length, 1, '只有已验收任务算作今日交付');
  assert.equal(briefing.awaitingAcceptance[0].id, review);
  assert.equal(briefing.failed.length, 1);
  assert.equal(briefing.failed[0].id, failed);
  assert.match(briefing.failed[0].error, /boom/);
  assert.ok(briefing.decisions.some((item: { kind: string; task_id: string }) => item.kind === 'review' && item.task_id === review));
  assert.equal(briefing.counts.draftIdeas, 1);
  assert.ok(briefing.nextSteps.some((step: string) => step.includes('待验收')));
  assert.ok(briefing.nextSteps.some((step: string) => step.includes('失败')));
  assert.ok(briefing.nextSteps.some((step: string) => step.includes('创意草稿')));
  assert.match(briefing.markdown, /失败任务（1）/);

  let response = await f.request('/briefing?date=2027-02-30');
  assert.equal(response.status, 422);
  response = await f.request('/briefing?extra=1');
  assert.equal(response.status, 422);
});

test('每日简报计划在本机时间到点后只自动生成一次，并保留历史快照', async (t) => {
  const f = await setup(t);
  let response = await f.request('/briefing/schedule');
  assert.equal(response.status, 200);
  let schedule = await response.json() as { enabled: boolean; timeOfDay: string; lastGeneratedDate: string | null };
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.timeOfDay, '09:00');
  assert.equal(schedule.lastGeneratedDate, null);

  response = await f.request('/briefing/schedule', 'POST', { enabled: true, timeOfDay: '25:99' });
  assert.equal(response.status, 422);
  response = await f.request('/briefing/schedule', 'POST', { enabled: true, timeOfDay: '00:00' });
  assert.equal(response.status, 200, await response.clone().text());
  schedule = await response.json();
  assert.equal(schedule.enabled, true);
  assert.equal(schedule.lastGeneratedDate, null);

  f.bench.tick();
  let history = await (await f.request('/briefings')).json() as {
    briefings: { date: string; generatedAt: number; trigger: string; counts: Record<string, number> }[];
  };
  assert.equal(history.briefings.length, 1);
  const today = history.briefings[0].date;
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(history.briefings[0].trigger, 'scheduled');
  assert.ok(history.briefings[0].generatedAt > 0);
  assert.equal(history.briefings[0].counts.completed, 0);
  f.bench.tick();
  history = await (await f.request('/briefings')).json();
  assert.equal(history.briefings.length, 1, '同一天不应重复自动生成');
  schedule = await (await f.request('/briefing/schedule')).json();
  assert.equal(schedule.lastGeneratedDate, today);

  response = await f.request('/briefings/' + today);
  assert.equal(response.status, 200);
  const saved = await response.json() as { trigger: string; date: string; markdown: string; counts: Record<string, number> };
  assert.equal(saved.trigger, 'scheduled');
  assert.equal(saved.date, today);
  assert.match(saved.markdown, /# Agent OS 每日简报/);
  assert.equal(saved.counts.draftIdeas, 0);

  response = await f.request('/briefings', 'POST', {});
  assert.equal(response.status, 201);
  const manual = await response.json() as { date: string; trigger: string };
  assert.equal(manual.date, today);
  assert.equal(manual.trigger, 'manual');
  history = await (await f.request('/briefings')).json();
  assert.equal(history.briefings.length, 1, '同一天的快照会被最新保存覆盖');
  assert.equal(history.briefings[0].trigger, 'manual');

  response = await f.request('/briefings/2000-01-01');
  assert.equal(response.status, 404);
  response = await f.request('/briefings/2027-02-30');
  assert.equal(response.status, 422);
  response = await f.request('/briefing/schedule', 'POST', { enabled: false, timeOfDay: '09:00' });
  assert.equal(response.status, 200);
  schedule = await response.json();
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.timeOfDay, '09:00');
});
