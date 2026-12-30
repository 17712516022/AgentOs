import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/v2/public/app.js', import.meta.url), 'utf8');
function section(start: string, end: string) {
  return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
}

test('多个并发强制刷新合并为一次后续对账', async () => {
  const releases: (() => void)[] = [];
  let calls = 0;
  const refresh = runInNewContext(section('let refreshJob;', 'async function fetchOverview()') + '\nrefresh;', {
    fetchOverview: () => { calls++; return new Promise<void>(resolve => releases.push(resolve)); },
  });
  const first = refresh();
  for (let i = 0; i < 30; i++) assert.equal(refresh(true), first);
  assert.equal(calls, 1);
  releases.shift()!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  releases.shift()!();
  await first;
  assert.equal(calls, 2);
});

test('API设置请求期限，写请求保留幂等键且不自动重试', async () => {
  let calls = 0;
  const deadlines: number[] = [];
  const api = runInNewContext(section('async function api(', 'function notice(') + '\napi;', {
    AbortSignal: { timeout: (ms: number) => { deadlines.push(ms); return AbortSignal.abort(new Error('deadline')); } },
    fetch: async (_url: string, options: RequestInit) => {
      calls++;
      if (calls === 2) assert.equal((options.headers as Record<string, string>)['Idempotency-Key'], 'same-request-key');
      options.signal!.throwIfAborted();
    },
  });
  await assert.rejects(api('/overview'), /deadline/);
  await assert.rejects(api('/tasks', { title: 'fixture' }, 'same-request-key'), /deadline/);
  assert.deepEqual(deadlines, [15_000, 120_000]);
  assert.equal(calls, 2);
});

test('读取失败后刷新入口释放，后续对账仍能执行', async () => {
  let calls = 0;
  const refresh = runInNewContext(section('let refreshJob;', 'async function fetchOverview()') + '\nrefresh;', {
    fetchOverview: async () => { if (++calls === 1) throw new Error('deadline'); },
  });
  await assert.rejects(refresh(), /deadline/);
  await refresh();
  assert.equal(calls, 2);
});

test('健康连接降低空闲读取，断线保留轮询，隐藏页降频，返回立即对账', () => {
  let now = 0;
  let tick: () => void = () => {};
  let visible: () => void = () => {};
  let calls = 0;
  const document = { hidden: false, addEventListener: (_: string, fn: () => void) => { visible = fn; } };
  const stream = { readyState: 1 };
  runInNewContext(source.slice(source.indexOf('let lastReconcile =')), {
    Date: { now: () => now }, document, stream, WebSocket: { OPEN: 1 }, state: { connected: true },
    refresh: () => { calls++; }, setInterval: (fn: () => void) => { tick = fn; },
  });
  for (now = 1600; now <= 60_800; now += 1600) tick();
  assert.equal(calls, 2);
  stream.readyState = 3;
  now = 64_000; tick();
  assert.equal(calls, 3);
  document.hidden = true;
  now = 80_000; tick();
  assert.equal(calls, 3);
  document.hidden = false; visible();
  assert.equal(calls, 4);
});
