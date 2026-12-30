import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import type { Runtime, RuntimeRequest, RuntimeResult } from '../src/v2/runtime.js';
import { realpath } from '../src/v2/workspace.js';

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return;
    await wait(15);
  }
  assert.fail('Timed out waiting for state');
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-m3-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'note.txt'), 'original\n');
  for (const args of [['init','-q'],['add','note.txt'],['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture']]) {
    execFileSync('git', args, { cwd: repo });
  }
  const data = join(dir, 'data');
  const calls: { input: RuntimeRequest; complete: (result: RuntimeResult) => void }[] = [];
  const runtime: Runtime = { id: 'test', label: 'Fixture', version: '1', available: true, run: (input) =>
    new Promise((complete, reject) => {
      calls.push({ input, complete });
      input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
    }) };
  let now = Date.parse('2026-12-01T00:00:00Z');
  let storage = openStorage(data);
  const root = await realpath(repo);
  let bench = new Workbench(storage, runtime, [root], () => now);
  t.after(async () => {
    await bench.shutdown();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = await bench.register(repo);
  const input = { projectId: project.id, title: 'Edit note', description: 'Update note', paths: ['note.txt'], acceptance: 'Inspect the diff' };
  return {
    input, repo, calls, get bench() { return bench; }, get db() { return storage.db; },
    now: () => now, advance: (amount: number) => { now += amount; },
    restart: async () => {
      await bench.shutdown();
      storage.close();
      storage = openStorage(data);
      bench = new Workbench(storage, runtime, [root], () => now);
      bench.tick(true);
    },
  };
}

test('M3 方案版本、开发写入审批、审查去重与回传跨重启运作', async (t) => {
  const f = await fixture(t);
  const task = f.bench.create({ ...f.input, requirePlan: true, requireApproval: true }, 'planned-task').id;
  assert.deepEqual(f.bench.detail(task).runs, []);
  const fields = { questions: '范围？只改 note.txt。', spec: '初版', tickets: '- 更新文案' };
  f.bench.savePlan(task, f.bench.detail(task).task.version, fields);
  f.bench.savePlan(task, f.bench.detail(task).task.version, { ...fields, spec: '修订版' });
  assert.throws(() => f.bench.confirmPlan(task, f.bench.detail(task).task.version, 1), /当前待确认/);
  f.bench.confirmPlan(task, f.bench.detail(task).task.version, 2);
  await until(() => f.calls.length === 1);
  assert.match(f.calls[0].input.prompt, /修订版/);
  const nativeId = f.calls[0].input.nativeId;
  f.calls[0].complete({ nativeId, summary: 'updated', edits: [{ path: 'note.txt', content: 'proposed\n' }] });
  await until(() => f.bench.detail(task).task.state === 'waiting_approval');
  const pending = f.bench.detail(task);
  const approval = pending.approval!;
  assert.equal(approval.edits[0].path, 'note.txt');
  const workspace = pending.session && pending.session.workspace;
  assert.equal(readFileSync(join(String(workspace), 'note.txt'), 'utf8'), 'original\n');
  assert.throws(() => f.bench.decideApproval(approval.id, 'other digest', 'approve'), /不匹配/);
  await f.restart();
  assert.equal(f.bench.detail(task).approval?.state, 'pending');
  assert.equal(f.calls.length, 1);
  f.bench.decideApproval(approval.id, approval.digest, 'approve');
  assert.throws(() => f.bench.decideApproval(approval.id, approval.digest, 'approve'), /已处理/);
  await until(() => f.bench.detail(task).task.state === 'review_required');
  assert.equal(f.bench.detail(task).approval?.state, 'consumed');
  assert.equal(readFileSync(join(String(workspace), 'note.txt'), 'utf8'), 'proposed\n');
  assert.equal(readFileSync(join(f.repo, 'note.txt'), 'utf8'), 'original\n');

  const pinned = f.bench.detail(task).runs[0].id;
  const child = f.bench.dispatchReview(task, pinned);
  assert.deepEqual(f.bench.dispatchReview(task, pinned), { id: child.id, duplicate: true });
  await until(() => f.calls.length === 2);
  assert.match(f.calls[1].input.prompt, /read-only reviewer/);
  assert.equal(f.calls[1].input.readOnlyReview, true);
  assert.match(f.calls[1].input.prompt, /\+proposed/);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '功能测试尚未运行', edits: [] });
  await until(() => f.bench.detail(task).reviews.some((entry) => entry.summary === '功能测试尚未运行'));
  assert.equal(f.bench.detail(child.id).parent?.parent_run_id, pinned);
  f.bench.tick();
  const delivered = f.bench.overview().notifications.length;
  assert.ok(delivered > 0);
  await f.restart();
  f.bench.tick();
  assert.equal(f.bench.overview().notifications.length, delivered);
});

