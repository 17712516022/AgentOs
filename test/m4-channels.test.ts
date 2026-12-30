import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { openStorage, openStorageSnapshot } from '../src/storage/database.js';
import { applyLegacyImport, planLegacyImport } from '../src/storage/legacy.js';
import { Backups } from '../src/v2/backups.js';
import { detectCodex } from '../src/v2/codex.js';
import { Workbench } from '../src/v2/core.js';
import { feishuEvents, type FeishuConnector } from '../src/v2/feishu.js';
import { startFeishu } from '../src/v2/feishu-channels.js';
import { LegacySchedules } from '../src/v2/legacy-api.js';
import type { Runtime, RuntimeRequest, RuntimeResult } from '../src/v2/runtime.js';
import { listen } from '../src/v2/server.js';
import { Topics } from '../src/v2/topic.js';
import { realpath } from '../src/v2/workspace.js';
import { linkOrSkip } from './symlink.js';

async function until(check: () => boolean) {
  for (let tries = 0; tries < 200; tries++) {
    if (check()) return;
    await wait(20);
  }
  assert.fail('状态等待超时');
}

async function setup(t: TestContext, maxConcurrentRuns?: number, feishuOptions?: { env: NodeJS.ProcessEnv; connect: FeishuConnector }) {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-m4-test-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'note.txt'), 'original\n');
  for (const args of [['init','-q'], ['add','note.txt'],
    ['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture']]) execFileSync('git', args, { cwd: repo });
  const storage = openStorage(join(dir, 'db'));
  const calls: { runtime: string; input: RuntimeRequest; finish: (result: RuntimeResult) => void }[] = [];
  const runtimes: Runtime[] = ['claude','codex'].map((id) => ({
    id, label: id, version: '1', available: true,
    run: (input) => new Promise((finish, reject) => {
      calls.push({ runtime: id, input, finish });
      input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
    }),
  }));
  let now = Date.now();
  const bench = new Workbench(storage, runtimes, [await realpath(repo)], () => now, { maxConcurrentRuns });
  const topics = new Topics(storage, bench, () => now);
  const feishu = feishuOptions && await startFeishu(storage, topics, feishuOptions);
  const oldToken = 'synthetic-legacy-api-token';
  const service = await listen(bench, 0, { topics, feishu, backups: new Backups(storage),
    legacy: { schedules: new LegacySchedules(storage, bench), token: oldToken } });
  t.after(async () => {
    service.closeRealtime();
    feishu?.close();
    await Promise.all([bench.shutdown(), topics.stop(), new Promise<void>((done) => service.server.close(() => done()))]);
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const request = (path: string, method = 'GET', data?: object, headers: Record<string, string> = {}) =>
    fetch(service.origin + path, {
      method, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  const api = (path: string, method = 'GET', data?: object) => request('/api/v1' + path, method, data,
    { Authorization: 'Bearer ' + service.token, 'Idempotency-Key': 'fixture-' + randomUUID() });
  const project = await bench.register(repo);
  const input = { projectId: project.id, title: 'Fixture task', description: 'Original fixture request', paths: ['note.txt'], acceptance: '' };
  return { dir, bench, storage, repo, calls, topics, input, project, service, request, api, oldToken, feishu,
    runtimes, now: () => now, advance: (millis: number) => { now += millis; } };
}

test('M4 WebSocket 拒绝未认证和外站，按游标重放、过滤、重取快照', async (t) => {
  const f = await setup(t);
  const url = f.service.origin.replace('http:', 'ws:') + '/api/v1/ws';
  const auth = { Authorization: 'Bearer ' + f.service.token };
  for (const headers of [{}, { ...auth, Origin: 'http://elsewhere.invalid' }, { 'x-api-token': f.oldToken }]) {
    await assert.rejects(new Promise((_, reject) => new WebSocket(url, { headers, handshakeTimeout: 1000 }).on('error', reject)), /403/);
  }
  const { entries } = await (await f.api('/audit')).json();
  assert.deepEqual(entries.map(({ source, reason }: { source: string; reason: string }) => [source, reason]), [
    ['websocket','owner_auth_required'], ['websocket','untrusted_origin'], ['websocket','owner_auth_required'],
  ]);
  const login = await f.request('/api/v1/login', 'POST', { token: f.service.token }, { Origin: f.service.origin });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  function subscribe(after: number, project: string, browser = false) {
    const ws = new WebSocket(url, { headers: browser ? { Cookie: cookie, Origin: f.service.origin } : auth });
    const frames: { type: string; cursor: number; events?: { seq: number; task_id: string; payload?: unknown }[] }[] = [];
    ws.on('open', () => ws.send(JSON.stringify({ op: 'subscribe', after, projects: [project] })));
    ws.on('message', (frame) => frames.push(JSON.parse(frame.toString())));
    return { ws, frames };
  }
  const cursor = f.bench.eventCursor();
  const pageCalls = t.mock.method(f.bench, 'events');
  const sharedBounds = t.mock.method(f.bench, 'eventBounds');
  const live = subscribe(cursor, f.project.id, true);
  await until(() => live.frames[0]?.type === 'snapshot');
  const quiet = subscribe(cursor, f.project.id);
  await until(() => quiet.frames[0]?.type === 'snapshot');
  const before = sharedBounds.mock.callCount();
  await until(() => sharedBounds.mock.callCount() > before);
  assert.equal(pageCalls.mock.callCount(), 0);
  quiet.ws.close();
  const task = await (await f.api('/tasks', 'POST', { ...f.input, requirePlan: true })).json();
  f.bench.savePlan(task.id, 1, { questions: '', spec: 'private plan content', tickets: 'test' });
  await until(() => live.frames.some((frame) => frame.events?.some((event) => event.task_id === task.id)));
  const rows = live.frames.flatMap((frame) => frame.events ?? []);
  assert.ok(rows.every((row) => !('payload' in row)));
  assert.ok(!JSON.stringify(rows).includes('private plan content'));
  live.ws.close();
  const replay = subscribe(cursor, f.project.id);
  await until(() => replay.frames.length >= 2);
  assert.deepEqual(replay.frames[1].events, (await (await f.api('/events?after=' + cursor + '&project=' + f.project.id)).json()).events);
  replay.ws.close();
  const filtered = subscribe(cursor, randomUUID());
  await until(() => filtered.frames.length >= 2);
  assert.deepEqual(filtered.frames[1].events, []);
  assert.ok(filtered.frames[1].cursor > cursor);
  filtered.ws.close();
  const stale = subscribe(9_999_999, f.project.id);
  await until(() => stale.frames[1]?.type === 'resync_required');
  assert.equal(stale.frames[1].cursor, f.bench.eventCursor());
});

test('M5 WebSocket 多页重放按已应用游标续接，历史游标过期后取业务快照', async (t) => {
  const f = await setup(t);
  const url = f.service.origin.replace('http:', 'ws:') + '/api/v1/ws';
  type Frame = { type: string; cursor: number; events?: { seq: number }[] };
  function subscribe(after: number) {
    const socket = new WebSocket(url, { headers: { Authorization: 'Bearer ' + f.service.token }, handshakeTimeout: 1000 });
    const frames: Frame[] = [];
    socket.on('error', () => {});
    socket.on('open', () => socket.send(JSON.stringify({ op: 'subscribe', after, projects: [f.project.id] })));
    socket.on('message', (frame) => frames.push(JSON.parse(frame.toString())));
    t.after(() => socket.terminate());
    return { socket, frames };
  }
  const start = f.bench.eventCursor();
  const add = f.storage.db.prepare(`
    INSERT INTO events (event_id,type,schema_version,project_id,task_id,run_id,correlation_id,payload_json,occurred_at)
    VALUES (?,'fixture.recovery',1,?,NULL,NULL,?,'{}',?)
  `);
  f.storage.transaction(() => {
    for (let index = 0; index < 230; index++) add.run(randomUUID(), f.project.id, f.project.id, f.now());
  });
  const first = subscribe(start);
  await until(() => first.frames.some((frame) => frame.type === 'events'));
  const applied = first.frames.find((frame) => frame.type === 'events')!;
  assert.equal(applied.events?.length, 100);
  assert.equal(applied.cursor, start + 100);
  first.socket.terminate();
  const task = f.bench.create(f.input, 'event-recovery-fixture').id;
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Recovery fixture result', edits: [] });
  await until(() => f.bench.detail(task).task.state === 'review_required');
  const latest = f.bench.eventCursor();
  const resumed = subscribe(applied.cursor);
  await until(() => resumed.frames.some((frame) => frame.type === 'events' && frame.cursor === latest));
  assert.deepEqual(resumed.frames.flatMap((frame) => frame.events?.map((event) => event.seq) ?? []),
    Array.from({ length: latest - applied.cursor }, (_, index) => applied.cursor + 1 + index));
  resumed.socket.terminate();

  // Simulate a retained-history floor by removing only the fixture's unused event prefix.
  f.storage.db.prepare('DELETE FROM events WHERE seq<=?').run(start + 150);
  const stale = subscribe(applied.cursor);
  await until(() => stale.frames.at(-1)?.type === 'resync_required');
  assert.deepEqual(stale.frames.map((frame) => frame.type), ['snapshot', 'resync_required']);
  assert.equal(stale.frames.at(-1)?.cursor, latest);
  const overview = await (await f.api('/overview')).json();
  assert.equal(overview.cursor, latest);
  assert.equal(overview.tasks.find((item: { id: string }) => item.id === task).state, 'review_required');
  const restored = subscribe(overview.cursor);
  const completed = f.bench.detail(task);
  f.bench.action(task, 'accept', completed.task.version);
  await until(() => restored.frames.some((frame) => frame.type === 'events' && frame.cursor > latest));
  assert.equal((await (await f.api('/tasks/' + task)).json()).task.state, 'completed');
});

test('M4 Web / 飞书显式绑定和后续排队，保留原生会话范围，通知独立重试', async (t) => {
  const f = await setup(t);
  const taskId = (await (await f.api('/tasks', 'POST', { ...f.input, runtimeId: 'codex', requireApproval: true })).json()).id;
  const first = f.bench.detail(taskId);
  const scope = { channel: 'demo-dev', chatId: 'synthetic-chat', threadId: 'synthetic-thread', actorId: 'synthetic-user' };
  const raw = JSON.parse(readFileSync(new URL('./fixtures/m0/legacy-source.json', import.meta.url), 'utf8'));
  const source = join(f.dir, 'legacy');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(join(source, 'data'), { recursive: true });
  for (const [file, value] of Object.entries(raw)) writeFileSync(join(source, file), JSON.stringify(value));
  applyLegacyImport(f.storage, planLegacyImport(source, 'fixture'));
  const { candidates } = await (await f.api('/topics/candidates')).json();
  const old = candidates.find((candidate: { threadId: string }) => candidate.threadId === scope.threadId);
  const binding = { ...scope, taskId, anchorMessageId: 'synthetic-anchor', notify: true, legacyRecordId: old.id };
  assert.equal((await f.api('/topics', 'POST', { ...binding, chatId: 'different-chat' })).status, 422);
  assert.deepEqual(await (await f.api('/topics', 'POST', binding)).json(), { taskId, historical: true });
  const session = f.bench.detail(taskId).session;
  assert.ok(session);
  assert.equal(session.native_session_id, null);
  const receive = (messageId: string, text: string, overrides = {}) => f.topics.receive({ ...scope, messageId, text, ...overrides });
  assert.equal(receive('unbound', '/status', { actorId: 'unknown-user' }), undefined);
  assert.match(receive('before', '/status')!.text, /执行中|已排队/);
  await until(() => f.calls.length === 1);
  const follow = receive('next', '下一项只更新选中的文件');
  assert.match(follow!.text, /已排队/);
  assert.match(follow!.text, /执行引擎：codex/);
  assert.match(follow!.text, /改动范围：note\.txt/);
  assert.match(follow!.text, /处理方式：.*等你验收/);
  assert.deepEqual(receive('next', '下一项只更新选中的文件'), { ...follow, duplicate: true });
  assert.equal(f.calls.length, 1);
  const nextId = String(f.topics.list()[0].task_id);
  assert.notEqual(nextId, taskId);
  assert.equal(f.bench.detail(nextId).task.session_id, first.task.session_id);
  assert.equal(f.bench.detail(nextId).task.state, 'queued');
  assert.equal(f.bench.detail(taskId).task.description, f.input.description);
  assert.equal(f.calls[0].runtime, 'codex');
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, runtimeId: 'claude', sessionId: first.task.session_id })).status, 422);
  const nativeId = randomUUID();
  f.calls[0].finish({ nativeId, summary: 'Done', edits: [{ path: 'note.txt', content: 'pending approval\n' }] });
  await until(() => f.bench.detail(taskId).task.state === 'waiting_approval');
  assert.equal(f.bench.detail(nextId).task.state, 'queued');
  const scopedStatus = f.topics.status(scope)!;
  assert.ok(scopedStatus.includes(nextId) && scopedStatus.includes(taskId));
  assert.match(scopedStatus, /前序任务等待写入审批/);
  const approvalNotices: string[] = [];
  f.topics.setTransport(scope.channel, { async send(_anchor, text) { approvalNotices.push(text); } });
  await f.topics.tick();
  assert.equal(approvalNotices.length, 1);
  assert.match(approvalNotices[0], /写入审批/);
  assert.ok(approvalNotices[0].includes(taskId));
  const approval = f.bench.detail(taskId).approval!;
  f.bench.decideApproval(approval.id, approval.digest, 'approve');
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].input.nativeId, nativeId);
  assert.equal(f.calls[1].input.resume, true);
  f.calls[1].finish({ nativeId, summary: 'internal context should not go to Feishu', edits: [] });
  await until(() => f.bench.detail(nextId).task.state === 'review_required');

  const badConfig = join(f.dir, 'broken.json');
  writeFileSync(badConfig, 'not JSON');
  const invalid = await startFeishu(f.storage, f.topics, { file: badConfig });
  assert.equal(invalid.status().configurationError, true);
  assert.equal((await f.api('/health')).status, 200);
  invalid.close();

  const deliveries: { key: string; text: string }[] = [];
  f.topics.setTransport(scope.channel, { async send(anchor, text, key, topic) {
    assert.equal(anchor, 'synthetic-anchor');
    assert.deepEqual(topic, { chatId: scope.chatId, threadId: scope.threadId });
    assert.doesNotMatch(text, /internal context/);
    deliveries.push({ key, text });
    if (deliveries.length === 1) throw new Error('Offline');
  } });
  await f.topics.tick();
  const started = deliveries.find((item) => item.text.includes('开始执行'))!;
  assert.match(started.text, /codex/);
  assert.equal(deliveries.filter((item) => item.text.includes('开始执行')).length, 1);
  assert.equal(deliveries.filter((item) => !item.text.includes('开始执行')).length, 2);
  assert.equal(f.bench.detail(nextId).task.state, 'review_required');
  await f.topics.tick();
  assert.equal(deliveries.length, 3);
  f.advance(6000);
  await f.topics.tick();
  assert.equal(deliveries.length, 4);
  assert.equal(deliveries[3].key, deliveries[0].key);
  assert.notEqual(deliveries[1].key, deliveries[2].key);
  const next = new Topics(f.storage, f.bench);
  next.setTransport(scope.channel, { async send() { assert.fail('Already delivered'); } });
  await next.tick();
  assert.match(receive('new', '/new')!.text, /下一条.*新会话/);
  assert.match(receive('fresh', '使用新上下文')!.text, /已排队/);
  const fresh = String(f.topics.list()[0].task_id);
  await until(() => f.calls.length === 3);
  assert.equal(f.calls[2].runtime, 'codex');
  assert.notEqual(f.bench.detail(fresh).task.session_id, first.task.session_id);
  assert.equal(f.calls[2].input.resume, false);
  assert.match(receive('switch', '/claude 用同一文件范围开启新会话')!.text, /已排队/);
  await until(() => f.calls.length === 4);
  assert.equal(f.calls[3].runtime, 'claude');
  assert.equal(f.calls[3].input.resume, false);
  assert.match(receive('close', '/close')!.text, /已解绑/);
  assert.equal(receive('after-close', '/status'), undefined);
  assert.equal(f.bench.detail(fresh).task.state, 'running');
});

