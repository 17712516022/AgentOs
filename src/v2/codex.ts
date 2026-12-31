import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { capture, spawnCommand, terminateTree } from '../process.js';
import { mcpEndpointEnv, mcpServerInvocation, mcpServerName, mcpTokenEnv, mcpToolNames } from './mcp.js';
import type { Runtime, RuntimeRequest, RuntimeResult } from './runtime.js';

const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
  value !== undefined &&
  /^(HOME|USER|LOGNAME|PATH|TMPDIR|TEMP|TMP|LANG|LC_ALL|HTTPS_PROXY|HTTP_PROXY|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA|HOMEDRIVE|HOMEPATH|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)));
const Text = { type: 'string' } as const;
const object = (properties: Record<string, unknown>) =>
  ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

function schemaFor(request: RuntimeRequest) {
  if (request.teamReview) return object({ summary: Text,
    verdict: { type: 'string', enum: ['approved', 'changes_requested'] }, feedback: Text });
  if (request.planDraft) return object({ summary: Text, plan: object({ questions: Text, spec: Text, tickets: Text }) });
  if (request.readOnlyReview) return object({ summary: Text });
  return object({ summary: Text, edits: { type: 'array', items: object({ path: Text, content: Text }) } });
}

const Base = z.object({ summary: z.string().max(4000) }).strict();
const Plan = Base.extend({ plan: z.object({ questions: z.string().max(2000), spec: z.string().min(1).max(6000),
  tickets: z.string().min(1).max(6000) }).strict() });
const Edit = Base.extend({ edits: z.array(z.object({ path: z.string().max(240), content: z.string().max(48 * 1024) }).strict()).max(12) });
const TeamReview = Base.extend({ verdict: z.enum(['approved', 'changes_requested']),
  feedback: z.string().min(1).max(4000) });

export async function detectCodex(command = 'codex', model?: string, transport?: 'chatgpt-http'): Promise<Runtime> {
  const codexEnv = environment();
  const env = transport === 'chatgpt-http'
    ? Object.fromEntries(Object.entries(codexEnv).filter(([key]) => !/^(?:CODEX_API_KEY|OPENAI_API_KEY)$/i.test(key)))
    : codexEnv;
  const transportFlags = transport === 'chatgpt-http' ? [
    '-c', 'model_provider="agentos_chatgpt_http"',
    '-c', 'model_providers.agentos_chatgpt_http={name="ChatGPT HTTPS",base_url="https://chatgpt.com/backend-api/codex",wire_api="responses",requires_openai_auth=true,supports_websockets=false}',
  ] : [];
  let version = '不可用';
  let available = false;
  if (['darwin', 'linux', 'win32'].includes(process.platform)) {
    try {
      const [{ stdout }, { stdout: help }, { stdout: features }, login] = await Promise.all([
        capture(command, ['--version'], { env, timeout: 4000, maxBuffer: 100_000 }),
        capture(command, ['exec', '--help'], { env, timeout: 4000, maxBuffer: 100_000 }),
        capture(command, ['features', 'list'], { env, timeout: 4000, maxBuffer: 100_000 }),
        transport ? capture(command, ['login', 'status'], { env, timeout: 4000, maxBuffer: 4096 }).catch(() => undefined) : undefined,
      ]);
      version = stdout.trim().slice(0, 120) || version;
      available = version !== '不可用' && ['--ignore-user-config','--ignore-rules','--output-schema','read-only']
        .every((flag) => help.includes(flag)) && /^shell_tool\s/m.test(features) &&
        (!transport || Boolean(login && /Logged in using ChatGPT\b/i.test(login.stdout + login.stderr)));
    } catch { /* The other runtime remains usable. */ }
  }
  return {
    id: 'codex', label: 'Codex', version, model, transport, mcp: true, available,
    run: async (request) => {
      if (!available) throw new Error(transport
        ? 'Codex HTTPS 模式需要可用的本机 CLI 和 ChatGPT 登录' : 'Codex 未通过只读运行能力探测');
      request.signal.throwIfAborted();
      const folder = await mkdtemp(join(request.cwd, '.schema-'));
      try {
        const file = join(folder, 'output.json');
        await writeFile(file, JSON.stringify(schemaFor(request)), { flag: 'wx', mode: 0o600 });
        return await runCodex(command, model, request, file, env, transportFlags);
      } finally { await rm(folder, { recursive: true, force: true }); }
    },
  };
}

