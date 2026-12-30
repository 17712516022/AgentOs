import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectDeepSeek } from '../src/v2/deepseek.js';

type Reply = (body: any, headers: Record<string, string | string[] | undefined>) =>
  { status?: number; body: unknown; headers?: Record<string, string> };

async function mock(reply: Reply) {
  const requests: Array<{ body: any; headers: Record<string, string | string[] | undefined> }> = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, headers: request.headers });
    const result = reply(body, request.headers);
    response.writeHead(result.status ?? 200, { 'content-type': 'application/json', ...result.headers });
    response.end(JSON.stringify(result.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    origin: 'http://127.0.0.1:' + address.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const request = (overrides: Record<string, unknown> = {}) => ({
  cwd: '/tmp', prompt: 'change a.txt', nativeId: 'native-1', resume: false,
  signal: new AbortController().signal, ...overrides,
});

test('DeepSeek 开发任务返回结构化 edits，并发送 key 与模型', async (t) => {
  const server = await mock(() => ({ body: { choices: [{ message: { content: JSON.stringify({
    summary: 'done', edits: [{ path: 'a.txt', content: 'updated\n' }],
  }) } }] } }));
  t.after(server.close);
  const runtime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'secret', DEEPSEEK_BASE_URL: server.origin, DEEPSEEK_MODEL: 'deepseek-flash' } });
  assert.equal(runtime.available, true);
  const result = await runtime.run(request() as any);
  assert.deepEqual(result.edits, [{ path: 'a.txt', content: 'updated\n' }]);
  assert.equal(result.summary, 'done');
  assert.equal(result.nativeId, 'native-1');
  assert.equal(server.requests[0].body.model, 'deepseek-flash');
  assert.equal(server.requests[0].body.response_format.type, 'json_object');
  assert.equal(server.requests[0].headers.authorization, 'Bearer secret');
});

test('DeepSeek 方案与审查任务返回只读结构，edits 为空', async (t) => {
  const plan = await mock(() => ({ body: { choices: [{ message: { content: JSON.stringify({
    summary: 'plan', plan: { questions: 'q', spec: 's', tickets: 't' },
  }) } }] } }));
  const review = await mock(() => ({ body: { choices: [{ message: { content: JSON.stringify({ summary: 'review' }) } }] } }));
  t.after(plan.close);
  t.after(review.close);
  const planRuntime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: plan.origin } });
  const planResult = await planRuntime.run(request({ planDraft: true }) as any);
  assert.equal(planResult.plan?.spec, 's');
  assert.deepEqual(planResult.edits, []);
  const reviewRuntime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: review.origin } });
  const reviewResult = await reviewRuntime.run(request({ readOnlyReview: true }) as any);
  assert.equal(reviewResult.summary, 'review');
  assert.deepEqual(reviewResult.edits, []);
});

test('DeepSeek 兼容 Markdown 代码块中的 JSON', async (t) => {
  const server = await mock(() => ({ body: { choices: [{ message: { content: '\u0060\u0060\u0060json\n{"summary":"fenced","edits":[]}\n\u0060\u0060\u0060' } }] } }));
  t.after(server.close);
  const runtime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin } });
  const result = await runtime.run(request() as any);
  assert.equal(result.summary, 'fenced');
});

test('DeepSeek 非 JSON 内容与 HTTP 错误会被拒绝', async (t) => {
  const invalid = await mock(() => ({ body: { choices: [{ message: { content: 'not json' } }] } }));
  const denied = await mock(() => ({ status: 401, body: { error: { message: 'bad key' } } }));
  t.after(invalid.close);
  t.after(denied.close);
  const a = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: invalid.origin } });
  await assert.rejects(a.run(request() as any), /JSON/);
  const b = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: denied.origin } });
  await assert.rejects(b.run(request() as any), /DeepSeek API 401/);
});