test('M4 飞书事件与卡片只向已绑定操作者返回状态，拒绝旧写入回调', async (t) => {
  const f = await setup(t);
  const taskId = f.bench.create({ ...f.input, requirePlan: true }, 'card-fixture-task').id;
  f.topics.bind({ taskId, channel: 'fixture', chatId: 'oc_demo', actorId: 'ou_owner', threadId: 'omt_demo' });
  const replies: { content: string; kind?: string }[] = [];
  const dispatcher = feishuEvents('fixture', 'ou_bot', f.topics, async (_anchor, content, _key, kind) => {
    replies.push({ content, kind });
  }, () => false);
  const emit = (event_type: string, event: object) => dispatcher.invoke({ schema: '2.0', header: { event_type }, event }, { needCheck: false });
  const message = (from: string, content: string) => emit('im.message.receive_v1', {
    sender: { sender_type: 'user', sender_id: { open_id: from } },
    message: { message_type: 'text', content: JSON.stringify({ text: content }), message_id: 'om_demo',
      chat_id: 'oc_demo', chat_type: 'group', thread_id: 'omt_demo' },
  });
  await message('ou_other', '/status');
  await message('ou_owner', 'unmentioned group text');
  assert.equal(replies.length, 0);
  await message('ou_owner', '/status');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, 'interactive');
  const value = JSON.parse(replies[0].content).elements[1].actions[0].value;
  const click = (open_id: string, open_chat_id: string, action: object) => emit('card.action.trigger',
    { operator: { open_id }, context: { open_chat_id }, action: { value: action } });
  assert.equal(await click('ou_other', 'oc_demo', value), undefined);
  assert.equal(await click('ou_owner', 'oc_other', value), undefined);
  assert.equal(await click('ou_owner', 'oc_demo', { ...value, operation: 'approve' }), undefined);
  assert.match((await click('ou_owner', 'oc_demo', value)).toast.content, /等待确认方案/);
  assert.equal(f.bench.detail(taskId).task.state, 'draft');
  const { entries } = await (await f.api('/audit')).json();
  assert.deepEqual(entries.map(({ source, operation, reason }: { source: string; operation: string; reason: string }) =>
    [source, operation, reason]), [
    ['feishu', 'status_card', 'topic_scope'], ['feishu', 'topic_message', 'topic_scope'],
  ]);
  assert.doesNotMatch(JSON.stringify(entries), /ou_other|oc_demo|omt_demo/);
});

test('M4 旧定时 API 同库执行、认证隔离、更新和归档', async (t) => {
  const f = await setup(t);
  const id = f.bench.create({ ...f.input, requirePlan: true }, 'legacy-test-task').id;
  const path = '/api/schedules';
  const oldHeaders = { 'X-API-Token': f.oldToken, 'Idempotency-Key': 'legacy-create-first' };
  const legacy = (suffix: string, method = 'GET', data?: object) => f.request(path + suffix, method, data, oldHeaders);
  const input = { creatorOpenId: 'fixture-actor', chatId: 'fixture-chat', targetBotId: 'demo-dev', prompt: 'Original',
    rule: { kind: 'interval', everyMs: 60_000 } };
  assert.equal((await f.request(path)).status, 401);
  assert.equal((await f.request('/api/v1/overview', 'GET', undefined, oldHeaders)).status, 401);
  assert.equal((await legacy('', 'POST', input)).status, 422);
  f.topics.bind({ taskId: id, channel: input.targetBotId, chatId: input.chatId, actorId: input.creatorOpenId, threadId: 'test-thread' });
  const { schedule } = await (await legacy('', 'POST', input)).json();
  assert.equal(schedule.targetBotId, input.targetBotId);
  assert.equal((await (await legacy('', 'POST', input)).json()).schedule.id, schedule.id);
  assert.equal((await legacy('', 'POST', { ...input, prompt: 'Different' })).status, 409);
  const scope = { chatId: input.chatId, creatorOpenId: input.creatorOpenId };
  assert.equal((await legacy('/manage', 'POST', { ...scope, creatorOpenId: 'someone-else',
    request: { action: 'update', id: schedule.id, prompt: 'Wrong scope' } })).status, 404);
  const { schedule: edited } = await (await legacy('/manage', 'POST', { ...scope,
    request: { action: 'update', id: schedule.id, prompt: 'Updated instruction' } })).json();
  assert.equal(edited.prompt, 'Updated instruction');
  assert.match((await (await legacy('/manage', 'POST', { ...scope, request: { action: 'list' } })).json()).notice, new RegExp(schedule.id));
  assert.equal((await (await legacy('/' + schedule.id, 'PATCH', { action: 'pause' })).json()).schedule.status, 'paused');
  assert.equal((await (await legacy('/' + schedule.id, 'PATCH', { action: 'resume' })).json()).schedule.status, 'active');
  for (let retry = 0; retry < 2; retry++) assert.equal((await legacy('/' + schedule.id + '/run', 'POST')).status, 200);
  const { runs } = await (await legacy('/' + schedule.id + '/runs')).json();
  assert.equal(runs.length, 1);
  await until(() => f.calls.length === 1);
  assert.match(f.calls[0].input.prompt, /Updated instruction/);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'planned', edits: [{ path: 'note.txt', content: 'proposed from legacy schedule\n' }] });
  const firedTask = runs[0].taskId;
  await until(() => f.bench.detail(firedTask).task.state === 'waiting_approval');
  const proposal = f.bench.detail(firedTask).approval!;
  f.bench.decideApproval(proposal.id, proposal.digest, 'approve');
  await until(() => f.bench.detail(firedTask).task.state === 'review_required');
  const firstHistory = (await (await legacy('/' + schedule.id + '/runs')).json()).runs[0];
  assert.equal(firstHistory.status, 'succeeded');
  const originalTask = f.bench.detail(firedTask).task;
  f.bench.action(firedTask, 'rework', originalTask.version, 'Inspect again', true);
  await until(() => f.calls.length === 2);
  f.bench.action(firedTask, 'stop', f.bench.detail(firedTask).task.version);
  await until(() => f.bench.detail(firedTask).task.state === 'cancelled');
  assert.deepEqual((await (await legacy('/' + schedule.id + '/runs')).json()).runs[0], firstHistory);

  f.topics.unbind(input.targetBotId, input.chatId, 'test-thread');
  assert.deepEqual((await (await legacy('', 'POST', input)).json()).schedule, schedule);
  assert.equal((await legacy('', 'POST', { ...input, targetBotId: 'another-bot' })).status, 409);
  assert.equal((await legacy('/' + schedule.id, 'DELETE')).status, 200);
  assert.deepEqual((await (await legacy('')).json()).schedules, []);
  assert.equal((await (await legacy('/' + schedule.id + '/runs')).json()).runs[0].taskId, runs[0].taskId);
  assert.deepEqual(await (await f.api('/schedules')).json(), []);
  assert.equal(f.storage.db.prepare('SELECT COUNT(*) AS count FROM m3_schedule_firings').get()?.count, 1);
});

