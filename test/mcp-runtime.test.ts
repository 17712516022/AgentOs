import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectCodex } from '../src/v2/codex.js';
import { detectClaude } from '../src/v2/runtime.js';

function fixture(root: string, name: string, source: string): string {
  const path = join(root, name);
  writeFileSync(path, source);
  chmodSync(path, 0o700);
  return path;
}

test('Claude 运行通过临时配置接入 MCP，并只允许 Agent OS 只读工具', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-claude-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const capture = join(root, 'capture.json');
  const script = fixture(root, 'fake-claude.mjs', [
    `#!${process.execPath}`,
    "import { readFileSync, writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    "if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }",
    "const index = args.indexOf('--mcp-config');",
    'const configPath = index >= 0 ? args[index + 1] : null;',
    'let config = null;',
    'if (configPath) { try { config = JSON.parse(readFileSync(configPath, "utf8")); } catch {} }',
    'const session = args[args.indexOf("--session-id") + 1] ?? args[args.indexOf("--resume") + 1];',
    "const prompt = readFileSync(0, 'utf8');",
    `writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, config, configPath, prompt }));`,
    "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session }));",
    "console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { summary: 'claude-mcp-ok', edits: [] } }));",
  ].join('\n'));
  const runtime = await detectClaude(script);
  assert.equal(runtime.available, true);
  assert.equal(runtime.mcp, true);
  const nativeId = randomUUID();
  const result = await runtime.run({
    cwd: root, prompt: 'ping', nativeId, resume: false, signal: AbortSignal.timeout(10_000),
    mcp: { endpoint: 'http://127.0.0.1:4321', token: 'claude-run-token' },
  });
  assert.equal(result.nativeId, nativeId);
  const first = JSON.parse(readFileSync(capture, 'utf8'));
  assert.equal(first.args[first.args.indexOf('--allowedTools') + 1], 'mcp__agent_os__*');
  assert.equal(first.args[first.args.indexOf('--tools') + 1], '');
  assert.ok(first.configPath);
  assert.equal(first.config.mcpServers.agent_os.type, 'stdio');
  assert.equal(first.config.mcpServers.agent_os.command, process.execPath);
  assert.equal(first.config.mcpServers.agent_os.env.AGENTOS_MCP_ENDPOINT, 'http://127.0.0.1:4321');
  assert.equal(first.config.mcpServers.agent_os.env.AGENTOS_MCP_TOKEN, 'claude-run-token');
  assert.equal(existsSync(first.configPath), false, '临时 MCP 配置应在运行结束后删除');

  const secondId = randomUUID();
  await runtime.run({
    cwd: root, prompt: 'ping without tools', nativeId: secondId, resume: false, signal: AbortSignal.timeout(10_000),
  });
  const second = JSON.parse(readFileSync(capture, 'utf8'));
  assert.equal(second.args.includes('--mcp-config'), false);
  assert.equal(second.args.includes('--allowedTools'), false);
});

test('Codex 接入 MCP 时允许 Agent OS 工具调用，其他工具调用仍会中止执行', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-codex-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const capture = join(root, 'capture.json');
  const threadId = randomUUID();
  const script = fixture(root, 'fake-codex.mjs', [
    `#!${process.execPath}`,
    "import { readFileSync, writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    "if (args[0] === '--version') { console.log('codex-fixture 1'); process.exit(0); }",
    "if (args[0] === 'features') { console.log('shell_tool stable true'); process.exit(0); }",
    "if (args[0] === 'exec' && args[1] === '--help') { console.log('--ignore-user-config --ignore-rules --output-schema --sandbox read-only'); process.exit(0); }",
    "const prompt = readFileSync(0, 'utf8');",
    `writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, prompt, endpoint: process.env.AGENTOS_MCP_ENDPOINT ?? null, token: process.env.AGENTOS_MCP_TOKEN ?? null }));`,
    `const send = (value) => console.log(JSON.stringify(value));`,
    `send({ type: 'thread.started', thread_id: ${JSON.stringify(threadId)} });`,
    "send({ type: 'item.started', item: { type: 'mcp_tool_call', server: prompt === 'deny' ? 'other' : 'agent_os', tool: 'search_memories' } });",
    "send({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ summary: 'codex-mcp-ok', edits: [] }) } });",
    "send({ type: 'turn.completed' });",
  ].join('\n'));
  const runtime = await detectCodex(script);
  assert.equal(runtime.available, true);
  assert.equal(runtime.mcp, true);
  const request = {
    cwd: root, prompt: 'ping', nativeId: randomUUID(), resume: false, signal: AbortSignal.timeout(10_000),
    mcp: { endpoint: 'http://127.0.0.1:4321', token: 'codex-run-token' },
  };
  const result = await runtime.run(request);
  assert.equal(result.summary, 'codex-mcp-ok');
  const captured = JSON.parse(readFileSync(capture, 'utf8'));
  assert.ok(captured.args.some((arg: string) => arg.startsWith('mcp_servers.agent_os.command=')));
  assert.ok(captured.args.some((arg: string) => arg.startsWith('mcp_servers.agent_os.args=')));
  assert.ok(captured.args.some((arg: string) => arg.startsWith('mcp_servers.agent_os.env_vars=')));
  assert.equal(captured.args.includes('mcp_servers={}'), false);
  assert.equal(captured.endpoint, 'http://127.0.0.1:4321');
  assert.equal(captured.token, 'codex-run-token');

  await assert.rejects(runtime.run({ ...request, prompt: 'deny' }), /未授权的工具调用/);
});