function runCodex(command: string, model: string | undefined, request: RuntimeRequest, schema: string,
  env: NodeJS.ProcessEnv, transportFlags: string[]): Promise<RuntimeResult> {
  request.signal.throwIfAborted();
  const rules = [
    '--ignore-user-config', '--ignore-rules', '--disable', 'shell_tool', '--disable', 'hooks',
    '--disable', 'plugins', '--skip-git-repo-check', '-c', 'web_search="disabled"',
    '-c', 'model_reasoning_effort="low"', ...transportFlags, '--output-schema', schema, '--json', ...(model ? ['--model', model] : []),
  ];
  const mcpArgs = request.mcp ? (() => {
    const invocation = mcpServerInvocation();
    return [
      '-c', `mcp_servers.${mcpServerName}.command=${JSON.stringify(invocation.command)}`,
      '-c', `mcp_servers.${mcpServerName}.args=${JSON.stringify(invocation.args)}`,
      '-c', `mcp_servers.${mcpServerName}.env_vars=${JSON.stringify([mcpEndpointEnv, mcpTokenEnv])}`,
    ];
  })() : ['-c', 'mcp_servers={}'];
  const args = ['-a', 'never', 'exec', '--sandbox', 'read-only', ...rules,
    ...mcpArgs,
    ...(request.resume ? ['resume', request.nativeId] : []), '-'];
  const runEnv = request.mcp
    ? { ...env, [mcpEndpointEnv]: request.mcp.endpoint, [mcpTokenEnv]: request.mcp.token }
    : env;
  return new Promise((resolve, reject) => {
    const child = spawnCommand(command, args, { cwd: request.cwd, env: runEnv, detached: true, stdio: ['pipe','pipe','pipe'], windowsHide: true });
    const lines = createInterface({ input: child.stdout });
    let id: string | undefined;
    let answer: string | undefined;
    let terminal = false;
    let failure = '';
    let stopping = false;
    let bytes = 0;
    let force: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => terminateTree(child, signal);
    const stop = () => {
      if (stopping) return;
      stopping = true;
      kill('SIGTERM');
      force = setTimeout(() => kill('SIGKILL'), 1800);
    };
    const timer = setTimeout(() => { failure = 'Codex 服务超时'; stop(); }, 120_000);
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', () => { failure = '无法启动 Codex'; });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1_500_000) { failure = 'Codex 输出超过上限'; stop(); }
    });
    lines.on('line', (line) => {
      if (stopping) return;
      try {
        const event = JSON.parse(line);
        if (event.type === 'thread.started' && typeof event.thread_id === 'string') id = event.thread_id;
        if (event.type === 'turn.completed') terminal = true;
        if (event.type === 'turn.failed') failure = 'Codex 未完成任务，请检查本机登录、模型和网络';
        if (event.type.startsWith('item.') && ['command_execution','file_change','mcp_tool_call','web_search','collab_tool_call'].includes(event.item?.type)) {
          const allowedMcp = Boolean(request.mcp) && event.item.type === 'mcp_tool_call' &&
            event.item.server === mcpServerName && mcpToolNames.includes(event.item.tool);
          if (!allowedMcp) {
            failure = 'Codex 发起了未授权的工具调用，已停止执行';
            stop();
          }
        }
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text;
      } catch { /* Non-JSON diagnostics are not safe to return to a client. */ }
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      if (force) clearTimeout(force);
      lines.close();
      request.signal.removeEventListener('abort', stop);
      if (request.signal.aborted) return reject(request.signal.reason);
      if (failure || exitCode !== 0 || !terminal || !id || !z.uuid().safeParse(id).success || (request.resume && id !== request.nativeId)) {
        return reject(new Error(failure || (request.resume ? 'Codex 原生会话续接失败，可开启新上下文' : 'Codex 未返回有效终态')));
      }
      let output;
      try { output = JSON.parse(answer ?? ''); }
      catch { return reject(new Error('Codex 未生成有效的结构化结果')); }
      const response = (request.teamReview ? TeamReview
        : request.planDraft ? Plan : request.readOnlyReview ? Base : Edit).safeParse(output);
      if (!response.success) return reject(new Error('Codex 未生成符合约束的结果'));
      const base = { summary: response.data.summary, nativeId: id,
        edits: 'edits' in response.data ? response.data.edits as RuntimeResult['edits'] : [] };
      if (request.teamReview) {
        const review = response.data as unknown as { verdict: 'approved' | 'changes_requested'; feedback: string };
        resolve({ ...base, review: { verdict: review.verdict, feedback: review.feedback } });
      } else resolve(base);
    });
    request.signal.addEventListener('abort', stop, { once: true });
    if (request.signal.aborted) stop();
    child.stdin.end(request.prompt);
  });
}