test('M4 Codex CLI 只读启动、结构化结果、原生续接、工具拒绝和停止', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-m4-codex-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, 'codex-fixture.mjs');
  const native = randomUUID();
  writeFileSync(command, `#!${process.execPath}
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-fixture 1'); process.exit(0); }
if (args[0] === 'features') { console.log('shell_tool stable true'); process.exit(0); }
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'exec' && args[1] === '--help') {
  console.log('--sandbox read-only --ignore-user-config --ignore-rules --output-schema'); process.exit(0);
}
const option = (flag) => args[args.indexOf(flag) + 1];
if (option('--sandbox') !== 'read-only' || option('-a') !== 'never' ||
    !args.includes('--ignore-user-config') || !args.includes('--ignore-rules') ||
    !['shell_tool','hooks','plugins'].every((feature) => args.some((value, index) => value === '--disable' && args[index + 1] === feature)) ||
    args.some((arg) => arg.includes('bypass'))) process.exit(3);
const schema = JSON.parse(readFileSync(option('--output-schema'), 'utf8'));
const prompt = readFileSync(0, 'utf8');
const send = (value) => console.log(JSON.stringify(value));
if (prompt === 'http') {
  const provider = args.find((arg) => arg.startsWith('model_providers.agentos_chatgpt_http='));
  if (!provider?.includes('base_url="https://chatgpt.com/backend-api/codex"') ||
      !provider.includes('supports_websockets=false') || process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) process.exit(5);
}
if (prompt === 'oversize') {
  await new Promise((resolve) => process.stdout.write('x'.repeat(1_600_000), resolve));
  process.exit(0);
}
if (prompt === 'never') await new Promise(() => setInterval(() => {}, 1000));
if (args.includes('resume') && option('resume') !== '${native}') process.exit(4);
const thread = prompt === 'wrong-thread' ? '${randomUUID()}' : '${native}';
send({ type: 'thread.started', thread_id: thread });
if (prompt === 'try-tools') send({ type: 'item.started', item: { type: 'command_execution' } });
const result = schema.required.includes('edits') ? { summary: 'updated', edits: [{ path: 'note.txt', content: 'edit' }] } : { summary: 'read-only' };
send({ type: 'item.completed', item: {type: 'agent_message', text: JSON.stringify(result)} });
send({ type: 'turn.completed' });
`, { mode: 0o700 });
  const runtime = await detectCodex(command);
  assert.equal(runtime.available, true);
  const request = { cwd: dir, prompt: 'write', nativeId: randomUUID(), resume: false, signal: AbortSignal.timeout(5000) };
  const result = await runtime.run(request);
  assert.equal(result.nativeId, native);
  assert.deepEqual(result.edits, [{ path: 'note.txt', content: 'edit' }]);
  const http = await detectCodex(command, undefined, 'chatgpt-http');
  assert.equal(http.transport, 'chatgpt-http');
  assert.equal((await http.run({ ...request, prompt: 'http' })).nativeId, native);
  const apiKeyCli = join(dir, 'codex-api-key.mjs');
  writeFileSync(apiKeyCli, readFileSync(command, 'utf8').replace('Logged in using ChatGPT', 'Logged in using an API key'), { mode: 0o700 });
  const rejected = await detectCodex(apiKeyCli, undefined, 'chatgpt-http');
  assert.equal(rejected.available, false);
  await assert.rejects(rejected.run(request), /需要.*ChatGPT 登录/);
  const resumed = { ...request, nativeId: native, resume: true, readOnlyReview: true };
  assert.deepEqual(await runtime.run(resumed), { nativeId: native, summary: 'read-only', edits: [] });
  await assert.rejects(runtime.run({ ...resumed, prompt: 'wrong-thread' }), /续接失败/);
  await assert.rejects(runtime.run({ ...request, prompt: 'try-tools' }), /未授权的工具调用/);
  await assert.rejects(runtime.run({ ...request, prompt: 'oversize' }), /输出超过上限/);
  const controller = new AbortController();
  const running = runtime.run({ ...request, prompt: 'never', signal: controller.signal });
  setTimeout(() => controller.abort(new Error('owner stopped')), 100);
  await assert.rejects(running, /owner stopped/);
});

test('M5 项目重命名校验登录与版本，保留原有会话和任务关联', async (t) => {
  const f = await setup(t);
  const task = f.bench.create({ ...f.input, requirePlan: true }, 'existing-project-task');
  const detail = f.bench.detail(task.id);
  const cursor = f.bench.eventCursor();
  const path = '/projects/' + f.project.id;
  const data = { name: '名称更新', version: f.project.version };
  assert.equal((await f.request('/api/v1' + path, 'POST', data, { Origin: f.service.origin })).status, 401);
  assert.equal((await f.api(path, 'POST', { ...data, name: '  ' })).status, 422);
  const response = await f.api(path, 'POST', data);
  assert.equal(response.status, 200);
  const project = await response.json();
  assert.equal(project.name, data.name);
  assert.equal(project.version, f.project.version + 1);
  assert.equal(project.workspace_root, f.project.workspace_root);
  assert.equal((await f.api(path, 'POST', { ...data, name: '过期编辑' })).status, 409);
  assert.equal(f.bench.detail(task.id).task.session_id, detail.task.session_id);
  const snapshot = f.bench.overview();
  assert.equal(snapshot.tasks.find((item) => item.id === task.id)?.project_name, data.name);
  assert.equal(snapshot.sessions.find((item) => item.id === detail.task.session_id)?.last_task_id, task.id);
  assert.deepEqual(f.bench.events(cursor, 100).events.map((event) => event.type), ['project.updated']);
});

