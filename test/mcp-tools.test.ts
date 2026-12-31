import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import { mcpServerInvocation, mcpToolNames, type McpGrant } from '../src/v2/mcp.js';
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
  const root = mkdtempSync(join(tmpdir(), 'agentos-mcp-'));
  const allowed = join(root, 'repos');
  for (const name of ['a', 'b']) makeRepo(join(allowed, name));
  const calls: { input: RuntimeRequest; complete: (result: RuntimeResult) => void; fail: (error: Error) => void }[] = [];
  const runtime: Runtime = {
    id: 'test', label: 'Controlled Runtime', version: 'fixture', available: true, mcp: true,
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

test('MCP 工具使用 Run 作用域凭证，只读且按项目隔离', async (t) => {
  const f = await setup(t);
  const memory = await f.request('/memories', {
    projectId: f.project.id, title: '登录约定', content: '登录接口统一使用 snake_case',
  });
  assert.equal(memory.status, 201);
  await f.request('/memories', {
    projectId: f.otherProject.id, title: '其他约定', content: '不要向其他项目泄露',
  });

  const firstTask = await f.create('MCP 读取');
  await until(() => f.calls.length === 1);
  const grant = f.calls[0].input.mcp as McpGrant | undefined;
  assert.ok(grant, 'Run 应拿到临时的 MCP 工具凭证');
  assert.match(f.calls[0].input.prompt, /Read-only Agent OS MCP tools/);
  assert.equal(grant.endpoint, f.origin);

  const otherTask = await f.create('其他项目任务', f.otherProject.id);
  await until(() => f.calls.length === 2);

  const invalid = await fetch(f.origin + '/api/v1/mcp/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer invalid-token' },
    body: JSON.stringify({ name: 'search_memories', arguments: {} }),
  });
  assert.equal(invalid.status, 401);

  const invocation = mcpServerInvocation();
  const env = Object.fromEntries(Object.entries({
    ...process.env, AGENTOS_MCP_ENDPOINT: grant.endpoint, AGENTOS_MCP_TOKEN: grant.token,
  }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const transport = new StdioClientTransport({ command: invocation.command, args: invocation.args, env });
  const client = new Client({ name: 'agent-os-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [...mcpToolNames].sort());
    for (const tool of listed.tools) assert.equal(tool.annotations?.readOnlyHint, true);

    const search = await client.callTool({ name: 'search_memories', arguments: { query: '登录' } });
    assert.notEqual(search.isError, true);
    const memories = JSON.parse(String((search.content as { text?: string }[])[0]?.text));
    assert.equal(memories.memories.length, 1);
    assert.equal(memories.memories[0].title, '登录约定');
    assert.match(memories.memories[0].content, /snake_case/);
    assert.equal(memories.memories.some((entry: { title: string }) => entry.title === '其他约定'), false);

    const tasks = await client.callTool({ name: 'list_project_tasks', arguments: { limit: 10 } });
    assert.notEqual(tasks.isError, true);
    const taskList = JSON.parse(String((tasks.content as { text?: string }[])[0]?.text));
    const ids = taskList.tasks.map((task: { id: string }) => task.id);
    assert.ok(ids.includes(firstTask));
    assert.equal(ids.includes(otherTask), false);

    const firstCall = f.calls.find((call) => call.input.prompt.includes('Task MCP 读取'));
    firstCall!.complete({ nativeId: firstCall!.input.nativeId, summary: 'done', edits: [] });
    await until(() => f.bench.detail(firstTask).task.state === 'review_required');
    const revoked = await client.callTool({ name: 'search_memories', arguments: {} });
    assert.equal(revoked.isError, true);

    const audit = await (await f.request('/audit?limit=10')).json();
    assert.ok(audit.entries.some((entry: { operation: string; reason: string }) =>
      entry.operation === 'mcp' && entry.reason === 'run_token_required'));
  } finally {
    await client.close();
  }
});
