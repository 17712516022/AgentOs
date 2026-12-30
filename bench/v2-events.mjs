import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { WebSocket } from 'ws';
import { openStorage } from '../dist/storage/database.js';
import { Workbench } from '../dist/v2/core.js';
import { listen } from '../dist/v2/server.js';
import { realpath } from '../dist/v2/workspace.js';

const { values } = parseArgs({ options: {
  chrome: { type: 'string' }, waves: { type: 'string', default: '16' }, recovery: { type: 'boolean' },
} });
const chromeCommand = values.chrome ?? process.env.CHROME_BIN ??
  (platform() === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
const measuredWaves = Number(values.waves);
assert.ok(Number.isInteger(measuredWaves) && measuredWaves >= 4 && measuredWaves <= 30 && measuredWaves % 2 === 0,
  '--waves must be even and between 4 and 30');
const parallel = 5;
const historicalEvents = 25_000;
const waveSpacing = 1700;
const activeWindow = 800;
const budgetMs = 1000;
const warmups = 2;

async function until(read, label, timeout = 7000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await sleep(20);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

async function startBrowser(profile) {
  const browser = spawn(chromeCommand, ['--headless=new', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  let spawnError;
  const exited = new Promise((resolve) => {
    browser.once('exit', resolve);
    browser.once('error', (error) => { spawnError = error; resolve(); });
  });
  let socket;
  const close = async () => {
    socket?.terminate();
    if (!spawnError && browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGTERM');
      await Promise.race([exited, sleep(2500)]);
    }
  };
  try {
    const port = await until(async () => {
      if (spawnError) throw spawnError;
      if (browser.exitCode !== null) throw new Error('Chrome failed to start');
      return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    }, 'Chrome port');
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl, { handshakeTimeout: 5000 });
    socket.on('error', () => {});
    await once(socket, 'open');
    let serial = 0;
    const pending = new Map();
    const errors = [];
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
      const reply = pending.get(message.id);
      if (!reply) return;
      pending.delete(message.id);
      if (message.error) reply.reject(new Error(message.error.message));
      else reply.resolve(message.result);
    });
    socket.on('close', () => {
      for (const request of pending.values()) request.reject(new Error('Chrome connection closed'));
      pending.clear();
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ method, params, id }));
    });
    const evaluate = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    await call('Runtime.enable');
    await call('Page.enable');
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `
      const original = WebSocket;
      window.benchSocketReady = false;
      window.WebSocket = class extends original {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', ({data}) => {
            if (JSON.parse(data).type === 'snapshot') window.benchSocketReady = true;
          });
        }
      };
      window.benchRendered = {};
      new MutationObserver(() => {
        for (const row of document.querySelectorAll('#queue [data-task-id]')) {
          const state = row.querySelector('.state');
          const kind = state?.classList.contains('running') ? 'run.started'
            : state?.classList.contains('review_required') ? 'task.review_required' : '';
          if (!kind) continue;
          window.benchRendered[row.dataset.taskId + ':' + kind] ??= Date.now();
        }
      }).observe(document, { subtree: true, childList: true });
    ` });
    return { call, evaluate, close, errors };
  } catch (error) {
    await close();
    throw error;
  }
}

async function pauseSubscriber(service, headers = {}) {
  const socket = new WebSocket(service.origin.replace('http:', 'ws:') + '/api/v1/ws', {
    headers: { Authorization: 'Bearer ' + service.token, ...headers }, handshakeTimeout: 5000,
  });
  socket.on('error', () => {});
  try {
    await once(socket, 'open');
    const first = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    socket.send(JSON.stringify({ op: 'subscribe', after: 0 }));
    const [frame] = await first;
    assert.equal(JSON.parse(frame.toString()).type, 'snapshot');
    socket.pause();
    return socket;
  } catch (error) {
    socket.terminate();
    throw error;
  }
}

function percentile(values, quantile) {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * quantile) - 1)];
}

function summarize(waves) {
  const samples = waves.flat();
  // Resample complete waves because events in a burst share one browser refresh.
  let seed = 43271;
  const draws = Array.from({ length: 3000 }, () => percentile(waves.flatMap(() => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return waves[Math.floor(seed / 0x100000000 * waves.length)];
  }), 0.95));
  return {
    samples: samples.length, p50Ms: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95),
    p99Ms: percentile(samples, 0.99), maxMs: Math.max(...samples),
    p95ConfidenceMs: [percentile(draws, 0.025), percentile(draws, 0.975)],
    waveP95Ms: waves.map((values) => percentile(values, 0.95)),
  };
}