test('下载的 Run 补丁可用 Git 核对及应用，并固定在原执行记录', async (t) => {
  const f = await setup(t);
  const filename = '设计 说明.md';
  const added = 'docs/empty.md';
  writeFileSync(join(f.repo, filename), 'Original text without newline');
  execFileSync('git', ['add', '--', filename], { cwd: f.repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Patch fixture'], { cwd: f.repo });
  const task = f.bench.create({ ...f.input, paths: [filename, added], requireApproval: true }, 'download-run-patch').id;
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Patch evidence',
    edits: [{ path: filename, content: 'Accepted fixture contents\n' }, { path: added, content: '' }] });
  await until(() => f.bench.detail(task).task.state === 'waiting_approval');
  const pending = f.bench.detail(task);
  const run = pending.runs[0].id;
  const route = '/tasks/' + task + '/runs/' + run + '/patch';
  assert.equal((await f.api(route)).status, 404);
  assert.equal((await f.request('/api/v1' + route)).status, 401);
  f.bench.decideApproval(pending.approval!.id, pending.approval!.digest, 'approve');
  await until(() => f.bench.detail(task).task.state === 'review_required');
  const current = f.bench.detail(task);
  const response = await f.api(route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="agentos-' + run + '.patch"');
  assert.equal(response.headers.get('x-agentos-patch-strip'), '2');
  assert.equal(response.headers.get('x-agentos-base-commit'), current.runs[0].evidence?.revision);
  const patch = await response.text();
  assert.equal(patch, current.runs[0].evidence?.diff);
  const differentTask = f.bench.create({ ...f.input, requirePlan: true }, 'different-patch-task').id;
  assert.equal((await f.api('/tasks/' + differentTask + '/runs/' + run + '/patch')).status, 404);

  const receiver = join(f.dir, 'receiver');
  // Keep line endings byte-identical to the workbench's isolated copies; Git for Windows
  // otherwise converts text to CRLF on checkout/apply according to the system config.
  const noConvert = ['-c', 'core.autocrlf=false'];
  execFileSync('git', [...noConvert, 'clone', '-q', '--', f.repo, receiver]);
  const patchFile = join(f.dir, 'export.patch');
  writeFileSync(patchFile, patch);
  execFileSync('git', [...noConvert, 'apply', '--check', '-p2', patchFile], { cwd: receiver });
  execFileSync('git', [...noConvert, 'apply', '-p2', patchFile], { cwd: receiver });
  assert.equal(readFileSync(join(receiver, filename), 'utf8'), 'Accepted fixture contents\n');
  assert.equal(readFileSync(join(receiver, added), 'utf8'), '');
  assert.equal(readFileSync(join(f.repo, filename), 'utf8'), 'Original text without newline');
  assert.equal(existsSync(join(f.repo, added)), false);

  f.bench.action(task, 'rework', current.task.version, 'Adjust the explanation again');
  await until(() => f.calls.length === 2);
  f.calls[1].finish({ nativeId: f.calls[1].input.nativeId, summary: 'Second Run',
    edits: [{ path: filename, content: 'Second delivery contents\n' }] });
  await until(() => f.bench.detail(task).task.state === 'waiting_approval');
  const next = f.bench.detail(task);
  f.bench.decideApproval(next.approval!.id, next.approval!.digest, 'approve');
  await until(() => f.bench.detail(task).task.state === 'review_required');
  f.bench.action(task, 'accept', f.bench.detail(task).task.version);
  assert.equal(await (await f.api(route)).text(), patch);
  const update = await f.api('/tasks/' + task + '/runs/' + next.runs[0].id + '/patch');
  assert.equal(update.status, 200);
  const updatePatch = await update.text();
  assert.match(updatePatch, /-Accepted fixture contents/);
  assert.match(updatePatch, /\+Second delivery contents/);
  writeFileSync(patchFile, updatePatch);
  execFileSync('git', [...noConvert, 'apply', '--check', '-p2', patchFile], { cwd: receiver });
});

test('决策列表只显示当前可处理的版本和成果，支持筛选及分页', async (t) => {
  const f = await setup(t, 1);
  assert.equal((await f.request('/api/v1/decisions')).status, 401);
  assert.equal((await f.api('/decisions?kind=unknown')).status, 422);
  const createDraft = (key: string, projectId = f.project.id) =>
    f.bench.create({ ...f.input, projectId, title: key, requirePlan: true }, key).id;
  const plan = { questions: '', spec: 'Private planning details', tickets: 'Fixture ticket' };
  createDraft('draft-without-a-plan');
  const planned = createDraft('planned-decision');
  f.bench.savePlan(planned, 1, plan);
  f.bench.savePlan(planned, f.bench.detail(planned).task.version, plan);
  const other = randomUUID();
  f.storage.db.prepare("INSERT INTO projects VALUES (?, ?, 'Other fixture', ?, 'active', 1, 1, 1)")
    .run(other, '/decision-other-fixture', '/decision-other-fixture');
  const otherPlan = createDraft('other-project-plan', other);
  f.bench.savePlan(otherPlan, 1, plan);
  const review = f.bench.create({ ...f.input, title: 'Review this result' }, 'ready-for-user-review').id;
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Completed without edits', edits: [] });
  await until(() => f.bench.detail(review).task.state === 'review_required');
  const reviewRun = f.bench.detail(review).runs[0].id;
  const child = f.bench.dispatchReview(review, reviewRun);
  await until(() => f.calls.length === 2);
  f.calls[1].finish({ nativeId: randomUUID(), summary: 'Read-only findings', edits: [] });
  await until(() => f.bench.detail(child.id).task.state === 'review_required');
  const approval = f.bench.create({ ...f.input, requireApproval: true }, 'decision-approval').id;
  await until(() => f.calls.length === 3);
  f.calls[2].finish({ nativeId: randomUUID(), summary: 'Private change', edits: [{ path: 'note.txt', content: 'Private proposed text' }] });
  await until(() => f.bench.detail(approval).task.state === 'waiting_approval');
  const read = async (query = '') => (await f.api('/decisions' + query)).json();
  const all = await read();
  assert.equal(all.items.length, 4);
  assert.equal(all.items[0].task_id, approval);
  assert.doesNotMatch(JSON.stringify(all), /Private planning details|Private proposed text|digest/);
  const filter = '?project=' + f.project.id + '&kind=plan';
  assert.deepEqual((await read(filter)).items.map((item: { task_id: string; revision: number }) => [item.task_id, item.revision]), [[planned, 2]]);
  assert.deepEqual((await read('?kind=review')).items.map((item: { task_id: string; run_id: string }) => [item.task_id, item.run_id]), [[review, reviewRun]]);
  f.advance(16 * 60_000);
  f.bench.tick();
  assert.deepEqual((await read('?kind=approval')).items, []);
  f.bench.action(review, 'accept', f.bench.detail(review).task.version);
  assert.deepEqual((await read('?kind=review')).items, []);
  for (let index = 0; index < 41; index++) f.bench.savePlan(createDraft('paged-plan-' + index), 1, plan);
  const page = await read(filter);
  const next = await read(filter + '&offset=' + page.nextOffset);
  assert.equal(page.items.length, 40);
  assert.equal(next.items.length, 2);
  assert.equal(next.nextOffset, null);
  assert.equal(new Set([...page.items, ...next.items].map((item) => item.task_id)).size, 42);
});

test('新任务文件选择按项目授权列出已提交路径，支持目录分页', async (t) => {
  const f = await setup(t);
  const folder = join(f.repo, 'docs');
  mkdirSync(folder);
  for (let index = 0; index < 101; index++) {
    writeFileSync(join(folder, 'note-' + String(index).padStart(3, '0') + '.md'), 'Fixture text');
  }
  writeFileSync(join(f.repo, '.env'), 'fixture-only');
  writeFileSync(join(f.repo, 'large.txt'), 'X'.repeat(48 * 1024 + 1));
  const linked = linkOrSkip('note.txt', join(f.repo, 'linked.txt'));
  execFileSync('git', ['add', '--', 'docs', '.env', 'large.txt', ...(linked ? ['linked.txt'] : [])], { cwd: f.repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'File picker fixture'], { cwd: f.repo });
  writeFileSync(join(f.repo, 'uncommitted.txt'), 'Working copy only');
  const route = '/projects/' + f.project.id + '/files';
  assert.equal((await f.request('/api/v1' + route)).status, 401);
  const root = await (await f.api(route)).json();
  assert.deepEqual(root.entries, [
    { name: 'docs', path: 'docs', directory: true }, { name: 'note.txt', path: 'note.txt', directory: false },
  ]);
  assert.equal(root.nextOffset, null);
  const first = await (await f.api(route + '?directory=docs')).json();
  assert.equal(first.total, 101);
  assert.equal(first.entries.length, 100);
  assert.equal(first.nextOffset, 100);
  const second = await (await f.api(route + '?directory=docs&offset=100')).json();
  assert.deepEqual(second.entries, [{ name: 'note-100.md', path: 'docs/note-100.md', directory: false }]);
  assert.equal(second.nextOffset, null);
  for (const search of ['?directory=../', '?directory=note.txt', '?offset=-1', '?offset=1']) {
    assert.equal((await f.api(route + search)).status, 422);
  }
  f.bench.roots.length = 0;
  assert.equal((await f.api(route)).status, 422);
});

test('M5 项目 Agent 固定会话和返工版本，停用拦截新任务并暂停排队', async (t) => {
  const f = await setup(t, 1);
  const original = { name: 'Pinned developer', runtimeId: 'codex', instructions: 'First pinned profile',
    requireApproval: true, enabled: true };
  const reply = await f.api('/agents', 'POST', { ...original, projectId: f.project.id });
  assert.equal(reply.status, 201);
  const { id } = await reply.json();
  const selected = { id, version: 1 };
  const otherProject = randomUUID();
  f.storage.db.prepare("INSERT INTO projects VALUES (?, ?, 'Other fixture', ?, 'active', 1, 1, 1)")
    .run(otherProject, '/isolated-other-fixture', '/isolated-other-fixture');
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, projectId: otherProject, agent: selected })).status, 422);
  assert.deepEqual(await (await f.api('/agents?project=' + otherProject)).json(), { agents: [] });
  assert.equal((await f.request('/api/v1/agents')).status, 401);
  assert.equal(JSON.stringify(f.bench.overview()).includes(original.instructions), false);

  const blocker = (await (await f.api('/tasks', 'POST', f.input)).json()).id;
  await until(() => f.calls.length === 1);
  const task = await f.api('/tasks', 'POST', { ...f.input, agent: selected, requireApproval: false });
  assert.equal(task.status, 202);
  const taskId = (await task.json()).id;
  const initial = f.bench.detail(taskId);
  const sessionId = initial.task.session_id!;
  assert.equal(initial.session?.runtime_id, 'codex');
  assert.deepEqual(initial.runs[0].runtime.agent, { id, version: 1, name: original.name, role: 'developer' });
  const scope = { channel: 'dev-agent', chatId: 'fixture-chat', threadId: 'fixture-topic', actorId: 'fixture-actor' };
  f.topics.bind({ ...scope, taskId });
  const receive = (messageId: string, text: string) => f.topics.receive({ ...scope, messageId, text })!;

  const changed = { ...original, name: 'Current developer', instructions: 'Updated current profile',
    runtimeId: 'claude', requireApproval: false, enabled: false };
  assert.equal((await f.api('/agents/' + id, 'POST', { ...changed, version: 1 })).status, 200);
  assert.equal((await f.api('/agents/' + id, 'POST', { ...changed, version: 1 })).status, 409);
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, agent: { id, version: 2 } })).status, 409);
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, sessionId })).status, 409);
  assert.match(receive('pause-status', '/status').text, /重新启用 Agent/);
  assert.match(receive('pause-follow-up', 'Continue').text, /Agent 已停用/);
  assert.equal(f.bench.overview().sessions.find((session) => session.id === sessionId)?.agent?.enabled, false);
  assert.equal(f.bench.overview().tasks.find((task) => task.id === taskId)?.agent_paused, 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Finished independently', edits: [] });
  await until(() => f.bench.detail(blocker).task.state === 'review_required');
  f.bench.tick();
  assert.equal(f.bench.detail(taskId).task.state, 'queued');
  assert.equal(f.calls.length, 1);

  assert.equal((await f.api('/agents/' + id, 'POST', { ...changed, version: 2, enabled: true })).status, 200);
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, agent: selected })).status, 409);
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, sessionId, agent: { id, version: 3 } })).status, 422);
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].runtime, 'codex');
  assert.match(f.calls[1].input.prompt, /First pinned profile/);
  assert.doesNotMatch(f.calls[1].input.prompt, /Updated current profile/);
  const nativeId = randomUUID();
  f.calls[1].finish({ nativeId, summary: 'Pinned result', edits: [{ path: 'note.txt', content: 'owner approved\n' }] });
  await until(() => f.bench.detail(taskId).task.state === 'waiting_approval');
  const pending = f.bench.detail(taskId);
  assert.equal(readFileSync(join(pending.session!.workspace, 'note.txt'), 'utf8'), 'original\n');
  assert.equal((await f.api('/approvals/' + pending.approval!.id, 'POST',
    { digest: pending.approval!.digest, decision: 'approve' })).status, 200);
  await until(() => f.bench.detail(taskId).task.state === 'review_required');

  assert.equal((await f.api('/tasks/' + taskId, 'POST', { command: 'rework',
    version: f.bench.detail(taskId).task.version, feedback: 'One more check' })).status, 200);
  await until(() => f.calls.length === 3);
  assert.equal(f.calls[2].input.nativeId, nativeId);
  assert.match(f.calls[2].input.prompt, /First pinned profile/);
  f.calls[2].finish({ nativeId, summary: 'Reworked', edits: [] });
  await until(() => f.bench.detail(taskId).task.state === 'review_required');

  const continued = (await (await f.api('/tasks', 'POST', { ...f.input, sessionId })).json()).id;
  await until(() => f.calls.length === 4);
  assert.deepEqual(f.bench.detail(continued).runs[0].runtime.agent, initial.runs[0].runtime.agent);
  assert.equal(f.calls[3].input.nativeId, nativeId);
  f.calls[3].finish({ nativeId, summary: 'Continued', edits: [] });
  await until(() => f.bench.detail(continued).task.state === 'review_required');

  const latest = (await (await f.api('/tasks', 'POST', { ...f.input, agent: { id, version: 3 } })).json()).id;
  await until(() => f.calls.length === 5);
  assert.equal(f.calls[4].runtime, 'claude');
  assert.match(f.calls[4].input.prompt, /Updated current profile/);
  assert.notEqual(f.bench.detail(latest).task.session_id, sessionId);
  f.calls[4].finish({ nativeId: randomUUID(), summary: 'Latest revision', edits: [{ path: 'note.txt', content: 'latest\n' }] });
  await until(() => f.bench.detail(latest).task.state === 'review_required');
  assert.match(receive('different-runtime', '/claude Continue').text, /Runtime 与 Agent 绑定不一致/);
  assert.equal(f.topics.list()[0].task_id, taskId);
  assert.match(receive('fresh-session', '/new Continue').text, /已排队/);
  const fresh = String(f.topics.list()[0].task_id);
  assert.notEqual(f.bench.detail(fresh).task.session_id, sessionId);
  assert.deepEqual(f.bench.detail(fresh).runs[0].runtime.agent, initial.runs[0].runtime.agent);
  await until(() => f.calls.length === 6);
  assert.equal(f.calls[5].runtime, 'codex');
  assert.equal(f.calls[5].input.resume, false);
  f.calls[5].finish({ nativeId: randomUUID(), summary: 'Fresh session', edits: [{ path: 'note.txt', content: 'fresh\n' }] });
  await until(() => f.bench.detail(fresh).task.state === 'waiting_approval');
  const { entries } = await (await f.api('/audit')).json();
  assert.ok(entries.some((entry: { reason: string; operation: string }) =>
    entry.reason === 'agent_scope' && entry.operation === 'tasks'));
  assert.equal(entries.filter((entry: { reason: string; operation: string }) =>
    entry.reason === 'agent_scope' && entry.operation === 'topic_message').length, 2);
});

