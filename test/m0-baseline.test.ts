import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeAdapter } from '../src/cli/claude-adapter.js';
import { CodexAdapter } from '../src/cli/codex-adapter.js';
import { runCli } from '../src/cli/runner.js';
import { SessionManager } from '../src/core/session-manager.js';
import { JsonSessionStore } from '../src/core/session-store.js';

test('旧版话题创建会话、解析 CLI 事件并在重启后按 bot/群/话题复用原生 ID', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agentos-m0-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'sessions.json');
  const store = new JsonSessionStore(path);
  const manager = await SessionManager.open({ store });
  const adapter = new CodexAdapter();
  const sample = readFileSync(new URL('./fixtures/m0/codex-stream.jsonl', import.meta.url), 'utf8');
  // Pass the multi-line JSONL through a file: Windows cmd.exe command lines cannot
  // carry newlines inside an argument.
  const sampleFile = join(directory, 'sample.jsonl');
  writeFileSync(sampleFile, sample);
  // Execute the real runner against a harmless stand-in for the remote CLI.
  const fakeArgs = ['-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1],'utf8'))", sampleFile];
  const fake = Object.assign(adapter, { command: process.execPath, buildArgs: () => fakeArgs });
  const message = { messageId: 'm1', chatId: 'c1', threadId: '', rootId: 'root' };
  const resolved = await manager.resolve(message, 'codex', 'demo', directory);
  assert.equal(resolved.isNew, true);
  await manager.transition(resolved.session.id, 'active');
  const result = await runCli({ adapter: fake, prompt: 'synthetic', cwd: directory, timeoutMs: 3_000 });
  assert.equal(result.answer, 'AGENTOS_M0_OK');
  assert.equal(result.sessionId, 'synthetic-codex-session');
  await manager.setCliSessionId(resolved.session.id, result.sessionId!);

  const reopened = await SessionManager.open({ store });
  const next = await reopened.resolve({ ...message, messageId: 'm2', threadId: 'root' }, 'codex', 'demo', directory);
  assert.equal(next.isNew, false);
  assert.equal(next.session.id, resolved.session.id);
  assert.equal(next.session.cliSessionId, result.sessionId);
  assert.equal(next.session.status, 'idle');
  assert.equal((await reopened.resolve(message, 'codex', 'another-bot', directory)).isNew, true);
});

test('Claude 脱敏探测样本经旧版适配器可读取原生会话和终态', () => {
  const sample = readFileSync(new URL('./fixtures/m0/claude-stream.jsonl', import.meta.url), 'utf8');
  const adapter = new ClaudeAdapter();
  const events = sample.trim().split('\n').flatMap((line) => adapter.parseEvents(line));
  assert.deepEqual(events, [
    { type: 'session', sessionId: 'synthetic-claude-session' },
    { type: 'result', answer: 'AGENTOS_M0_OK', sessionId: 'synthetic-claude-session' },
  ]);
});

test('旧版 runner 收到取消信号后结束受控子进程并返回取消状态', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agentos-m0-abort-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  const adapter = Object.assign(new CodexAdapter(), {
    command: process.execPath,
    buildArgs: () => ['-e',
      "console.log(JSON.stringify({type:'thread.started',thread_id:'synthetic'}));setInterval(()=>{},1000)"],
  });
  await assert.rejects(runCli({
    adapter, prompt: 'synthetic', cwd: directory, signal: controller.signal, timeoutMs: 3_000,
    onEvent(event) { if (event.type === 'session') controller.abort(); },
  }), /执行已取消/);
});