test('DeepSeek 同一会话续接时带上上一轮摘要', async (t) => {
  let calls = 0;
  const server = await mock(() => {
    calls += 1;
    return { body: { choices: [{ message: { content: JSON.stringify({
      summary: calls === 1 ? 'first' : 'second', edits: [],
    }) } }] } };
  });
  const historyDir = mkdtempSync(join(tmpdir(), 'agentos-ds-history-'));
  t.after(server.close);
  t.after(() => rmSync(historyDir, { recursive: true, force: true }));
  const runtime = detectDeepSeek({
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin },
    historyDir,
  });
  await runtime.run(request() as any);
  await runtime.run(request({ resume: true }) as any);
  const resumed = server.requests[1].body.messages as Array<{ role: string; content: string }>;
  assert.deepEqual(resumed.map((message) => message.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(resumed[1].content, 'change a.txt');
  assert.equal(resumed[2].content, 'first');
  assert.equal(resumed[3].content, 'change a.txt');
  assert.equal(existsSync(join(historyDir, 'native-1.json')), true);

  await runtime.run(request({ nativeId: 'native-2', resume: true }) as any);
  const fresh = server.requests[2].body.messages as Array<{ role: string }>;
  assert.deepEqual(fresh.map((message) => message.role), ['system', 'user']);
});

test('DeepSeek 遇到 429 会等 Retry-After 后重试', async (t) => {
  let calls = 0;
  const server = await mock(() => {
    calls += 1;
    return calls === 1
      ? { status: 429, headers: { 'retry-after': '0' }, body: { error: { message: 'busy' } } }
      : { body: { choices: [{ message: { content: JSON.stringify({ summary: 'retried', edits: [] }) } }] } };
  });
  t.after(server.close);
  const runtime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin }, retries: 1 });
  const result = await runtime.run(request() as any);
  assert.equal(result.summary, 'retried');
  assert.equal(server.requests.length, 2);
});

test('DeepSeek 5xx 重试耗尽后返回状态错误', async (t) => {
  const server = await mock(() => ({ status: 503, body: { error: { message: 'down' } } }));
  t.after(server.close);
  const runtime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin }, retries: 1 });
  await assert.rejects(runtime.run(request() as any), /DeepSeek API 503/);
  assert.equal(server.requests.length, 2);
});

test('DeepSeek 输出被截断时给出明确提示', async (t) => {
  const server = await mock(() => ({ body: { choices: [{
    finish_reason: 'length', message: { content: '{"summary":"partial"' },
  }] } }));
  t.after(server.close);
  const runtime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin } });
  await assert.rejects(runtime.run(request() as any), /截断/);
});

test('DeepSeek 网络失败按配置重试，0 次时只请求一次', async () => {
  let retried = 0;
  const retrying = detectDeepSeek({
    env: { DEEPSEEK_API_KEY: 'k' },
    retries: 1,
    fetchImpl: (async () => { retried += 1; throw new TypeError('fetch failed'); }) as typeof fetch,
  });
  await assert.rejects(retrying.run(request() as any), /网络请求失败/);
  assert.equal(retried, 2);

  let once = 0;
  const noRetry = detectDeepSeek({
    env: { DEEPSEEK_API_KEY: 'k' },
    retries: 0,
    fetchImpl: (async () => { once += 1; throw new TypeError('fetch failed'); }) as typeof fetch,
  });
  await assert.rejects(noRetry.run(request() as any), /网络请求失败/);
  assert.equal(once, 1);
});

test('DeepSeek 关闭历史后不写入记忆', async (t) => {
  const server = await mock(() => ({ body: { choices: [{ message: { content: JSON.stringify({
    summary: 'ok', edits: [],
  }) } }] } }));
  const historyDir = mkdtempSync(join(tmpdir(), 'agentos-ds-off-'));
  t.after(server.close);
  t.after(() => rmSync(historyDir, { recursive: true, force: true }));
  const runtime = detectDeepSeek({
    env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin },
    historyDir,
    historyTurns: 0,
  });
  await runtime.run(request() as any);
  await runtime.run(request({ resume: true }) as any);
  const second = server.requests[1].body.messages as Array<{ role: string }>;
  assert.deepEqual(second.map((message) => message.role), ['system', 'user']);
  assert.equal(existsSync(join(historyDir, 'native-1.json')), false);
});

test('没有 key 时 DeepSeek 执行器不可用', () => {
  const runtime = detectDeepSeek({ env: {} });
  assert.equal(runtime.available, false);
  assert.equal(runtime.id, 'deepseek');
});

test('DeepSeek 团队审查返回 verdict 与 feedback', async (t) => {
  const server = await mock(() => ({ body: { choices: [{ message: { content: JSON.stringify({
    summary: 'ok', verdict: 'approved', feedback: '改动符合方案',
  }) } }] } }));
  t.after(server.close);
  const runtime = detectDeepSeek({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: server.origin } });
  const result = await runtime.run(request({ readOnlyReview: true, teamReview: true }) as any);
  assert.deepEqual(result.review, { verdict: 'approved', feedback: '改动符合方案' });
  assert.deepEqual(result.edits, []);
});