test('M5 产品和审查 Agent 在独立只读子任务固定配置、拒绝跨角色和写入', async (t) => {
  const f = await setup(t, 1);
  const settings = { runtimeId: 'codex', requireApproval: false, enabled: true, instructions: 'Product guidance v1' };
  const createAgent = (fields: object) => f.api('/agents', 'POST', { ...settings, projectId: f.project.id, ...fields });
  const product = { ...settings, name: 'Configured product', role: 'product' };
  const reviewer = { ...settings, name: 'Configured reviewer', role: 'reviewer', instructions: 'Reviewer guidance v1' };
  assert.equal((await createAgent({ ...product, requireApproval: true })).status, 422);
  const productRef = { id: (await (await createAgent(product)).json()).id, version: 1 };
  const reviewRef = { id: (await (await createAgent(reviewer)).json()).id, version: 1 };
  const agentList = (await (await f.api('/agents?project=' + f.project.id)).json()).agents;
  assert.deepEqual(agentList.map(({ role }: { role: string }) => role).sort(), ['product', 'reviewer']);
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, agent: reviewRef })).status, 422);
  assert.equal((await f.api('/schedules', 'POST', { task: { ...f.input, agent: productRef },
    rule: { kind: 'interval', everyMs: 60_000 } })).status, 422);

  const blocker = f.bench.create(f.input, 'role-blocker').id;
  await until(() => f.calls.length === 1);
  const draft = f.bench.create({ ...f.input, requirePlan: true }, 'role-draft').id;
  const generate = (agent: typeof productRef) => f.api('/tasks/' + draft + '/plan', 'POST',
    { command: 'generate', version: 1, agent });
  assert.equal((await generate(reviewRef)).status, 422);
  const otherProject = randomUUID();
  f.storage.db.prepare("INSERT INTO projects VALUES (?, ?, 'Other fixture', ?, 'active', 1, 1, 1)")
    .run(otherProject, '/other-role-agent', '/other-role-agent');
  const unrelated = (await (await createAgent({ ...product, projectId: otherProject })).json()).id;
  assert.equal((await generate({ id: unrelated, version: 1 })).status, 422);
  const queued = await generate(productRef);
  assert.equal(queued.status, 202);
  const child = (await queued.json()).id;
  const { role: _productRole, ...productSettings } = product;
  assert.equal((await f.api('/agents/' + productRef.id, 'POST', {
    ...productSettings, version: 1, runtimeId: 'claude', instructions: 'Product guidance v2',
  })).status, 200);
  assert.deepEqual(await (await generate(productRef)).json(), { id: child, duplicate: true });
  assert.equal((await generate({ ...productRef, version: 2 })).status, 409);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Clear the execution slot', edits: [] });
  await until(() => f.bench.detail(blocker).task.state === 'review_required' && f.calls.length === 2);
  const planning = f.bench.detail(child);
  assert.equal(f.calls[1].runtime, 'codex');
  assert.equal(f.calls[1].input.planDraft, true);
  assert.match(f.calls[1].input.prompt, /Product guidance v1/);
  assert.doesNotMatch(f.calls[1].input.prompt, /Product guidance v2/);
  assert.equal(existsSync(planning.session!.workspace), false);
  assert.deepEqual(planning.runs[0].runtime.agent, { ...productRef, name: product.name, role: 'product' });
  assert.equal((await f.api('/tasks', 'POST', { ...f.input, sessionId: planning.task.session_id })).status, 422);
  f.calls[1].finish({ nativeId: randomUUID(), summary: 'Product draft', edits: [],
    plan: { questions: '', spec: 'A product plan', tickets: 'One scoped ticket' } });
  await until(() => f.bench.detail(draft).plans.length === 1);
  const parent = f.bench.detail(draft);
  assert.equal(parent.task.state, 'draft');
  assert.equal(parent.runs.length, 0);
  assert.equal(parent.plans[0].confirmed_at, null);
  assert.equal((await f.api('/tasks/' + draft + '/plan', 'POST',
    { command: 'confirm', version: parent.task.version, revision: 1 })).status, 200);
  await until(() => f.calls.length === 3);
  assert.equal(f.calls[2].runtime, 'claude');
  f.calls[2].finish({ nativeId: randomUUID(), summary: 'Implemented', edits: [{ path: 'note.txt', content: 'development result\n' }] });
  await until(() => f.bench.detail(draft).task.state === 'review_required');
  const finished = f.bench.detail(draft);
  const review = (agent: typeof reviewRef) => f.api('/tasks/' + draft + '/review', 'POST', { runId: finished.runs[0].id, agent });
  assert.equal((await review(productRef)).status, 422);
  const submitted = await review(reviewRef);
  assert.equal(submitted.status, 202);
  const reviewId = (await submitted.json()).id;
  assert.deepEqual(await (await review(reviewRef)).json(), { id: reviewId, duplicate: true });
  await until(() => f.calls.length === 4);
  assert.equal(f.calls[3].runtime, 'codex');
  assert.equal(f.calls[3].input.readOnlyReview, true);
  assert.match(f.calls[3].input.prompt, /Reviewer guidance v1/);
  assert.match(f.calls[3].input.prompt, /\+development result/);
  const reviewing = f.bench.detail(reviewId);
  assert.equal(existsSync(reviewing.session!.workspace), false);
  assert.equal(reviewing.parent?.parent_run_id, finished.runs[0].id);
  f.calls[3].finish({ nativeId: randomUUID(), summary: 'Invalid review', edits: [{ path: 'note.txt', content: 'unexpected\n' }] });
  await until(() => f.bench.detail(reviewId).task.state === 'failed');
  assert.match(f.bench.detail(reviewId).runs[0].error!, /审查角色只能返回意见/);
  assert.equal(readFileSync(join(finished.session!.workspace, 'note.txt'), 'utf8'), 'development result\n');

  const { role: _reviewerRole, ...reviewerSettings } = reviewer;
  await f.bench.updateAgent(reviewRef.id, 1, { ...reviewerSettings, runtimeId: 'claude', instructions: 'Reviewer guidance v2' });
  assert.equal((await f.api('/tasks/' + reviewId, 'POST', { command: 'rework',
    version: f.bench.detail(reviewId).task.version, feedback: 'Return observations' })).status, 200);
  await until(() => f.calls.length === 5);
  assert.equal(f.calls[4].runtime, 'codex');
  assert.match(f.calls[4].input.prompt, /Reviewer guidance v1/);
  assert.doesNotMatch(f.calls[4].input.prompt, /Reviewer guidance v2/);
  f.calls[4].finish({ nativeId: randomUUID(), summary: 'Review findings', edits: [] });
  await until(() => f.bench.detail(draft).reviews[0]?.summary === 'Review findings');
  assert.equal(f.bench.detail(reviewId).runs[0].runtime.agent.version, 1);
  assert.equal(readFileSync(join(f.repo, 'note.txt'), 'utf8'), 'original\n');
});

test('M5 Agent Skills 从已提交的项目 Markdown 预览并按顺序固定版本', async (t) => {
  const f = await setup(t, 1);
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(f.repo, path, '..'), { recursive: true });
    writeFileSync(join(f.repo, path), content);
  };
  const commit = () => {
    execFileSync('git', ['add', '--', '.agents/skills', '.claude/skills'], { cwd: f.repo });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Skill fixture'], { cwd: f.repo });
  };
  const guidePath = '.agents/skills/guidance/SKILL.md';
  const original = '# Development guidance, revision one\n';
  write(guidePath, original);
  write('.claude/skills/guidance/SKILL.md', 'Lower priority duplicate');
  write('.claude/skills/checks/SKILL.md', '# Evidence checklist');
  write('.agents/skills/too-large/SKILL.md', 'x'.repeat(12 * 1024 + 1));
  write('.agents/skills/binary/SKILL.md', Buffer.from([0xc0, 0x00]));
  mkdirSync(join(f.repo, '.agents/skills/linked'), { recursive: true });
  linkOrSkip(join(f.repo, 'note.txt'), join(f.repo, '.agents/skills/linked/SKILL.md'));
  commit();
  write(guidePath, '# Uncommitted working copy');

  const route = '/projects/' + f.project.id + '/skills';
  assert.equal((await f.request('/api/v1' + route)).status, 401);
  const catalog = async () => (await (await f.api(route)).json()).skills as { name: string; source: string; blob: string }[];
  const listed = await catalog();
  const find = (name: string) => listed.find((skill) => skill.name === name)!;
  const before = find('guidance');
  const check = find('checks');
  const preview = (ref: typeof before) => f.api(route + '?' + new URLSearchParams(ref));
  assert.equal(before.source, 'agents');
  assert.equal(check.source, 'claude');
  assert.equal(listed.some((skill) => skill.name === 'linked'), false);
  assert.deepEqual(await (await preview(before)).json(), { skill: { ...before, content: original } });
  assert.equal((await preview(find('too-large'))).status, 422);
  assert.equal((await preview(find('binary'))).status, 422);
  assert.equal((await preview({ ...before, name: '../guidance' })).status, 422);

  const settings = { name: 'Guided developer', instructions: '', runtimeId: 'codex', requireApproval: false, enabled: true };
  const create = (skills: typeof listed) => f.api('/agents', 'POST', { ...settings, projectId: f.project.id, skills });
  assert.equal((await create([before, before])).status, 422);
  const { id, skills } = await (await create([check, before])).json();
  assert.deepEqual(skills, [check, before]);
  const blocker = f.bench.create(f.input, 'skill-blocker').id;
  await until(() => f.calls.length === 1);
  const first = (await (await f.api('/tasks', 'POST', { ...f.input, agent: { id, version: 1 } })).json()).id;
  assert.deepEqual(f.bench.detail(first).runs[0].runtime.skills, [check, before]);
  assert.doesNotMatch(JSON.stringify(f.bench.detail(first)), /Evidence checklist/);

  write(guidePath, '# Development guidance, revision two\n');
  commit();
  const after = (await catalog()).find((skill) => skill.name === before.name)!;
  assert.notEqual(after.blob, before.blob);
  assert.equal((await preview(before)).status, 409);
  assert.equal((await create([before])).status, 409);
  const change = (version: number, skills?: typeof listed) => f.api('/agents/' + id, 'POST', { ...settings, version, skills });
  assert.deepEqual((await (await change(1)).json()).skills, [check, before]);
  assert.deepEqual((await (await change(2, [after])).json()).skills, [after]);
  const second = (await (await f.api('/tasks', 'POST', { ...f.input, agent: { id, version: 3 } })).json()).id;
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Release slot', edits: [] });
  await until(() => f.bench.detail(blocker).task.state === 'review_required' && f.calls.length === 2);
  const firstPrompt = JSON.parse(f.calls[1].input.prompt.split('\n').at(-1)!);
  assert.deepEqual(firstPrompt.skills, [{ name: 'checks', content: '# Evidence checklist' }, { name: 'guidance', content: original }]);
  f.calls[1].finish({ nativeId: randomUUID(), summary: 'Revision one', edits: [] });
  await until(() => f.bench.detail(first).task.state === 'review_required' && f.calls.length === 3);
  assert.match(f.calls[2].input.prompt, /Development guidance, revision two/);
  assert.doesNotMatch(f.calls[2].input.prompt, /revision one|Evidence checklist/);
  f.calls[2].finish({ nativeId: randomUUID(), summary: 'Revision two', edits: [] });
  await until(() => f.bench.detail(second).task.state === 'review_required');
  assert.deepEqual((await (await change(3, [])).json()).skills, []);

  const created = await (await f.api('/backups', 'POST', {})).json();
  const restored = await (await f.api('/backups/restore', 'POST', { id: created.id })).json();
  const copy = openStorage(restored.path);
  try {
    assert.equal(copy.db.prepare('SELECT content FROM m5_agent_skills WHERE agent_id=? AND version=1 AND ordinal=1').get(id)?.content, original);
    const inspection = new Workbench(copy, f.runtimes, []);
    assert.deepEqual(inspection.detail(first).runs[0].runtime.skills, [check, before]);
  } finally { copy.close(); }
});

