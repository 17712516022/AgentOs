import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import { listen } from '../src/v2/server.js';
import { Topics } from '../src/v2/topic.js';
import type { Runtime, RuntimeRequest, RuntimeResult } from '../src/v2/runtime.js';
import { realpath } from '../src/v2/workspace.js';

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await wait(15);
  }
  assert.fail('Timed out waiting for team state');
}

async function fixture(t: TestContext, maxReviewRounds = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-team-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'note.txt'), 'original\n');
  for (const args of [['init', '-q'], ['add', 'note.txt'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']]) {
    execFileSync('git', args, { cwd: repo });
  }
  const storage = openStorage(join(dir, 'data'));
  const calls: { runtime: string; input: RuntimeRequest; complete: (result: RuntimeResult) => void }[] = [];
  const runtimes: Runtime[] = ['test', 'alt'].map((id) => ({
    id, label: id, version: '1', available: true,
    run: (input) => new Promise((complete, reject) => {
      calls.push({ runtime: id, input, complete });
      input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
    }),
  }));
  const now = Date.parse('2026-12-17T00:00:00Z');
  const bench = new Workbench(storage, runtimes, [await realpath(repo)], () => now);
  t.after(async () => {
    await bench.shutdown();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = await bench.register(repo);
  const settings = { runtimeId: 'test', instructions: '', requireApproval: false, enabled: true };
  const product = await bench.createAgent(project.id, { ...settings, name: '产品经理' }, 'product');
  const developer = await bench.createAgent(project.id, { ...settings, name: '开发工程师' }, 'developer');
  const reviewer = await bench.createAgent(project.id, { ...settings, name: '代码审查' }, 'reviewer');
  const team = bench.createTeam({
    projectId: project.id, name: '交付小组', enabled: true, maxReviewRounds,
    members: { product: product.id, developer: developer.id, reviewer: reviewer.id },
  });
  return {
    repo, bench, project, team, product, developer, reviewer, calls, runtimes,
    db: storage.db, storage,
    runInput: { title: '实现导出', description: '为项目增加导出能力', paths: ['note.txt'], acceptance: '导出内容正确' },
  };
}

test('团队任务自动完成产品方案、确认、开发、审查、自动返工和验收', async (t) => {
  const f = await fixture(t);
  const created = f.bench.createTeamRun(f.team.id, f.runInput, 'team-flow-1');
  assert.deepEqual(f.bench.createTeamRun(f.team.id, f.runInput, 'team-flow-1'),
    { ...created, duplicate: true });
  assert.equal(f.bench.overview().teams[0].name, '交付小组');
  assert.equal(f.bench.overview().teamRuns[0].stage, 'planning');
  assert.equal(f.bench.listTeamRuns(f.team.id)[0].tasks.length, 2);

  await until(() => f.calls.length === 1);
  assert.equal(f.calls[0].input.planDraft, true);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '产品方案已完成', edits: [],
    plan: { questions: '', spec: '增加导出接口', tickets: '- 实现导出' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'plan_confirm');
  const planned = f.bench.detail(created.rootTaskId);
  assert.equal(planned.task.state, 'draft');
  assert.equal(planned.plans[0].spec, '增加导出接口');
  assert.equal(planned.team?.stage, 'plan_confirm');

  f.bench.confirmPlan(created.rootTaskId, planned.task.version, planned.plans[0].revision);
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].input.readOnlyReview, false);
  assert.match(f.calls[1].input.prompt, /增加导出接口/);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '第一版实现',
    edits: [{ path: 'note.txt', content: 'v1\n' }] });

  await until(() => f.calls.length === 3);
  assert.equal(f.calls[2].input.readOnlyReview, true);
  assert.equal(f.calls[2].input.teamReview, true);
  assert.match(f.calls[2].input.prompt, /approved.*changes_requested/);
  f.calls[2].complete({ nativeId: f.calls[2].input.nativeId, summary: '需要修改', edits: [],
    review: { verdict: 'changes_requested', feedback: '把输出改成 v2' } });

  await until(() => f.calls.length === 4);
  assert.match(f.calls[3].input.prompt, /把输出改成 v2/);
  f.calls[3].complete({ nativeId: f.calls[3].input.nativeId, summary: '第二版实现',
    edits: [{ path: 'note.txt', content: 'v2\n' }] });

  await until(() => f.calls.length === 5);
  assert.equal(f.calls[4].input.teamReview, true);
  f.calls[4].complete({ nativeId: f.calls[4].input.nativeId, summary: '通过', edits: [],
    review: { verdict: 'approved', feedback: '改动符合要求' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'acceptance');
  const accepted = f.bench.detail(created.rootTaskId);
  assert.equal(accepted.task.state, 'review_required');
  assert.equal(accepted.team?.reviewRounds, 2);
  assert.deepEqual(accepted.reviews.map((review) => review.verdict).sort(), ['approved', 'changes_requested']);
  assert.equal(readFileSync(join(String(accepted.session?.workspace), 'note.txt'), 'utf8'), 'v2\n');

  f.bench.action(created.rootTaskId, 'accept', accepted.task.version);
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'completed');
  assert.equal(f.bench.detail(created.rootTaskId).task.state, 'completed');
});

