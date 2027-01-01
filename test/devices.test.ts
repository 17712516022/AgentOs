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
  const root = mkdtempSync(join(tmpdir(), 'agentos-devices-'));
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
  const owner = (path: string, method = 'GET', data?: object, key?: string) => fetch(origin + '/api/v1' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const device = (path: string, method = 'GET', data?: object, deviceToken?: string) => fetch(origin + '/api/v1' + path, {
    method,
    headers: {
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(deviceToken ? { Authorization: 'Bearer ' + deviceToken } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { bench, calls, owner, device, project };
}

test('设备配对码一次性使用，确认后领取凭证并读取真实状态快照', async (t) => {
  const f = await setup(t);
  let response = await f.owner('/tasks', 'POST', {
    projectId: f.project.id, title: '设备查询任务', description: '显示在设备快照中',
    paths: ['note.txt'], acceptance: '', runtimeId: 'test',
  }, randomUUID());
  assert.equal(response.status, 202, await response.clone().text());
  await until(() => f.calls.length === 1);

  response = await f.device('/device/pair', 'POST', {
    code: 'AAAAAAAAAA', name: '测试遥控器', kind: 'remote', firmware: '1.0.0', capabilities: ['buttons'],
  });
  assert.equal(response.status, 409);

  response = await f.owner('/device-pairing-codes', 'POST', {});
  assert.equal(response.status, 201, await response.clone().text());
  const pairing = await response.json() as { code: string; expiresAt: number };
  assert.match(pairing.code, /^[A-F0-9]{10}$/);
  assert.ok(pairing.expiresAt > Date.now());

  response = await f.device('/device/pair', 'POST', {
    code: pairing.code, name: '测试遥控器', kind: 'remote', firmware: '1.0.0', capabilities: ['buttons'],
  });
  assert.equal(response.status, 201, await response.clone().text());
  const paired = await response.json() as { deviceId: string; claimSecret: string; state: string };
  assert.equal(paired.state, 'pending');
  assert.match(paired.claimSecret, /^[A-Za-z0-9_-]{20,}$/);

  response = await f.device('/device/pair', 'POST', {
    code: pairing.code, name: '重复使用配对码', kind: 'remote', firmware: '1.0.0',
  });
  assert.equal(response.status, 409, '配对码只能使用一次');

  response = await f.owner('/devices');
  assert.equal(response.status, 200);
  let listed = await response.json() as { devices: Record<string, unknown>[] };
  assert.equal(listed.devices.length, 1);
  assert.equal(listed.devices[0].id, paired.deviceId);
  assert.equal(listed.devices[0].state, 'pending');
  assert.equal(listed.devices[0].online, false);
  assert.equal('claimHash' in listed.devices[0], false);
  assert.equal('tokenHash' in listed.devices[0], false);

  response = await f.device('/device/claim', 'POST', { deviceId: paired.deviceId, claimSecret: paired.claimSecret });
  assert.equal(response.status, 409, '确认前不能领取设备凭证');
  response = await f.owner('/devices/' + paired.deviceId, 'POST', { command: 'confirm' });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { state: string }).state, 'confirmed');

  response = await f.device('/device/claim', 'POST', { deviceId: paired.deviceId, claimSecret: 'wrong-secret-value-0000' });
  assert.equal(response.status, 403);
  response = await f.device('/device/claim', 'POST', { deviceId: paired.deviceId, claimSecret: paired.claimSecret });
  assert.equal(response.status, 200, await response.clone().text());
  const claimed = await response.json() as { token: string };
  assert.match(claimed.token, /^[A-Za-z0-9_-]{20,}$/);
  response = await f.device('/device/claim', 'POST', { deviceId: paired.deviceId, claimSecret: paired.claimSecret });
  assert.equal(response.status, 409, '设备凭证只能领取一次');

  response = await f.device('/device/state');
  assert.equal(response.status, 401);
  response = await f.device('/device/state', 'GET', undefined, 'invalid-device-token');
  assert.equal(response.status, 401);
  response = await f.device('/device/state', 'GET', undefined, claimed.token);
  assert.equal(response.status, 200, await response.clone().text());
  const snapshot = await response.json() as {
    device: { id: string; name: string; kind: string }; projects: { id: string; running: number; reviewRequired: number }[];
    totals: { running: number }; heartbeatSeconds: number;
  };
  assert.equal(snapshot.device.id, paired.deviceId);
  assert.equal(snapshot.device.name, '测试遥控器');
  assert.equal(snapshot.device.kind, 'remote');
  const project = snapshot.projects.find((item) => item.id === f.project.id);
  assert.ok(project);
  assert.equal(project.running, 1);
  assert.equal(snapshot.totals.running, 1);
  assert.equal(snapshot.heartbeatSeconds, 15);

  listed = await (await f.owner('/devices')).json() as typeof listed;
  assert.equal(listed.devices[0].state, 'active');
  assert.equal(listed.devices[0].online, true);
  assert.ok(Number(listed.devices[0].lastSeenAt) > 0);

  response = await f.owner('/devices/' + paired.deviceId, 'POST', { command: 'revoke' });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { state: string }).state, 'revoked');
  response = await f.device('/device/state', 'GET', undefined, claimed.token);
  assert.equal(response.status, 401, '撤销后旧凭证立即失效');
  listed = await (await f.owner('/devices')).json() as typeof listed;
  assert.equal(listed.devices[0].state, 'revoked');
  assert.equal(listed.devices[0].online, false);
});