test('M5 旧 Bot 显式映射到项目 Agent，重复提交同一映射并保留来源', async (t) => {
  const f = await setup(t);
  const old = join(f.dir, 'legacy-bot-source');
  mkdirSync(join(old, 'config'), { recursive: true });
  const profile = { id: 'old-dev', role: '旧开发角色', defaultCli: 'codex', workspace: '/unregistered/old/repo',
    enabled: true, appIdEnv: 'CONFIDENTIAL_LEGACY_ID', appSecretEnv: 'CONFIDENTIAL_LEGACY_SECRET',
    skills: ['fixture-skill', 'missing-skill'], systemPrompt: 'Check the project-specific acceptance criteria.',
    reviewBy: 'long-prompt', collaborationMaxRounds: 4 };
  const config = JSON.stringify({ teamLeader: profile.id, bots: [
    profile, { ...profile, id: 'long-prompt', systemPrompt: 'x'.repeat(3001), enabled: false },
  ] });
  const configPath = join(old, 'config', 'bots.json');
  writeFileSync(configPath, config);
  applyLegacyImport(f.storage, planLegacyImport(old, 'staged-bots'));
  const skillDir = join(f.repo, '.agents', 'skills', 'fixture-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '# Confirmed project Skill\n');
  execFileSync('git', ['add', '--', '.agents'], { cwd: f.repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Add fixture Skill'], { cwd: f.repo });
  const [skill] = (await (await f.api('/projects/' + f.project.id + '/skills')).json()).skills;

  const route = '/agents/legacy-bots';
  assert.equal((await f.request('/api/v1' + route)).status, 401);
  const { bots } = await (await f.api(route)).json();
  assert.equal(bots.length, 2);
  const legacyRecordId = bots.find((record: { botId: string }) => record.botId === profile.id).recordId;
  const preview = (id = legacyRecordId) => f.api(route + '?id=' + id);
  const botInfo = (await (await preview()).json()).bot;
  assert.equal(botInfo.sourceId, 'staged-bots');
  assert.equal(botInfo.runtimeId, 'codex');
  assert.equal(botInfo.instructions, profile.systemPrompt);
  assert.deepEqual(botInfo.collaboration, { teamLeader: profile.id, reviewBy: 'long-prompt', maxRounds: 4 });
  assert.deepEqual(botInfo.skillNames, profile.skills);
  assert.deepEqual(botInfo.mappings, []);
  assert.doesNotMatch(JSON.stringify({ bots, botInfo }), /CONFIDENTIAL_LEGACY|unregistered/);
  const excess = (await (await preview(bots.find((record: { botId: string }) => record.botId === 'long-prompt').recordId)).json()).bot;
  assert.equal(excess.instructions, '');
  assert.equal(excess.instructionsTooLong, true);
  assert.equal(excess.wasEnabled, false);

  const input = { legacyRecordId, projectId: f.project.id, role: 'developer', name: 'Mapped developer',
    runtimeId: botInfo.runtimeId, instructions: botInfo.instructions, requireApproval: true, enabled: false, skills: [skill] };
  const submit = (fields: object) => f.api(route, 'POST', fields);
  assert.equal((await submit({ ...input, role: undefined })).status, 422);
  assert.equal((await submit({ ...input, projectId: randomUUID() })).status, 404);
  assert.equal((await submit({ ...input, legacyRecordId: 'legacy_' + '0'.repeat(64) })).status, 404);
  assert.equal((await submit({ ...input, workspace: profile.workspace })).status, 422);
  const [first, second] = await Promise.all([submit(input), submit(input)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 201]);
  const [a, b] = await Promise.all([first.json(), second.json()]);
  assert.equal(a.id, b.id);
  assert.equal(a.enabled, false);
  assert.deepEqual(a.skills, [skill]);
  assert.deepEqual(a.legacyBot, { recordId: legacyRecordId, sourceId: 'staged-bots', botId: profile.id });
  assert.equal((await submit({ ...input, name: 'Conflicting name' })).status, 409);
  const changed = { name: 'Owner changed name', instructions: 'Edited after mapping', runtimeId: 'codex', requireApproval: true, enabled: true };
  assert.equal((await f.api('/agents/' + a.id, 'POST', { ...changed, version: 1 })).status, 200);
  const replay = (await (await submit(input)).json());
  assert.equal(replay.id, a.id);
  assert.equal(replay.version, 2);
  assert.equal(replay.name, changed.name);
  assert.equal(replay.duplicate, true);
  assert.deepEqual((await (await preview()).json()).bot.mappings, [{ projectId: f.project.id, agentId: a.id }]);
  assert.equal(f.bench.overview().agents.length, 1);
  assert.equal(f.bench.overview().tasks.length, 0);
  assert.equal(f.storage.db.prepare('SELECT COUNT(*) AS total FROM m5_feishu_channels').get()?.total, 0);
  assert.equal(readFileSync(configPath, 'utf8'), config);

  const backup = await (await f.api('/backups', 'POST', {})).json();
  const restored = await (await f.api('/backups/restore', 'POST', { id: backup.id })).json();
  const copy = openStorage(restored.path);
  try {
    const inspection = new Workbench(copy, f.runtimes, []);
    assert.deepEqual(inspection.listAgents(f.project.id)[0].legacyBot, a.legacyBot);
  } finally { copy.close(); }

  const task = f.bench.create({ ...f.input, agent: { id: a.id, version: 2 } }, 'legacy-review-parent').id;
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Development evidence', edits: [] });
  await until(() => f.bench.detail(task).task.state === 'review_required');
  const detail = () => f.bench.detail(task);
  assert.equal(detail().legacyReviewer?.botId, 'long-prompt');
  assert.equal(detail().legacyReviewer?.agentId, undefined);
  assert.deepEqual(detail().reviews, []);
  const reviewerInput = { legacyRecordId: excess.recordId, role: 'reviewer',
    name: 'Mapped reviewer', runtimeId: 'claude', instructions: 'Review the original Run', enabled: true, requireApproval: false };
  const otherProject = randomUUID();
  f.storage.db.prepare("INSERT INTO projects VALUES (?, ?, 'Other fixture', ?, 'active', 1, 1, 1)")
    .run(otherProject, '/other-legacy-review-project', '/other-legacy-review-project');
  assert.equal((await submit({ ...reviewerInput, projectId: otherProject })).status, 201);
  assert.equal(detail().legacyReviewer?.agentId, undefined);
  const mappedReviewer = await submit({ ...reviewerInput, projectId: f.project.id });
  assert.equal(mappedReviewer.status, 201);
  const reviewer = await mappedReviewer.json();
  assert.deepEqual(detail().legacyReviewer, { botId: 'long-prompt', agentId: reviewer.id });
  assert.deepEqual(detail().reviews, []);
  const dispatch = await f.api('/tasks/' + task + '/review', 'POST', {
    runId: detail().runs[0].id, agent: { id: reviewer.id, version: reviewer.version },
  });
  assert.equal(dispatch.status, 202);
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].runtime, 'claude');
  assert.equal(f.calls[1].input.readOnlyReview, true);
  f.calls[1].finish({ nativeId: randomUUID(), summary: 'Mapped reviewer feedback', edits: [] });
  await until(() => detail().reviews[0]?.summary === 'Mapped reviewer feedback');
});

test('M5 飞书实例热更新、应用身份固定和旧配置导入', async (t) => {
  const env: NodeJS.ProcessEnv = { FIXTURE_APP_ID: 'cli_0000000000000001',
    OTHER_APP_ID: 'cli_0000000000000002', OTHER_APP_SECRET: 'SyntheticSecondSecret' };
  const appSecret = 'SyntheticFirstSecret';
  const connections: { id: string; signal: AbortSignal; closed: boolean; dispatcher: ReturnType<typeof feishuEvents> }[] = [];
  const attempts: string[] = [];
  const replies: string[] = [];
  const connect: FeishuConnector = (entry, topics, signal) => {
    const dispatcher = feishuEvents(entry.id, entry.botOpenId, topics, async (id) => { replies.push(id); }, () => signal.aborted);
    const current = { id: entry.id, signal, closed: false, dispatcher };
    connections.push(current);
    return { state: () => 'connected', close: () => { current.closed = true; }, transport: {
      async send(_anchor, _text, key) {
        attempts.push(key);
        if (attempts.length === 1) {
          await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
      },
    } };
  };
  const f = await setup(t, undefined, { env, connect });
  const root = '/channels/feishu', channel = 'test-bot', route = root + '/' + channel;
  const config = { appIdEnv: 'FIXTURE_APP_ID', appSecretEnv: 'FIXTURE_APP_SECRET', botOpenId: 'fixture-bot' };
  assert.equal((await f.request('/api/v1/channels')).status, 401);
  assert.equal((await f.request('/api/v1' + root, 'POST', { id: channel, ...config }, { Origin: f.service.origin })).status, 401);
  assert.equal((await f.api(root, 'POST', { id: channel, ...config, appSecret })).status, 422);
  const created = await f.api(root, 'POST', { id: channel, ...config });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { id: channel, ...config, version: 1, enabled: false, state: 'disabled' });
  const save = (version: number, enabled: boolean, fields = config) => f.api(route, 'POST', { ...fields, version, enabled });
  assert.equal((await (await save(1, true)).json()).state, 'missing_credentials');
  assert.equal(connections.length, 0);
  env.FIXTURE_APP_SECRET = appSecret;
  assert.equal((await (await save(2, true)).json()).state, 'connected');
  assert.equal((await save(2, false)).status, 409);
  const other = { appIdEnv: 'OTHER_APP_ID', appSecretEnv: 'OTHER_APP_SECRET', botOpenId: 'different-bot' };
  assert.equal((await save(3, true, other)).status, 409);
  assert.equal((await f.api(root, 'POST', { id: 'duplicate', ...config, enabled: true })).status, 409);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].signal.aborted, false);

  const task = f.bench.create(f.input, 'feishu-dynamic-fixture').id;
  const scope = { channel, chatId: 'fixture-chat', threadId: 'fixture-thread', actorId: 'fixture-owner' };
  f.topics.bind({ ...scope, taskId: task, notify: true, anchorMessageId: 'fixture-anchor' });
  const invoke = (index: number, messageId: string) => connections[index].dispatcher.invoke({
    schema: '2.0', header: { event_type: 'im.message.receive_v1' }, event: {
      sender: { sender_type: 'user', sender_id: { open_id: scope.actorId } },
      message: { message_type: 'text', content: JSON.stringify({ text: '/status' }),
        message_id: messageId, chat_id: scope.chatId, chat_type: 'group', thread_id: scope.threadId },
    },
  }, { needCheck: false });
  await invoke(0, 'active-status');
  assert.deepEqual(replies, ['active-status']);
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Fixture complete', edits: [] });
  await until(() => f.bench.detail(task).task.state === 'review_required');
  const delivering = f.topics.tick();
  await until(() => attempts.length === 1);
  assert.equal((await (await save(3, false)).json()).state, 'disabled');
  await delivering;
  assert.equal(connections[0].signal.aborted, true);
  assert.equal(connections[0].closed, true);
  await invoke(0, 'late-status');
  await f.topics.tick();
  assert.deepEqual(replies, ['active-status']);
  assert.equal(attempts.length, 1);
  const pending = f.storage.db.prepare('SELECT state, attempt FROM m4_deliveries WHERE channel=?').get(channel);
  assert.equal(pending?.state, 'pending');
  assert.equal(pending?.attempt, 0);
  assert.equal((await (await save(4, true)).json()).state, 'connected');
  await invoke(1, 'new-status');
  await f.topics.tick();
  assert.deepEqual(replies, ['active-status', 'new-status']);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(f.topics.list()[0].task_id, task);

  const secureView = JSON.stringify({
    channels: await (await f.api('/channels')).json(), audits: await (await f.api('/audit')).json(),
    saved: f.storage.db.prepare('SELECT * FROM m5_feishu_channels').all(),
  });
  for (const secret of [appSecret, env.FIXTURE_APP_ID!]) assert.ok(!secureView.includes(secret));
  assert.match(secureView, /channel_scope/);
  const backup = await (await f.api('/backups', 'POST', {})).json();
  const snapshot = await (await f.api('/backups/restore', 'POST', { id: backup.id })).json();
  const copy = openStorage(snapshot.path);
  try {
    const inspection = new Workbench(copy, f.runtimes, []);
    const paused = await startFeishu(copy, new Topics(copy, inspection), { env, connect, inspection: inspection.inspection });
    assert.equal(paused.status().instances[0].state, 'inspection');
    assert.throws(() => paused.update(channel, 5, { ...config, enabled: true }), /不允许修改/);
    assert.equal(connections.length, 2);
    paused.close();
  } finally { copy.close(); }

  f.feishu!.close();
  const file = join(f.dir, 'legacy-feishu.json');
  writeFileSync(file, JSON.stringify([{ id: channel, ...other }, { id: 'legacy-seed', ...other }]));
  env.FIXTURE_APP_ID = 'cli_0000000000000003';
  const resumed = await startFeishu(f.storage, f.topics, { env, connect, file });
  try {
    const instances = resumed.status().instances;
    assert.equal(instances.find(({ id }) => id === 'legacy-seed')?.state, 'connected');
    const original = instances.find(({ id }) => id === channel)!;
    assert.equal(original.version, 5);
    assert.equal(original.appIdEnv, config.appIdEnv);
    assert.equal(original.state, 'identity_mismatch');
    assert.equal(connections.length, 3);
    assert.equal(resumed.update(channel, 5, { ...config, enabled: false }).state, 'disabled');
  } finally { resumed.close(); }
});

