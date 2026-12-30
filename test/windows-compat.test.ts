import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createBackup, restoreBackup } from '../src/storage/backup.js';
import { openStorage } from '../src/storage/database.js';
import { capture } from '../src/process.js';
import { detectClaude } from '../src/v2/runtime.js';

const windows = process.platform === 'win32';

test('Windows 数据目录和备份不依赖 POSIX 权限位', { skip: !windows }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-win-storage-'));
  const storage = openStorage(join(root, 'data'));
  t.after(() => storage.close());
  const bundle = join(root, 'backup');
  await createBackup(storage, bundle);
  const restored = join(root, 'restored');
  await restoreBackup(bundle, restored);
  const reopened = openStorage(restored);
  t.after(() => reopened.close());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(createBackup(storage, bundle), { code: 'EEXIST' });
});

test('Windows 通过 cmd shim 启动并保留带引号的参数', { skip: !windows }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-win-spawn-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A space in the shim path checks cmd.exe command quoting as well as argument quoting.
  const bin = join(root, 'arg dir');
  mkdirSync(bin);
  writeFileSync(join(bin, 'argv.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const shim = join(bin, 'fake-claude.cmd');
  writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "%~dp0argv.cjs" %*\r\n`);
  const args = ['--json-schema', '{"type":"object","required":["summary"]}', '', 'a b', '中文'];
  const { stdout } = await capture(shim, args, { cwd: root, timeout: 10_000 });
  assert.deepEqual(JSON.parse(stdout.trim()), args);
});

test('Windows 探测带 shebang 的执行器脚本', { skip: !windows }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-win-shebang-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'fake-claude.mjs');
  writeFileSync(script, `#!${process.execPath}\nconsole.log('claude 9.9.9');\n`);
  const { stdout } = await capture(script, ['--version'], { cwd: root, timeout: 10_000 });
  assert.equal(stdout.trim(), 'claude 9.9.9');
});

test('Windows 通过 cmd shim 运行 Claude 适配器并解析结构化结果', { skip: !windows }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-win-claude-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin dir');
  mkdirSync(bin);
  writeFileSync(join(bin, 'fake-claude.cjs'), `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const id = args[args.indexOf('--session-id') + 1] ?? args[args.indexOf('--resume') + 1];
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));
const prompt = require('node:fs').readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
  structured_output: { summary: 'claude-' + prompt, edits: [{ path: 'note.txt', content: 'new' }] } }));
`);
  const shim = join(bin, 'claude.cmd');
  writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "%~dp0fake-claude.cjs" %*\r\n`);
  const runtime = await detectClaude(shim);
  assert.equal(runtime.version, '2.1.0 (Claude Code)');
  assert.equal(runtime.available, true);
  const nativeId = randomUUID();
  const result = await runtime.run({
    cwd: root, prompt: 'ping', nativeId, resume: false, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(result.nativeId, nativeId);
  assert.equal(result.summary, 'claude-ping');
  assert.deepEqual(result.edits, [{ path: 'note.txt', content: 'new' }]);
});

test('Windows 停止 cmd shim 时结束整棵进程树', { skip: !windows }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-win-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const pidFile = join(bin, 'child.pid');
  writeFileSync(join(bin, 'fake-claude.cjs'), `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: args[args.indexOf('--session-id') + 1] }));
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
  const shim = join(bin, 'claude.cmd');
  writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "%~dp0fake-claude.cjs" %*\r\n`);
  const runtime = await detectClaude(shim);
  const controller = new AbortController();
  const running = runtime.run({
    cwd: root, prompt: 'hang', nativeId: randomUUID(), resume: false, signal: controller.signal,
  });
  const pid = await (async () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const text = readFileSync(pidFile, 'utf8').trim();
        if (text) return Number(text);
      } catch { /* The shim has not written its PID yet. */ }
      await wait(25);
    }
    return 0;
  })();
  assert.ok(pid > 0, '夹具子进程没有启动');
  controller.abort(new Error('owner stopped'));
  await assert.rejects(running, /owner stopped/);
  let alive = true;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(pid, 0); } catch { alive = false; break; }
    await wait(50);
  }
  assert.equal(alive, false, '停止后仍残留子进程');
});