test('M3 过期审批和改变提案基线均拒绝写入', async (t) => {
  const f = await fixture(t);
  const createPending = async (key: string) => {
    const id = f.bench.create({ ...f.input, requireApproval: true }, key).id;
    const count = f.calls.length;
    await until(() => f.calls.length > count);
    const call = f.calls.at(-1)!;
    call.complete({ nativeId: call.input.nativeId, summary: 'fixture', edits: [{ path: 'note.txt', content: 'proposed\n' }] });
    await until(() => f.bench.detail(id).task.state === 'waiting_approval');
    const detail = f.bench.detail(id);
    return { id, approval: detail.approval!, path: join(String(detail.session && detail.session.workspace), 'note.txt') };
  };
  const first = await createPending('expired-a');
  f.advance(15 * 60_000);
  await f.restart();
  assert.equal(f.bench.detail(first.id).approval?.state, 'expired');
  assert.equal(f.bench.detail(first.id).task.state, 'cancelled');
  assert.throws(() => f.bench.decideApproval(first.approval.id, first.approval.digest, 'approve'), /过期/);
  assert.equal(readFileSync(first.path,'utf8'), 'original\n');
  const second = await createPending('stale-baseline');
  writeFileSync(second.path, 'owner edit\n');
  f.bench.decideApproval(second.approval.id, second.approval.digest, 'approve');
  await until(() => f.bench.detail(second.id).task.state === 'failed');
  assert.equal(f.bench.detail(second.id).approval?.state, 'failed');
  assert.equal(readFileSync(second.path,'utf8'), 'owner edit\n');
  const interrupted = await createPending('interrupted-approval');
  const runId = f.bench.detail(interrupted.id).runs[0].id;
  f.db.prepare("UPDATE m3_approvals SET state='consuming' WHERE run_id=?").run(runId);
  f.db.prepare("UPDATE task_runs SET state='running' WHERE id=?").run(runId);
  await f.restart();
  assert.equal(f.bench.detail(interrupted.id).approval?.state, 'interrupted');
  assert.equal(f.bench.detail(interrupted.id).task.state, 'blocked');
  assert.equal(readFileSync(interrupted.path,'utf8'), 'original\n');
});

test('M3 产品角色方案等待人工确认，迟到的草稿不能覆盖并行人工修订', async (t) => {
  const f = await fixture(t);
  const id = f.bench.create({ ...f.input, requirePlan: true }, 'planning-parent').id;
  const firstVersion = f.bench.detail(id).task.version;
  const generated = f.bench.generatePlan(id, firstVersion);
  assert.deepEqual(f.bench.generatePlan(id, firstVersion), { id: generated.id, duplicate: true });
  await until(() => f.calls.length === 1);
  assert.equal(f.calls[0].input.planDraft, true);
  f.bench.savePlan(id, f.bench.detail(id).task.version, { questions: '人工澄清', spec: '人工方案', tickets: '人工工单' });
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '产品方案草稿', edits: [],
    plan: { questions: '模型问题', spec: '模型方案', tickets: '模型工单' } });
  await until(() => f.bench.detail(generated.id).task.state === 'review_required');
  const parent = f.bench.detail(id);
  assert.equal(parent.task.state, 'draft');
  assert.equal(parent.plans.length, 1);
  assert.equal(parent.plans[0].spec, '人工方案');
  assert.equal(parent.planJobs[0].result_revision, null);
  assert.equal(parent.planJobs[0].draft?.spec, '模型方案');
  const next = f.bench.generatePlan(id, parent.task.version);
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '第二个草稿', edits: [],
    plan: { questions: '', spec: '待确认的新方案', tickets: '第二组工单' } });
  await until(() => f.bench.detail(next.id).task.state === 'review_required');
  assert.equal(f.bench.detail(id).plans[0].revision, 2);
  assert.equal(f.bench.detail(id).plans[0].confirmed_at, null);
  assert.equal(f.bench.detail(id).runs.length, 0);
});

test('M3 定时计划启动不补跑，重复立即运行去重，自动重叠跳过', async (t) => {
  const f = await fixture(t);
  const once = f.bench.createSchedule(f.input, { kind: 'once', runAt: new Date(f.now() + 20_000).toISOString() }, 'once-key').id;
  f.advance(21_000);
  await f.restart();
  assert.equal(f.calls.length, 0);
  const missed = f.bench.schedules().find(({ id }) => id === once)!;
  assert.equal(missed.state, 'completed');
  assert.match(String(missed.history[0].reason), /错过/);
  const spec = { kind: 'interval' as const, everyMs: 60_000 };
  const recurrent = f.bench.createSchedule(f.input, spec, 'interval-key');
  assert.deepEqual(f.bench.createSchedule(f.input, spec, 'interval-key'), recurrent);
  const manual = f.bench.scheduleAction(recurrent.id, 'run', 'manual-key');
  assert.equal(f.bench.scheduleAction(recurrent.id, 'run', 'manual-key').taskId, manual.taskId);
  await until(() => f.calls.length === 1);
  f.advance(60_000);
  f.bench.tick();
  f.bench.tick();
  const history = f.bench.schedules().find(({ id }) => id === recurrent.id)!.history;
  assert.equal(history.length, 2);
  assert.match(String(history[0].reason), /上一轮/);
  f.bench.scheduleAction(recurrent.id, 'pause', 'pause-key');
  f.advance(60_000);
  f.bench.tick();
  assert.equal(f.bench.schedules().find(({ id }) => id === recurrent.id)!.history.length, 2);
  f.bench.scheduleAction(recurrent.id, 'resume', 'resume-key');
  assert.equal(f.bench.schedules().find(({ id }) => id === recurrent.id)!.next_at, f.now() + 60_000);
  const cron = f.bench.createSchedule(f.input, { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' }, 'cron-key');
  assert.equal(f.bench.schedules().find(({ id }) => id === cron.id)!.next_at, Date.parse('2026-12-01T01:00:00Z'));
});