test('M5 飞书话题创建、修改及解绑拒绝覆盖已变化的绑定', async (t) => {
  const f = await setup(t);
  const { id: taskId } = f.bench.create({ ...f.input, requirePlan: true }, 'topic-edit-task');
  const scope = { channel: 'demo-dev', chatId: 'chat', threadId: 'thread' };
  const initial = { ...scope, taskId, actorId: 'first-owner', expectedRevision: null };
  assert.equal((await f.request('/api/v1/topics', 'POST', initial, { Origin: f.service.origin })).status, 401);
  assert.equal((await f.api('/topics', 'POST', initial)).status, 200);
  assert.equal((await f.api('/topics', 'POST', { ...initial, actorId: 'second-owner' })).status, 409);
  const [{ revision, task_title }] = (await (await f.api('/topics')).json()).topics;
  assert.equal(task_title, f.input.title);
  assert.equal((await f.api('/topics', 'POST', { ...initial, actorId: 'new-owner', expectedRevision: revision })).status, 200);
  assert.equal((await f.api('/topics/unbind', 'POST', { ...scope, expectedRevision: revision })).status, 409);
  assert.equal(f.topics.status({ ...scope, actorId: 'first-owner' }), undefined);
  assert.match(f.topics.status({ ...scope, actorId: 'new-owner' })!, /等待确认/);
  const [{ revision: updated }] = (await (await f.api('/topics')).json()).topics;
  assert.deepEqual(await (await f.api('/topics/unbind', 'POST', { ...scope, expectedRevision: updated })).json(), { removed: true });
  assert.deepEqual(f.topics.list(), []);
});

test('M5 Workbench 快照验证和隔离恢复保留历史，拒绝旧实例的工作副本与损坏备份', async (t) => {
  const f = await setup(t);
  const task = f.bench.create(f.input, 'backup-test-task');
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: f.calls[0].input.nativeId, summary: 'produced',
    edits: [{ path: 'note.txt', content: 'evidence saved\n' }] });
  await until(() => f.bench.detail(task.id).task.state === 'review_required');
  const before = f.bench.detail(task.id);
  const clone = join(before.runs[0].evidence!.workspace, 'note.txt');
  const { id: planId } = f.bench.createSchedule(f.input, { kind: 'interval', everyMs: 60_000 }, 'restore-recurring-fixture');
  const cursor = f.bench.eventCursor();
  assert.equal((await f.request('/api/v1/backups')).status, 401);

  const response = await f.api('/backups', 'POST', {});
  assert.equal(response.status, 201);
  const snapshot = await response.json();
  const list = await (await f.api('/backups')).json();
  assert.deepEqual(list.snapshots, [snapshot]);
  f.bench.action(task.id, 'accept', before.task.version);
  assert.equal(f.bench.detail(task.id).task.state, 'completed');
  assert.equal((await f.api('/backups/restore', 'POST', { id: '../unregistered-directory' })).status, 422);
  const restoration = await f.api('/backups/restore', 'POST', { id: snapshot.id });
  assert.equal(restoration.status, 201);
  const recovered = await restoration.json();
  assert.equal(recovered.schemaVersion, snapshot.schemaVersion);
  const restored = openStorage(recovered.path);
  const runtime: Runtime = { id: 'claude', label: 'fixture', version: '1', available: true, async run() { throw new Error('unexpected run'); } };
  const separate = new Workbench(restored, runtime, [await realpath(f.repo)], f.now);
  const live = await listen(separate, 0);
  try {
    assert.equal(restored.restored, true);
    assert.equal(separate.overview().inspection, true);
    f.advance(60_000);
    separate.tick();
    assert.deepEqual(separate.schedules().find(({ id }) => id === planId)?.history, []);
    assert.equal(restored.db.prepare('SELECT COUNT(*) AS count FROM tasks').get()?.count, 1);
    const write = await fetch(live.origin + '/api/v1/tasks', { method: 'POST', headers: {
      Authorization: 'Bearer ' + live.token, 'Content-Type': 'application/json', 'Idempotency-Key': 'inspection-rejects',
    }, body: JSON.stringify(f.input) });
    assert.equal(write.status, 409);
    f.bench.tick();
    await until(() => f.calls.length === 2);
    assert.equal(f.bench.schedules().find(({ id }) => id === planId)?.history.length, 1);
    assert.equal(separate.detail(task.id).task.state, 'review_required');
    assert.equal(separate.eventCursor(), cursor);
    assert.equal(separate.overview().sessions.find((entry) => entry.id === before.task.session_id)?.local_workspace, false);
    assert.throws(() => separate.create({ ...f.input, sessionId: before.task.session_id! }, 'restored-cross-session'), /其他数据目录/);
    assert.throws(() => separate.action(task.id, 'rework', before.task.version, '不要修改另一实例的副本'), /其他数据目录/);
    assert.equal(separate.detail(task.id).task.state, 'review_required');
  } finally {
    live.closeRealtime();
    await new Promise<void>((done) => live.server.close(() => done()));
    await separate.shutdown();
    restored.close();
  }
  assert.equal(readFileSync(clone, 'utf8'), 'evidence saved\n');
  assert.equal(readFileSync(join(f.repo, 'note.txt'), 'utf8'), 'original\n');
  assert.equal(f.bench.detail(task.id).task.state, 'completed');

  appendFileSync(join(list.directory, snapshot.id, 'agentos.sqlite'), 'checksum mismatch');
  assert.equal((await f.api('/backups/restore', 'POST', { id: snapshot.id })).status, 422);
});

test('M4 飞书解绑回执可在同一消息重投时恢复', async (t) => {
  const f = await setup(t);
  const { id } = f.bench.create({ ...f.input, requirePlan: true }, 'close-receipt-fixture');
  f.topics.bind({ taskId: id, channel: 'test', chatId: 'oc_fixture', threadId: 'omt_fixture', actorId: 'ou_owner' });
  const keys: string[] = [];
  const dispatcher = feishuEvents('test', undefined, f.topics, async (_message, content, key) => {
    assert.match(content, /已解绑/);
    keys.push(key);
    if (keys.length === 1) throw new Error('simulated lost response');
  }, () => false);
  const emit = (actor = 'ou_owner') => dispatcher.invoke({
    schema: '2.0', header: { event_type: 'im.message.receive_v1' }, event: {
      sender: { sender_type: 'user', sender_id: { open_id: actor } },
      message: { message_type: 'text', content: JSON.stringify({ text: '/close' }),
        message_id: 'om_fixture', chat_id: 'oc_fixture', chat_type: 'group', thread_id: 'omt_fixture' },
    },
  }, { needCheck: false });
  await assert.rejects(emit(), /lost response/);
  assert.deepEqual(f.topics.list(), []);
  await emit('ou_other');
  assert.equal(keys.length, 1);
  await emit();
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(f.storage.db.prepare('SELECT COUNT(*) AS count FROM m4_inbox').get()?.count, 1);
});

test('M4 旧计划保留 Claude，新计划固定默认执行器，已完成计划改规则不会重新启用', async (t) => {
  const f = await setup(t);
  const { id: old } = f.bench.createSchedule(f.input, { kind: 'interval', everyMs: 60_000 }, 'original-plan-fixture');
  f.storage.db.prepare("UPDATE m3_schedules SET template_json=json_remove(template_json,'$.runtimeId') WHERE id=?").run(old);
  f.runtimes[0].available = false;
  const result = f.bench.scheduleAction(old, 'run', 'expected-skip');
  assert.match(result.reason!, /claude Runtime 当前不可用/);
  assert.equal(f.calls.length, 0);

  const due = new Date(f.now() + 10_000).toISOString();
  const { id: once } = f.bench.createSchedule(f.input, { kind: 'once', runAt: due }, 'new-plan-fixture');
  assert.equal(f.bench.schedules().find(({ id }) => id === once)?.runtime_id, 'codex');
  f.runtimes[0].available = true;
  f.advance(10_000);
  f.bench.tick();
  await until(() => f.calls.length === 1);
  assert.equal(f.calls[0].runtime, 'codex');
  const nextAt = new Date(f.now() + 30_000).toISOString();
  f.bench.updateSchedule(once, f.input, { kind: 'once', runAt: nextAt });
  const updated = f.bench.schedules().find(({ id }) => id === once)!;
  assert.equal(updated.state, 'completed');
  assert.equal(updated.next_at, null);
  assert.equal(updated.runtime_id, 'codex');
});

test('M5 定时计划固定 Agent 配置，记录停用跳过并按版本显式升级', async (t) => {
  const f = await setup(t);
  const original = { name: 'Scheduled developer', runtimeId: 'codex', instructions: 'Original scheduled guidance',
    requireApproval: true, enabled: true };
  const agent = await f.bench.createAgent(f.project.id, original);
  const rule = { kind: 'interval', everyMs: 60_000 };
  const task = { ...f.input, agent: { id: agent.id, version: 1 }, requireApproval: false };
  const post = (path: string, body: object, key: string) => f.request('/api/v1' + path, 'POST', body, {
    Authorization: 'Bearer ' + f.service.token, 'Idempotency-Key': key,
  });
  const other = randomUUID();
  f.storage.db.prepare("INSERT INTO projects VALUES (?, ?, 'Other fixture', ?, 'active', 1, 1, 1)")
    .run(other, '/other-scheduled-agent', '/other-scheduled-agent');
  assert.equal((await f.api('/schedules', 'POST', { rule, task: { ...task, projectId: other } })).status, 422);
  assert.equal((await f.api('/schedules', 'POST', { rule, task: { ...task, runtimeId: 'claude' } })).status, 422);
  const created = await post('/schedules', { rule, task }, 'agent-schedule-create');
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const plan = () => f.bench.schedules().find((schedule) => schedule.id === id)!;
  assert.deepEqual(plan().agent, { id: agent.id, version: 1, name: agent.name, enabled: true, requireApproval: true });
  assert.equal(plan().runtime_id, 'codex');

  const revised = { ...original, name: 'Current scheduled developer', instructions: 'Current scheduled guidance',
    runtimeId: 'claude', requireApproval: false };
  await f.bench.updateAgent(agent.id, 1, revised);
  assert.deepEqual(await (await post('/schedules', { rule, task }, 'agent-schedule-create')).json(), { id });
  assert.equal((await f.api('/schedules', 'POST', { rule, task })).status, 409);
  f.advance(60_000);
  f.bench.tick();
  await until(() => f.calls.length === 1);
  assert.equal(f.calls[0].runtime, 'codex');
  assert.match(f.calls[0].input.prompt, /Original scheduled guidance/);
  const oldTask = String(plan().history[0].task_id);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'Scheduled fixture', edits: [{ path: 'note.txt', content: 'pending\n' }] });
  await until(() => f.bench.detail(oldTask).task.state === 'waiting_approval');
  const pending = f.bench.detail(oldTask);
  assert.equal(pending.runs[0].runtime.agent.version, 1);
  assert.equal(readFileSync(join(pending.session!.workspace, 'note.txt'), 'utf8'), 'original\n');
  assert.equal((await f.api('/approvals/' + pending.approval!.id, 'POST',
    { digest: pending.approval!.digest, decision: 'reject' })).status, 200);

  await f.bench.updateAgent(agent.id, 2, { ...revised, enabled: false });
  assert.equal(plan().agent?.enabled, false);
  const disabledSelection = { ...task, agent: { id: agent.id, version: 3 } };
  assert.equal((await f.api('/schedules', 'POST', { rule, task: disabledSelection })).status, 409);
  f.advance(60_000);
  f.bench.tick();
  assert.equal(plan().history[0].task_id, null);
  assert.match(String(plan().history[0].reason), /Agent 已停用/);
  const disabledRun = await f.api('/schedules/' + id, 'POST', { command: 'run' });
  assert.equal(disabledRun.status, 200);
  assert.match((await disabledRun.json()).reason, /Agent 已停用/);
  assert.equal(f.calls.length, 1);

  await f.bench.updateAgent(agent.id, 3, revised);
  const nextAt = plan().next_at;
  const change = (expectedVersion: number, version: number) => f.api('/schedules/' + id, 'POST', {
    command: 'updateAgent', expectedVersion, version,
  });
  assert.equal((await change(2, 4)).status, 409);
  assert.equal((await change(1, 2)).status, 409);
  assert.equal((await change(1, 4)).status, 200);
  assert.equal((await change(1, 4)).status, 200);
  assert.equal(plan().agent?.version, 4);
  assert.equal(plan().runtime_id, 'claude');
  assert.equal(plan().next_at, nextAt);
  assert.equal(f.bench.detail(oldTask).runs[0].runtime.agent.version, 1);
  const run = () => post('/schedules/' + id, { command: 'run' }, 'agent-schedule-run');
  const { taskId: newTask } = await (await run()).json();
  assert.deepEqual(await (await run()).json(), { id, taskId: newTask, reason: null, duplicate: true });
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].runtime, 'claude');
  assert.match(f.calls[1].input.prompt, /Current scheduled guidance/);
  assert.notEqual(f.bench.detail(newTask).task.session_id, pending.task.session_id);
  f.calls[1].finish({ nativeId: randomUUID(), summary: 'Updated fixture', edits: [{ path: 'note.txt', content: 'current\n' }] });
  await until(() => f.bench.detail(newTask).task.state === 'review_required');
  assert.equal(f.bench.detail(newTask).runs[0].runtime.agent.version, 4);
});

