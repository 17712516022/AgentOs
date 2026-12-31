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
import type { WorkflowGraph, WorkflowNode } from '../src/v2/workflows.js';

async function until(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return;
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

function agentNode(key: string, extra: Partial<Extract<WorkflowNode, { type: 'agent' }>> = {}) {
  return { key, type: 'agent' as const, title: '节点 ' + key, description: '执行节点 ' + key,
    paths: ['note.txt'], ...extra };
}

function approvalNode(key: string, extra: Partial<Extract<WorkflowNode, { type: 'approval' }>> = {}) {
  return { key, type: 'approval' as const, title: '审批 ' + key, description: '确认继续', ...extra };
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agentos-workflows-'));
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
  const json = async (response: Response) => await response.json();
  const publish = async (name: string, graph: WorkflowGraph) => {
    let response = await request('/workflows', 'POST', { projectId: project.id, name, graph });
    assert.equal(response.status, 201, await response.clone().text());
    const created = await json(response) as { id: string };
    response = await request('/workflows/' + created.id + '/publish', 'POST', { versionNo: 1 });
    assert.equal(response.status, 200, await response.clone().text());
    return created.id;
  };
  const run = async (workflowId: string, key = randomUUID()) => {
    const response = await request('/workflows/' + workflowId + '/run', 'POST', {}, key);
    assert.equal(response.status, 202, await response.clone().text());
    return String((await json(response)).id);
  };
  const runView = async (runId: string) => await json(await request('/workflow-runs/' + runId)) as {
    id: string; state: string; nodes: { key: string; state: string; taskId: string | null; error: string | null }[];
  };
  return { root, bench, calls, request, json, project, publish, run, runView };
}

test('工作流定义按版本保存，校验 DAG 并显式发布', async (t) => {
  const f = await setup(t);
  const graph: WorkflowGraph = { nodes: [agentNode('build')] };
  let response = await f.request('/workflows', 'POST', { projectId: f.project.id, name: '发布流程', graph });
  assert.equal(response.status, 201, await response.clone().text());
  const created = await f.json(response) as { id: string; versionNo: number };
  assert.equal(created.versionNo, 1);
  let detail = await f.json(await f.request('/workflows/' + created.id)) as {
    workflow: { activeVersionNo: number | null; latestVersionNo: number };
    versions: { versionNo: number; graph: WorkflowGraph; publishedAt: number | null }[];
  };
  assert.equal(detail.workflow.activeVersionNo, null);
  assert.equal(detail.workflow.latestVersionNo, 1);
  assert.equal(detail.versions[0].versionNo, 1);
  assert.equal(detail.versions[0].publishedAt, null);

  const cyclic: WorkflowGraph = { nodes: [agentNode('a', { dependsOn: ['b'] }), agentNode('b', { dependsOn: ['a'] })] };
  response = await f.request('/workflows/' + created.id + '/versions', 'POST', { graph: cyclic });
  assert.equal(response.status, 422);
  const unknown: WorkflowGraph = { nodes: [agentNode('a', { dependsOn: ['missing'] })] };
  response = await f.request('/workflows/' + created.id + '/versions', 'POST', { graph: unknown });
  assert.equal(response.status, 422);

  response = await f.request('/workflows/' + created.id + '/versions', 'POST', {
    graph: { nodes: [agentNode('build', { title: '构建 v2' })] },
  });
  assert.equal(response.status, 201);
  const version2 = await f.json(response) as { versionNo: number };
  assert.equal(version2.versionNo, 2);

  response = await f.request('/workflows/' + created.id + '/run', 'POST', {}, 'workflow-before-publish');
  assert.equal(response.status, 409);
  response = await f.request('/workflows/' + created.id + '/publish', 'POST', { versionNo: 1 });
  assert.equal(response.status, 200);
  assert.equal((await f.json(response) as { activeVersionNo: number }).activeVersionNo, 1);
  detail = await f.json(await f.request('/workflows/' + created.id)) as typeof detail;
  assert.ok((detail.versions.find((version) => version.versionNo === 1)!.publishedAt ?? 0) > 0);
  assert.equal(detail.versions.find((version) => version.versionNo === 2)!.publishedAt, null);
  response = await f.request('/workflows/' + created.id + '/publish', 'POST', { versionNo: 2 });
  assert.equal(response.status, 200);
  assert.equal((await f.json(response) as { activeVersionNo: number }).activeVersionNo, 2);

  const list = await f.json(await f.request('/workflows')) as { workflows: { id: string; activeVersionNo: number }[] };
  assert.equal(list.workflows.length, 1);
  assert.equal(list.workflows[0].activeVersionNo, 2);
  response = await f.request('/workflows', 'POST', {
    projectId: '00000000-0000-4000-8000-000000000000', name: '不存在', graph: { nodes: [agentNode('a')] },
  });
  assert.equal(response.status, 404);
});

test('工作流按 DAG 并行调度 Agent 节点，汇合后等待人工审批并完成', async (t) => {
  const f = await setup(t);
  const graph: WorkflowGraph = { nodes: [
    agentNode('a', { title: '任务 A' }), agentNode('b', { title: '任务 B' }),
    approvalNode('join', { title: '汇合审批', dependsOn: ['a', 'b'] }),
    agentNode('c', { title: '任务 C', dependsOn: ['join'] }),
  ] };
  const workflowId = await f.publish('并行流程', graph);
  const runId = await f.run(workflowId, 'workflow-engine-key-1');
  await until(() => f.calls.length === 2);
  let run = await f.runView(runId);
  assert.equal(run.state, 'running');
  const byKey = () => new Map(run.nodes.map((node) => [node.key, node]));
  assert.equal(byKey().get('a')!.state, 'running');
  assert.equal(byKey().get('b')!.state, 'running');
  assert.equal(byKey().get('join')!.state, 'pending');
  assert.equal(byKey().get('c')!.state, 'pending');
  const taskA = byKey().get('a')!.taskId!;
  const taskB = byKey().get('b')!.taskId!;
  assert.ok(taskA && taskB && taskA !== taskB);

  const duplicate = await f.request('/workflows/' + workflowId + '/run', 'POST', {}, 'workflow-engine-key-1');
  assert.equal(duplicate.status, 202);
  assert.equal((await f.json(duplicate) as { id: string }).id, runId);
  assert.equal(f.calls.length, 2, '重复触发不应创建新任务');
  const runs = await f.json(await f.request('/workflow-runs?workflow=' + workflowId)) as { runs: unknown[] };
  assert.equal(runs.runs.length, 1);

  for (const call of f.calls.slice(0, 2)) {
    call.complete({ nativeId: call.input.nativeId, summary: '节点任务完成', edits: [] });
  }
  for (const taskId of [taskA, taskB]) {
    await until(() => f.bench.detail(taskId).task.state === 'review_required');
    const accepted = await f.request('/tasks/' + taskId, 'POST', {
      command: 'accept', version: f.bench.detail(taskId).task.version,
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
  }
  await until(async () => (await f.runView(runId)).nodes.find((node) => node.key === 'join')!.state === 'waiting_approval');
  run = await f.runView(runId);
  assert.equal(byKey().get('join')!.state, 'waiting_approval');
  assert.equal(byKey().get('c')!.state, 'pending');
  assert.equal(f.calls.length, 2);

  const approved = await f.request('/workflow-runs/' + runId, 'POST', { command: 'approve', nodeKey: 'join' });
  assert.equal(approved.status, 200, await approved.clone().text());
  await until(() => f.calls.length === 3);
  run = await f.runView(runId);
  assert.equal(byKey().get('join')!.state, 'succeeded');
  assert.equal(byKey().get('c')!.state, 'running');
  const taskC = byKey().get('c')!.taskId!;
  assert.ok(taskC);

  const repeatedApproval = await f.request('/workflow-runs/' + runId, 'POST', { command: 'approve', nodeKey: 'join' });
  assert.equal(repeatedApproval.status, 409);

  const lastCall = f.calls[2];
  lastCall.complete({ nativeId: lastCall.input.nativeId, summary: '节点任务完成', edits: [] });
  await until(() => f.bench.detail(taskC).task.state === 'review_required');
  const accepted = await f.request('/tasks/' + taskC, 'POST', {
    command: 'accept', version: f.bench.detail(taskC).task.version,
  });
  assert.equal(accepted.status, 200);
  await until(async () => (await f.runView(runId)).state === 'completed');
  run = await f.runView(runId);
  assert.equal(byKey().get('a')!.state, 'succeeded');
  assert.equal(byKey().get('b')!.state, 'succeeded');
  assert.equal(byKey().get('join')!.state, 'succeeded');
  assert.equal(byKey().get('c')!.state, 'succeeded');
});

test('人工节点拒绝遵循跳过策略，Agent 失败会终止工作流', async (t) => {
  const f = await setup(t);
  const skipFlow = await f.publish('跳过策略', { nodes: [
    approvalNode('gate', { onError: 'skip' }), agentNode('after', { dependsOn: ['gate'] }),
  ] });
  const runId = await f.run(skipFlow, 'workflow-error-policy-1');
  await until(async () => (await f.runView(runId)).nodes.find((node) => node.key === 'gate')!.state === 'waiting_approval');
  assert.equal(f.calls.length, 0);
  let response = await f.request('/workflow-runs/' + runId, 'POST', { command: 'reject', nodeKey: 'gate' });
  assert.equal(response.status, 200, await response.clone().text());
  await until(() => f.calls.length === 1);
  let run = await f.runView(runId);
  assert.equal(run.nodes.find((node) => node.key === 'gate')!.state, 'skipped');
  assert.equal(run.nodes.find((node) => node.key === 'after')!.state, 'running');
  const afterTask = run.nodes.find((node) => node.key === 'after')!.taskId!;
  assert.ok(afterTask);
  response = await f.request('/tasks/' + afterTask, 'POST', {
    command: 'stop', version: f.bench.detail(afterTask).task.version,
  });
  assert.equal(response.status, 200);
  await until(async () => (await f.runView(runId)).state === 'failed');
  run = await f.runView(runId);
  assert.equal(run.nodes.find((node) => node.key === 'after')!.state, 'failed');
  assert.match(run.nodes.find((node) => node.key === 'after')!.error ?? '', /子任务状态/);

  const failFlow = await f.publish('失败策略', { nodes: [
    approvalNode('gate'), agentNode('after', { dependsOn: ['gate'] }),
  ] });
  const failedRunId = await f.run(failFlow, 'workflow-error-policy-2');
  await until(async () => (await f.runView(failedRunId)).nodes.find((node) => node.key === 'gate')!.state === 'waiting_approval');
  response = await f.request('/workflow-runs/' + failedRunId, 'POST', { command: 'reject', nodeKey: 'gate' });
  assert.equal(response.status, 200);
  run = await f.runView(failedRunId);
  assert.equal(run.state, 'failed');
  assert.equal(run.nodes.find((node) => node.key === 'gate')!.state, 'failed');
  assert.equal(run.nodes.find((node) => node.key === 'after')!.state, 'cancelled');
  assert.equal(f.calls.length, 1, '失败后不应启动下游 Agent');
});