test('团队审查轮次用尽后停在需要介入，不继续自动返工', async (t) => {
  const f = await fixture(t, 1);
  const created = f.bench.createTeamRun(f.team.id, f.runInput, 'team-flow-limit');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '方案', edits: [],
    plan: { questions: '', spec: '方案 v1', tickets: '工单' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'plan_confirm');
  const planned = f.bench.detail(created.rootTaskId);
  f.bench.confirmPlan(created.rootTaskId, planned.task.version, planned.plans[0].revision);
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '实现',
    edits: [{ path: 'note.txt', content: 'v1\n' }] });
  await until(() => f.calls.length === 3);
  f.calls[2].complete({ nativeId: f.calls[2].input.nativeId, summary: '仍需修改', edits: [],
    review: { verdict: 'changes_requested', feedback: '补充测试' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'blocked');
  assert.equal(f.calls.length, 3);
  const stopped = f.bench.detail(created.rootTaskId);
  assert.equal(stopped.task.state, 'review_required');
  assert.equal(stopped.team?.reviewRounds, 1);
  assert.equal(stopped.reviews[0].verdict, 'changes_requested');
  assert.equal(stopped.reviews[0].feedback, '补充测试');
});

test('团队 API 支持创建、更新、幂等提交团队任务和查询运行', async (t) => {
  const f = await fixture(t);
  const service = await listen(f.bench, 0, {});
  try {
    const headers = { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json' };
    const request = (path: string, method = 'GET', body?: object, key?: string) => fetch(service.origin + path, {
      method, headers: { ...headers, ...(key ? { 'Idempotency-Key': key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal((await request('/api/v1/teams')).status, 200);
    const created = await request('/api/v1/teams', 'POST', {
      projectId: f.project.id, name: '接口团队', enabled: true, maxReviewRounds: 3,
      members: { product: f.product.id, developer: f.developer.id, reviewer: f.reviewer.id },
    });
    assert.equal(created.status, 201);
    const team = await created.json();
    assert.equal(team.name, '接口团队');
    assert.equal(team.maxReviewRounds, 3);
    const updated = await request('/api/v1/teams/' + team.id, 'POST', {
      version: team.version, name: '接口团队 v2', enabled: true, maxReviewRounds: 2,
      autoRework: false, requirePlanConfirmation: true, leaderAgentId: f.product.id,
      members: { product: [f.product.id], developer: [f.developer.id], reviewer: [f.reviewer.id] },
    });
    assert.equal(updated.status, 200);
    const updatedTeam = await updated.json();
    assert.equal(updatedTeam.version, 2);
    assert.equal(updatedTeam.autoRework, false);
    assert.equal(updatedTeam.leader.id, f.product.id);
    assert.equal((await request('/api/v1/teams/' + team.id, 'POST', {
      version: team.version, name: '过期团队', enabled: true, maxReviewRounds: 2,
      members: { product: f.product.id, developer: f.developer.id, reviewer: f.reviewer.id },
    })).status, 409);
    const runBody = { ...f.runInput, acceptance: '接口验收' };
    const started = await request('/api/v1/teams/' + team.id + '/runs', 'POST', runBody, 'api-team-run');
    assert.equal(started.status, 202);
    const run = await started.json();
    const replay = await request('/api/v1/teams/' + team.id + '/runs', 'POST', runBody, 'api-team-run');
    assert.equal(replay.status, 202);
    assert.deepEqual(await replay.json(), { ...run, duplicate: true });
    await until(() => f.calls.length === 1);
    f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '方案', edits: [],
      plan: { questions: '', spec: '接口方案', tickets: '工单' } });
    await until(() => f.bench.listTeamRuns(team.id)[0]?.decision?.kind === 'plan');
    const runs = await (await request('/api/v1/team-runs')).json();
    assert.equal(runs.runs.some((entry: { id: string }) => entry.id === run.id), true);
    const listed = await (await request('/api/v1/teams/' + team.id + '/runs')).json();
    assert.equal(listed.runs[0].decision.kind, 'plan');
    assert.equal((await request('/api/v1/team-runs/' + run.id, 'POST', { command: 'pause' })).status, 200);
    assert.equal((await (await request('/api/v1/team-runs/' + run.id, 'POST', { command: 'resume' })).json()).control, 'running');
    assert.equal((await (await request('/api/v1/team-runs/' + run.id, 'POST', { command: 'stop' })).json()).stage, 'cancelled');
    assert.equal((await request('/api/v1/team-runs/' + run.id, 'POST', { command: 'bad' })).status, 422);
  } finally {
    service.closeRealtime();
    await new Promise<void>((resolve) => service.server.close(() => resolve()));
  }
});

test('团队运行支持暂停、继续和停止，停止会取消排队任务并保留历史', async (t) => {
  const f = await fixture(t);
  const created = f.bench.createTeamRun(f.team.id, f.runInput, 'team-control');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '方案', edits: [],
    plan: { questions: '', spec: '方案', tickets: '工单' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'plan_confirm');
  assert.equal(f.bench.listTeamRuns(f.team.id)[0].decision?.kind, 'plan');
  assert.equal((f.bench.listTeamRuns(f.team.id)[0].decision as { plan: { spec: string } }).plan.spec, '方案');
  const planned = f.bench.detail(created.rootTaskId);
  assert.equal(f.bench.teamRunAction(created.id, 'pause').control, 'paused');
  f.bench.confirmPlan(created.rootTaskId, planned.task.version, planned.plans[0].revision);
  await wait(60);
  assert.equal(f.calls.length, 1, '暂停期间不应启动开发');
  assert.equal(f.bench.listTeamRuns(f.team.id)[0].control, 'paused');
  assert.equal(f.bench.teamRunAction(created.id, 'resume').control, 'running');
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '开发完成',
    edits: [{ path: 'note.txt', content: 'v1\n' }] });
  await until(() => f.calls.length === 3);
  const stopped = f.bench.teamRunAction(created.id, 'stop');
  assert.equal(stopped.control, 'stopped');
  assert.equal(stopped.stage, 'cancelled');
  await until(() => f.bench.detail(created.rootTaskId).task.state === 'cancelled'
    || f.bench.detail(created.rootTaskId).runs[0].state === 'cancelled');
  const run = f.bench.listTeamRuns(f.team.id)[0];
  assert.equal(run.stage, 'cancelled');
  assert.equal(run.rootState, 'cancelled');
  assert.ok(run.tasks.length >= 3);
});

test('团队阻塞记录原因，继续返工会重置轮次并重新审查', async (t) => {
  const f = await fixture(t, 1);
  const created = f.bench.createTeamRun(f.team.id, f.runInput, 'team-blocked-retry');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '方案', edits: [],
    plan: { questions: '', spec: '方案', tickets: '工单' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'plan_confirm');
  const planned = f.bench.detail(created.rootTaskId);
  f.bench.confirmPlan(created.rootTaskId, planned.task.version, planned.plans[0].revision);
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '实现',
    edits: [{ path: 'note.txt', content: 'v1\n' }] });
  await until(() => f.calls.length === 3);
  f.calls[2].complete({ nativeId: f.calls[2].input.nativeId, summary: '需返工', edits: [],
    review: { verdict: 'changes_requested', feedback: '补充边界检查' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'blocked');
  let run = f.bench.listTeamRuns(f.team.id)[0];
  assert.match(String(run.blockedReason), /轮次已用尽/);
  const decision = run.decision as { kind: string; canRetry: boolean; canAccept: boolean };
  assert.equal(decision.kind, 'blocked');
  assert.equal(decision.canRetry, true);
  assert.equal(decision.canAccept, true);
  assert.equal(f.bench.teamRunAction(created.id, 'retry').stage, 'developing');
  await until(() => f.calls.length === 4);
  assert.match(f.calls[3].input.prompt, /补充边界检查/);
  run = f.bench.listTeamRuns(f.team.id)[0];
  assert.equal(run.reviewRounds, 0);
  f.calls[3].complete({ nativeId: f.calls[3].input.nativeId, summary: '修复完成',
    edits: [{ path: 'note.txt', content: 'v2\n' }] });
  await until(() => f.calls.length === 5);
  f.calls[4].complete({ nativeId: f.calls[4].input.nativeId, summary: '通过', edits: [],
    review: { verdict: 'approved', feedback: '通过' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'acceptance');
  assert.equal(f.bench.listTeamRuns(f.team.id)[0].decision?.kind, 'acceptance');
});

test('团队支持多成员按负载选择、自动确认方案、Leader 指引和关闭自动返工', async (t) => {
  const f = await fixture(t, 2);
  const altSettings = { runtimeId: 'alt', instructions: '', requireApproval: false, enabled: true };
  const developerAlt = await f.bench.createAgent(f.project.id, { ...altSettings, name: '备用开发' }, 'developer');
  const lead = await f.bench.createAgent(f.project.id,
    { runtimeId: 'test', name: '团队 Lead', instructions: '先核对验收标准', requireApproval: false, enabled: true }, 'product');
  const team = f.bench.createTeam({
    projectId: f.project.id, name: '多成员团队', enabled: true, maxReviewRounds: 2,
    autoRework: false, requirePlanConfirmation: false, leaderAgentId: lead.id,
    members: { product: [f.product.id], developer: [developerAlt.id, f.developer.id], reviewer: [f.reviewer.id] },
  });
  assert.equal(team.members.developer.length, 2);
  assert.equal(team.leader.id, lead.id);
  // 占住 alt 执行器，使团队按负载选择 test 执行器的开发 Agent。
  f.bench.create({ projectId: f.project.id, title: 'blocker', description: 'blocker', paths: ['note.txt'], acceptance: '', runtimeId: 'alt' }, 'alt-blocker');
  await until(() => f.calls.some((call) => call.runtime === 'alt'));
  const created = f.bench.createTeamRun(team.id, f.runInput, 'team-multi');
  await until(() => f.calls.some((call) => call.input.planDraft));
  const rootSession = f.db.prepare('SELECT runtime_id FROM sessions WHERE id=(SELECT session_id FROM tasks WHERE id=?)')
    .get(created.rootTaskId) as { runtime_id: string };
  assert.equal(rootSession.runtime_id, 'test');
  const planCall = f.calls.find((call) => call.input.planDraft)!;
  assert.match(planCall.input.prompt, /先核对验收标准/);
  assert.match(planCall.input.prompt, /团队 Lead/);
  planCall.complete({ nativeId: planCall.input.nativeId, summary: '方案', edits: [],
    plan: { questions: '', spec: '自动确认方案', tickets: '工单' } });
  await until(() => f.calls.some((call) => call.runtime === 'test' && !call.input.planDraft && !call.input.readOnlyReview));
  const devCall = f.calls.find((call) => call.runtime === 'test' && !call.input.planDraft && !call.input.readOnlyReview)!;
  assert.match(devCall.input.prompt, /先核对验收标准/);
  devCall.complete({ nativeId: devCall.input.nativeId, summary: '实现',
    edits: [{ path: 'note.txt', content: 'v1\n' }] });
  await until(() => f.calls.some((call) => call.input.teamReview));
  const reviewCall = f.calls.find((call) => call.input.teamReview)!;
  reviewCall.complete({ nativeId: reviewCall.input.nativeId, summary: '待修改', edits: [],
    review: { verdict: 'changes_requested', feedback: '希望调整实现' } });
  await until(() => f.bench.listTeamRuns(team.id)[0].stage === 'blocked');
  const run = f.bench.listTeamRuns(team.id)[0];
  assert.equal(run.autoRework, false);
  assert.match(String(run.blockedReason), /自动返工已关闭/);
  const outbox = f.db.prepare(`SELECT COUNT(*) AS total FROM m3_outbox o JOIN events e ON e.seq=o.event_seq
    WHERE e.type IN ('team.plan_ready','team.blocked')`).get() as { total: number };
  assert.ok(outbox.total > 0);
  assert.ok(run.timeline.some((event) => event.type === 'team.blocked'));
  assert.equal(run.artifacts.plan?.spec, '自动确认方案');
});

test('团队审批等待时团队页返回待审批文件信息', async (t) => {
  const f = await fixture(t);
  await f.bench.updateAgent(f.developer.id, 1, { name: '开发工程师', runtimeId: 'test', instructions: '',
    requireApproval: true, enabled: true });
  const created = f.bench.createTeamRun(f.team.id, f.runInput, 'team-approval');
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '方案', edits: [],
    plan: { questions: '', spec: '方案', tickets: '工单' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'plan_confirm');
  const planned = f.bench.detail(created.rootTaskId);
  f.bench.confirmPlan(created.rootTaskId, planned.task.version, planned.plans[0].revision);
  await until(() => f.calls.length === 2);
  f.calls[1].complete({ nativeId: f.calls[1].input.nativeId, summary: '实现',
    edits: [{ path: 'note.txt', content: 'approved\n' }] });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].decision?.kind === 'approval');
  const decision = f.bench.listTeamRuns(f.team.id)[0].decision as
    { approval: { id: string; digest: string; paths: string[]; editCount: number }; taskVersion: number };
  assert.deepEqual(decision.approval.paths, ['note.txt']);
  assert.equal(decision.approval.editCount, 1);
  const approval = f.bench.detail(created.rootTaskId).approval!;
  f.bench.decideApproval(decision.approval.id, decision.approval.digest, 'approve');
  await until(() => f.bench.detail(created.rootTaskId).task.state === 'review_required');
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'reviewing');
});

test('团队阶段事件会通过已绑定飞书话题发送通知', async (t) => {
  const f = await fixture(t);
  const topics = new Topics(f.storage, f.bench, () => Date.parse('2026-12-17T00:00:00Z'));
  const sent: string[] = [];
  topics.setTransport('feishu-test', { async send(_anchor, text) { sent.push(text); } });
  const created = f.bench.createTeamRun(f.team.id, f.runInput, 'team-topic-event');
  topics.bind({ channel: 'feishu-test', chatId: 'chat-1', threadId: 'thread-1', actorId: 'actor-1',
    taskId: created.rootTaskId, anchorMessageId: 'anchor-1', notify: true });
  await until(() => f.calls.length === 1);
  f.calls[0].complete({ nativeId: f.calls[0].input.nativeId, summary: '方案', edits: [],
    plan: { questions: '', spec: '方案', tickets: '工单' } });
  await until(() => f.bench.listTeamRuns(f.team.id)[0].stage === 'plan_confirm');
  await topics.tick();
  assert.ok(sent.some((text) => text.includes('团队任务已生成方案')), sent.join('\n'));
  assert.ok(sent.some((text) => text.includes(created.rootTaskId)));
});