async function run() {
  const directory = await mkdtemp(join(tmpdir(), 'agentos-b7-'));
  let storage, bench, service, browser, slow;
  try {
    const repo = join(directory, 'repo');
    await mkdir(repo);
    await writeFile(join(repo, 'note.txt'), 'Original file.\n');
    for (const args of [['init', '-q'], ['add', 'note.txt'], ['-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']]) execFileSync('git', args, { cwd: repo });
    storage = openStorage(join(directory, 'data'));
    const running = new Map();
    const runtime = { id: 'fixture', label: 'Fixture', available: true, version: '1', run: (request) =>
      new Promise((resolve, reject) => {
        const complete = () => {
          running.delete(request.cwd);
          resolve({ nativeId: request.nativeId, summary: 'Fixture complete', edits: [{ path: 'note.txt', content: 'Updated fixture.\n' }] });
        };
        running.set(request.cwd, complete);
        request.signal.addEventListener('abort', () => {
          running.delete(request.cwd);
          reject(request.signal.reason);
        }, { once: true });
      }) };
    bench = new Workbench(storage, runtime, [await realpath(repo)], Date.now, { maxConcurrentRuns: parallel });
    const project = await bench.register(repo, 'Benchmark project');
    const insertHistory = storage.db.prepare(`
      INSERT INTO events (event_id,type,schema_version,project_id,task_id,run_id,correlation_id,payload_json,occurred_at)
      VALUES (?,'fixture.history',1,?,NULL,NULL,?,'{}',?)
    `);
    storage.transaction(() => {
      for (let i = 0; i < historicalEvents; i++) insertHistory.run(randomUUID(), project.id, project.id, Date.now() - 3600000);
    });
    service = await listen(bench, 0);
    browser = await startBrowser(join(directory, 'chrome'));
    const version = await browser.call('Browser.getVersion');
    await browser.call('Page.navigate', { url: service.origin + '/#access=' + service.token });
    await until(() => browser.evaluate('window.benchSocketReady'), 'workbench WebSocket subscription');

    async function submit(wave) {
      const jobs = Array.from({ length: parallel }, async (_, index) => {
        const response = await fetch(service.origin + '/api/v1/tasks', {
          method: 'POST', headers: { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json',
            'Idempotency-Key': randomUUID() }, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ projectId: project.id, title: 'Wave ' + wave + ', task ' + index,
            description: 'Update the one allowed fixture file.', paths: ['note.txt'] }),
        });
        assert.equal(response.status, 202);
        return (await response.json()).id;
      });
      return Promise.all(jobs);
    }

    const runs = [];
    const first = performance.now() + 500;
    for (let wave = 0; wave < warmups + measuredWaves; wave++) {
      const variant = wave % 4 === 0 || wave % 4 === 3 ? 'normal' : 'slowSubscriber';
      const started = first + wave * waveSpacing;
      await sleep(Math.max(0, started - 100 - performance.now()));
      if (variant === 'slowSubscriber') slow = await pauseSubscriber(service);
      await sleep(Math.max(0, started - performance.now()));
      assert.ok(performance.now() - started < 250, 'Missed fixed wave start');
      const ids = await submit(wave);
      await until(() => running.size === parallel, 'five simultaneous Runtime calls', activeWindow);
      assert.ok(performance.now() < started + activeWindow, 'Missed fixed completion time');
      await sleep(Math.max(0, started + activeWindow - performance.now()));
      for (const complete of [...running.values()]) complete();
      await until(() => ids.every((id) => bench.detail(id).task.state === 'review_required'), 'five completed tasks');
      let pausedThrough;
      if (slow) {
        await sleep(Math.max(0, started + waveSpacing - 180 - performance.now()));
        pausedThrough = Date.now();
        slow.terminate();
        slow = undefined;
      }
      if (wave >= warmups) runs.push({ variant, ids, pausedThrough });
    }

    const readEvents = storage.db.prepare("SELECT type, task_id, occurred_at FROM events WHERE type IN ('run.started','task.review_required')");
    const timestamps = new Map(readEvents.all().map(({ type, task_id, occurred_at }) => [task_id + ':' + type, occurred_at]));
    const keys = runs.flatMap(({ ids }) => ids.flatMap((id) => [id + ':run.started', id + ':task.review_required']));
    const rendered = await until(async () => {
      const timestamps = await browser.evaluate('window.benchRendered');
      return keys.every((key) => Object.hasOwn(timestamps, key)) && timestamps;
    }, 'every measured task transition to be applied in the workbench');
    assert.deepEqual(browser.errors, []);
    assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'Original file.\n');
    const summaries = Object.fromEntries(['normal', 'slowSubscriber'].map((variant) => [variant,
      summarize(runs.filter((wave) => wave.variant === variant).map(({ ids, pausedThrough }) =>
        ids.flatMap((id) => ['run.started','task.review_required'].map((type) => {
          const key = id + ':' + type;
          if (pausedThrough !== undefined) {
            assert.ok(rendered[key] <= pausedThrough, 'Slow subscriber did not stay paused through the rendered transition');
          }
          const delay = rendered[key] - timestamps.get(key);
          assert.ok(Number.isFinite(delay) && delay >= 0, 'Invalid measured latency');
          return delay;
        }))))]));
    console.log(JSON.stringify({ environment: { platform: platform(), arch: arch(), osRelease: release(),
      node: process.version, browser: version.product }, parallel, historicalEvents, waveSpacing, activeWindow, warmups, budgetMs,
      ...summaries }, null, 2));
    if (Object.values(summaries).some(({ p95Ms }) => p95Ms > budgetMs)) process.exitCode = 1;
  } finally {
    slow?.terminate();
    await browser?.close();
    service?.closeRealtime();
    if (service) await new Promise((done) => service.server.close(done));
    await bench?.shutdown();
    storage?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function verifyRecovery() {
  const directory = await mkdtemp(join(tmpdir(), 'agentos-event-recovery-'));
  let storage, bench, service, browser, slow, heartbeat;
  const historyCount = 100_000;
  try {
    const repo = join(directory, 'repo');
    await mkdir(repo);
    await writeFile(join(repo, 'note.txt'), 'Original file.\n');
    for (const args of [['init', '-q'], ['add', 'note.txt'], ['-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']]) execFileSync('git', args, { cwd: repo });
    storage = openStorage(join(directory, 'data'));
    const runtime = { id: 'fixture', label: 'Fixture', available: true, version: '1', run: async (request) => ({
      nativeId: request.nativeId, summary: 'Recorded evidence', edits: [{ path: 'note.txt', content: 'Isolated result.\n' }],
    }) };
    bench = new Workbench(storage, runtime, [await realpath(repo)]);
    const project = await bench.register(repo, 'Recovery project');
    const oldestCursor = bench.eventCursor();
    const insert = storage.db.prepare(`
      INSERT INTO events (event_id,type,schema_version,project_id,task_id,run_id,correlation_id,payload_json,occurred_at)
      VALUES (?,'fixture.recovery',1,?,NULL,NULL,?,'{}',?)
    `);
    storage.transaction(() => {
      const when = Date.now();
      for (let index = 0; index < historyCount; index++) insert.run(randomUUID(), project.id, project.id, when);
    });
    service = await listen(bench, 0);
    let slowClosedAt;
    service.server.on('upgrade', (request, socket) => {
      if (request.headers['x-fixture-subscriber'] === 'paused') socket.once('close', () => { slowClosedAt = performance.now(); });
    });
    slow = await pauseSubscriber(service, { 'X-Fixture-Subscriber': 'paused' });
    const suspendedAt = performance.now();
    // Keep the heartbeat alive while withholding TCP reads, so a close diagnoses send backpressure.
    heartbeat = setInterval(() => { if (slow.readyState === WebSocket.OPEN) slow.pong(); }, 3000);
    console.log('Paused subscriber with ' + historyCount + ' retained events; continuing browser recovery checks.');

    browser = await startBrowser(join(directory, 'chrome'));
    await browser.call('Page.addScriptToEvaluateOnNewDocument', { source: `
      const originalSocket = window.WebSocket;
      const originalFetch = window.fetch;
      window.recoveryFrames = [];
      window.WebSocket = class extends originalSocket {
        constructor(...args) {
          super(...args);
          window.recoverySocket = this;
          this.addEventListener('message', ({data}) => window.recoveryFrames.push(JSON.parse(data).type));
        }
        send(payload) {
          if (window.recoveryCursor !== undefined) {
            const data = JSON.parse(payload);
            data.after = window.recoveryCursor;
            delete window.recoveryCursor;
            return super.send(JSON.stringify(data));
          }
          return super.send(payload);
        }
      };
      window.fetch = (path, ...args) => path === window.recoveryMissingTask
        ? Promise.resolve(new Response('{"error":"missing fixture task"}', {status:404})) : originalFetch(path, ...args);
    ` });
    const version = await browser.call('Browser.getVersion');
    await browser.call('Network.enable');
    await browser.call('Page.navigate', { url: service.origin + '/#access=' + service.token });
    await until(() => browser.evaluate('window.benchSocketReady'), 'browser WebSocket subscription');
    const create = (title) => bench.create({ projectId: project.id, title, description: 'Update fixture.',
      paths: ['note.txt'], acceptance: '' }, randomUUID()).id;
    const visible = (id, state) => browser.evaluate(
      'Boolean(document.querySelector(' + JSON.stringify('#queue [data-task-id="' + id + '"] .state.' + state) + '))');
    const before = create('Before browser disconnect');
    await until(() => visible(before, 'review_required'), 'healthy browser while the slow peer is paused');
    assert.equal(slowClosedAt, undefined);
    const observedWhilePausedMs = Math.round(performance.now() - suspendedAt);
    await browser.evaluate('document.querySelector(' + JSON.stringify('[data-task-id="' + before + '"]') + ').click()');
    await until(() => browser.evaluate('document.querySelector("#detail").textContent.includes("Recorded evidence")'), 'selected task evidence');
    const network = (offline) => browser.call('Network.emulateNetworkConditions', {
      offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
    await network(true);
    await browser.evaluate('(() => { window.recoveryCursor = ' + oldestCursor + '; window.recoverySocket.close(); })()');
    await until(() => browser.evaluate('document.querySelector("#connection").textContent.includes("保留上次同步")'), 'offline status');
    assert.ok(await visible(before, 'review_required'));
    storage.db.prepare('DELETE FROM events WHERE seq<=?').run(oldestCursor + 100);
    const during = create('Committed while browser was offline');
    await until(() => bench.detail(during).task.state === 'review_required', 'durable result committed offline');
    await browser.evaluate('window.recoveryMissingTask = ' + JSON.stringify('/api/v1/tasks/' + before));
    const resumedAt = performance.now();
    await network(false);
    await until(() => visible(during, 'review_required'), 'overview recovered after reconnect');
    await until(() => browser.evaluate('window.recoveryFrames.includes("resync_required")'), 'expired cursor detected', 12000);
    const caughtUpMs = Math.round(performance.now() - resumedAt);
    await until(() => browser.evaluate('document.querySelector("#notice").textContent.includes("当前数据中不存在")'),
      'missing task cleared after data replacement');
    assert.match(await browser.evaluate('document.querySelector("#connection").textContent'), /本机已连接/);
    await until(() => browser.evaluate('window.recoverySocket.readyState === 1'), 'fresh WebSocket after resync', 12000);
    bench.action(during, 'accept', bench.detail(during).task.version);
    await until(() => visible(during, 'completed'), 'subsequent task transition');
    await until(() => slowClosedAt, 'paused peer closed by the send budget', 100_000);
    const after = create('After slow subscriber eviction');
    await until(() => visible(after, 'review_required'), 'browser still live after eviction');
    assert.deepEqual(browser.errors, []);
    assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'Original file.\n');
    console.log(JSON.stringify({ historyCount, browser: version.product, observedWhilePausedMs, caughtUpMs,
      pausedBeforeEvictionMs: Math.round(slowClosedAt - suspendedAt), taskStates: ['review_required', 'completed', 'review_required'] }, null, 2));
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    slow?.terminate();
    await browser?.close();
    service?.closeRealtime();
    if (service) await new Promise((done) => service.server.close(done));
    await bench?.shutdown();
    storage?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await (values.recovery ? verifyRecovery() : run());