test('M5 五个运行位与同一会话串行独立生效', async (t) => {
  const f = await setup(t, 5);
  assert.equal(f.bench.overview().maxConcurrentRuns, 5);
  const first = f.bench.create({ ...f.input, description: 'First in session' }, 'first-in-session').id;
  await until(() => f.calls.length === 1);
  const { session_id: sessionId } = f.bench.detail(first).task;
  const same = f.bench.create({ ...f.input, sessionId: sessionId! }, 'same-session-queued').id;
  for (let n = 0; n < 4; n++) f.bench.create(f.input, 'parallel-session-' + n);
  const sixth = f.bench.create(f.input, 'sixth-session').id;
  await until(() => f.calls.length === 5);
  assert.equal(f.bench.detail(same).task.state, 'queued');
  assert.equal(f.bench.detail(sixth).task.state, 'queued');

  const other = f.calls[1];
  other.finish({ nativeId: other.input.nativeId, summary: 'Fixture done', edits: [] });
  await until(() => f.calls.length === 6);
  assert.equal(f.bench.detail(sixth).task.state, 'running');
  assert.equal(f.bench.detail(same).task.state, 'queued');

  const active = f.calls[0];
  active.finish({ nativeId: active.input.nativeId, summary: 'Fixture done', edits: [] });
  await until(() => f.calls.length === 7);
  assert.equal(f.bench.detail(same).task.state, 'running');
  assert.equal(f.calls[6].input.resume, true);
  assert.equal(f.calls[6].input.nativeId, active.input.nativeId);
});

test('M5 权限拒绝可按请求对账，审计不记录输入或凭证', async (t) => {
  const f = await setup(t);
  const deniedRequest = await f.request('/api/v1/audit?fixture=private-query', 'GET', undefined, {
    Authorization: 'Bearer private-credential',
  });
  assert.equal(deniedRequest.status, 401);
  const outside = join(f.dir, 'private-outside');
  mkdirSync(outside);
  const project = await f.api('/projects', 'POST', { path: outside });
  assert.equal(project.status, 422);
  const file = await f.api('/tasks', 'POST', { ...f.input, paths: ['private-fixture.pem'], description: 'private-description' });
  assert.equal(file.status, 422);
  assert.equal(f.calls.length, 0);
  assert.equal(f.bench.overview().tasks.length, 0);

  const task = await (await f.api('/tasks', 'POST', { ...f.input, requireApproval: true })).json();
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: f.calls[0].input.nativeId, summary: 'approval sample',
    edits: [{ path: 'note.txt', content: 'private-proposal\n' }] });
  await until(() => f.bench.detail(task.id).task.state === 'waiting_approval');
  const detail = f.bench.detail(task.id);
  const decision = await f.api('/approvals/' + detail.approval!.id, 'POST', { digest: 'f'.repeat(64), decision: 'approve' });
  assert.equal(decision.status, 409);
  assert.equal(f.bench.detail(task.id).approval?.state, 'pending');

  const { entries } = await (await f.api('/audit')).json();
  assert.equal(entries.length, 4);
  assert.deepEqual(entries.map(({ operation, reason }: { operation: string; reason: string }) =>
    [operation, reason]), [['approvals', 'approval_scope'], ['tasks', 'file_scope'], ['projects', 'project_scope'],
    ['audit', 'owner_auth_required']]);
  assert.deepEqual(entries.map(({ request_id }: { request_id: string }) => request_id),
    [decision, file, project, deniedRequest].map((response) => response.headers.get('x-request-id')));
  assert.doesNotMatch(JSON.stringify(entries), /private-|f{64}/);
  assert.doesNotMatch(JSON.stringify(entries), new RegExp(f.service.token));
  assert.equal((await f.api('/audit?limit=101')).status, 422);

  const snapshot = openStorageSnapshot(f.storage.directory);
  try {
    assert.equal(snapshot.prepare('SELECT COUNT(*) AS count FROM security_audit').get()?.count, 4);
  } finally { snapshot.close(); }
});

test('M5 执行器返回范围之外的文件时，审计关联到被拒绝的 Run', async (t) => {
  const f = await setup(t);
  const task = await (await f.api('/tasks', 'POST', f.input)).json();
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: f.calls[0].input.nativeId, summary: 'synthetic summary',
    edits: [{ path: 'outside-selection.md', content: 'fixture only\n' }] });
  await until(() => f.bench.detail(task.id).task.state === 'failed');
  const detail = f.bench.detail(task.id);
  assert.equal(detail.runs[0].evidence, null);
  const { entries } = await (await f.api('/audit?limit=1')).json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'runtime');
  assert.equal(entries[0].reason, 'file_scope');
  assert.equal(entries[0].run_id, detail.runs[0].id);
  assert.doesNotMatch(JSON.stringify(entries), /outside-selection|synthetic summary/);
  const session = detail.session;
  assert.ok(session);
  assert.equal(readFileSync(join(session.workspace, 'note.txt'), 'utf8'), 'original\n');
});

test('M5 同一飞书话题在 Core 重启后仍定位原审批，重复补充要求只入队一次', async (t) => {
  const f = await setup(t);
  const first = await (await f.api('/tasks', 'POST', { ...f.input, requireApproval: true })).json();
  const identity = { channel: 'fixture', chatId: 'oc_test', threadId: 'omt_test', actorId: 'ou_owner' };
  assert.equal((await f.api('/topics', 'POST', { ...identity, taskId: first.id })).status, 200);
  const followUp = {
    schema: '2.0', header: { event_type: 'im.message.receive_v1' }, event: {
      sender: { sender_type: 'user', sender_id: { open_id: identity.actorId } },
      message: { message_type: 'text', content: JSON.stringify({ text: '/resume Update the same file later' }),
        message_id: 'om_followup', chat_id: identity.chatId, chat_type: 'group', thread_id: identity.threadId },
    },
  };
  const receive = (topics: Topics) => feishuEvents(identity.channel, undefined, topics, async () => {}, () => false)
    .invoke(followUp, { needCheck: false });
  await receive(f.topics);
  const after = f.topics.list()[0].task_id;
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: f.calls[0].input.nativeId, summary: 'waiting for owner',
    edits: [{ path: 'note.txt', content: 'approved first change\n' }] });
  await until(() => f.bench.detail(first.id).task.state === 'waiting_approval');

  f.service.closeRealtime();
  await new Promise<void>((done) => f.service.server.close(() => done()));
  await f.bench.shutdown();
  const directory = f.storage.directory;
  f.storage.close();
  const reopened = openStorage(directory);
  const restarted = new Workbench(reopened, f.runtimes, [await realpath(f.repo)], f.now);
  const topics = new Topics(reopened, restarted, f.now);
  const service = await listen(restarted, 0, { topics });
  try {
    const status = topics.status(identity)!;
    assert.ok(status.includes(first.id) && status.includes(after));
    assert.match(status, /前序任务等待写入审批/);
    await receive(topics);
    assert.equal(topics.list()[0].task_id, after);
    assert.equal(restarted.overview().tasks.length, 2);
    assert.equal(f.calls.length, 1);
    const request = (path: string, data: object) => fetch(service.origin + '/api/v1' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const approval = restarted.detail(first.id).approval!;
    assert.equal((await request('/approvals/' + approval.id, { digest: approval.digest, decision: 'approve' })).status, 200);
    await until(() => f.calls.length === 2);
    assert.equal(f.calls[1].input.resume, true);
    assert.equal(f.calls[1].input.nativeId, f.calls[0].input.nativeId);
    f.calls[1].finish({ nativeId: f.calls[1].input.nativeId, summary: 'follow-up complete', edits: [] });
    await until(() => restarted.detail(after).task.state === 'review_required');
    const prior = restarted.detail(first.id);
    assert.equal(prior.approval?.state, 'consumed');
    assert.equal((await request('/tasks/' + first.id, { command: 'accept', version: prior.task.version })).status, 200);
    assert.equal(restarted.detail(first.id).task.state, 'completed');
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS count FROM m4_inbox WHERE message_id=?').get('om_followup')?.count, 1);
  } finally {
    service.closeRealtime();
    await new Promise<void>((done) => service.server.close(() => done()));
    await restarted.shutdown();
    reopened.close();
  }
});

test('M5 飞书话题可直接验收与返工', async (t) => {
  const f = await setup(t);
  const scope = { channel: 'demo-dev', chatId: 'accept-chat', threadId: 'accept-thread', actorId: 'accept-user' };
  const receive = (messageId: string, text: string) => f.topics.receive({ ...scope, messageId, text });

  const first = f.bench.create(f.input, 'accept-key-1').id;
  f.topics.bind({ ...scope, taskId: first, anchorMessageId: 'accept-anchor', notify: false });
  assert.match(receive('early-accept', '/accept')!.text, /未验收/);
  await until(() => f.calls.length === 1);
  f.calls[0].finish({ nativeId: randomUUID(), summary: 'done', edits: [{ path: 'note.txt', content: 'accepted\n' }] });
  await until(() => f.bench.detail(first).task.state === 'review_required');
  assert.match(receive('accept-1', '/accept')!.text, /已验收/);
  assert.equal(f.bench.detail(first).task.state, 'completed');

  const second = f.bench.create({ ...f.input, title: 'Rework me' }, 'rework-key-1').id;
  f.topics.bind({ ...scope, taskId: second, anchorMessageId: 'accept-anchor', notify: false });
  await until(() => f.calls.length === 2);
  f.calls[1].finish({ nativeId: randomUUID(), summary: 'first try', edits: [{ path: 'note.txt', content: 'rework\n' }] });
  await until(() => f.bench.detail(second).task.state === 'review_required');
  assert.match(receive('rework-empty', '/rework')!.text, /用法：\/rework/);
  assert.match(receive('rework-1', '/rework 补充测试')!.text, /已返工/);
  assert.ok(['queued', 'running'].includes(f.bench.detail(second).task.state));
  await until(() => f.calls.length === 3);
  assert.match(f.calls[2].input.prompt, /补充测试/);
});
