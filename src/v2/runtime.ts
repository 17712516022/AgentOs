import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { capture, spawnCommand, terminateTree } from '../process.js';
import { mcpClaudeAllowedTool, mcpEndpointEnv, mcpServerInvocation, mcpServerName, mcpTokenEnv, type McpGrant } from './mcp.js';
import type { Edit } from './workspace.js';

export interface RuntimeRequest {
  cwd: string;
  prompt: string;
  nativeId: string;
  resume: boolean;
  signal: AbortSignal;
  planDraft?: boolean;
  readOnlyReview?: boolean;
  teamReview?: boolean;
  /** Run-scoped credentials for the read-only Agent OS MCP bridge. */
  mcp?: McpGrant;
}
export interface PlanDraft { questions: string; spec: string; tickets: string }
export interface ReviewDecision { verdict: 'approved' | 'changes_requested'; feedback: string }
export interface RuntimeResult { summary: string; edits: Edit[]; nativeId: string; plan?: PlanDraft; review?: ReviewDecision }
export interface Runtime {
  id: string;
  label: string;
  version: string;
  available: boolean;
  model?: string;
  transport?: string;
  mcp?: boolean;
  run(request: RuntimeRequest): Promise<RuntimeResult>;
}

const Response = z.object({
  summary: z.string().max(4_000),
  edits: z.array(z.object({ path: z.string().max(240), content: z.string().max(48 * 1024) }).strict()).max(12),
}).strict();
const ReadOnlyResponse = Response.pick({ summary: true });
const PlanningResponse = ReadOnlyResponse.extend({
  plan: z.object({ questions: z.string().max(2_000), spec: z.string().min(1).max(6_000),
    tickets: z.string().min(1).max(6_000) }).strict(),
});
const TeamReviewResponse = ReadOnlyResponse.extend({
  verdict: z.enum(['approved', 'changes_requested']),
  feedback: z.string().min(1).max(4_000),
});

function jsonSchemaOf(response: typeof Response | typeof ReadOnlyResponse | typeof PlanningResponse | typeof TeamReviewResponse) {
  // Claude CLI's validator does not accept the default 2020-12 schema dialect.
  const { $schema: _schema, ...schema } = z.toJSONSchema(response, { target: 'draft-7' });
  return JSON.stringify(schema);
}

const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
  value !== undefined &&
  /^(HOME|USER|LOGNAME|PATH|TMPDIR|TEMP|TMP|LANG|LC_ALL|HTTPS_PROXY|HTTP_PROXY|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA|HOMEDRIVE|HOMEPATH|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key),
));

export async function detectClaude(command = 'claude', model?: string): Promise<Runtime> {
  const env = environment();
  const supported = ['darwin', 'linux', 'win32'].includes(process.platform);
  let version = '不可用';
  if (supported) {
    try {
      const result = await capture(command, ['--version'], { env, timeout: 4_000, maxBuffer: 4_096 });
      version = result.stdout.trim().slice(0, 120) || version;
    } catch { /* The workbench can still start and explain why submission is unavailable. */ }
  }
  return {
    id: 'claude', label: 'Claude Code', version, model, mcp: true, available: supported && version !== '不可用',
    run: (request) => runClaude(command, model, request, env),
  };
}

function runClaude(command: string, model: string | undefined, request: RuntimeRequest, env: NodeJS.ProcessEnv): Promise<RuntimeResult> {
  request.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const responseSchema = request.teamReview ? TeamReviewResponse
      : request.planDraft ? PlanningResponse : request.readOnlyReview ? ReadOnlyResponse : Response;
    let mcpConfigFile: string | undefined;
    const mcpArgs: string[] = [];
    if (request.mcp) {
      const invocation = mcpServerInvocation();
      mcpConfigFile = join(request.cwd, '.agentos-mcp-' + randomUUID() + '.json');
      writeFileSync(mcpConfigFile, JSON.stringify({
        mcpServers: {
          [mcpServerName]: {
            type: 'stdio',
            command: invocation.command,
            args: invocation.args,
            env: { [mcpEndpointEnv]: request.mcp.endpoint, [mcpTokenEnv]: request.mcp.token },
          },
        },
      }), { mode: 0o600 });
      mcpArgs.push('--mcp-config', mcpConfigFile, '--allowedTools', mcpClaudeAllowedTool);
    }
    const args = [
      '--bare', '--strict-mcp-config', '--tools', '', '--permission-mode', 'dontAsk',
      '--verbose', '--output-format', 'stream-json', '--json-schema', jsonSchemaOf(responseSchema),
      '--max-turns', '3', ...(model ? ['--model', model] : []),
      ...mcpArgs,
      request.resume ? '--resume' : '--session-id', request.nativeId, '-p',
    ];
    const child = spawnCommand(command, args, { cwd: request.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const cleanupMcp = () => {
      if (mcpConfigFile) { try { rmSync(mcpConfigFile, { force: true }); } catch { /* Best effort. */ } }
    };
    let result: unknown;
    let session: unknown;
    let terminalReason: string | undefined;
    let stopped = false;
    let timedOut = false;
    let oversized = false;
    let spawnedError = false;
    let outputBytes = 0;
    let killTimer: NodeJS.Timeout | undefined;
    const send = (signal: NodeJS.Signals) => terminateTree(child, signal);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      send('SIGTERM');
      killTimer = setTimeout(() => send('SIGKILL'), 1_800);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, 180_000);
    const lines = createInterface({ input: child.stdout });
    child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > 1_500_000) { oversized = true; stop(); }
    });
    lines.on('line', (line) => {
      if (stopped) return;
      try {
        const event = JSON.parse(line);
        if (event.type === 'system' && event.subtype === 'init') session = event.session_id;
        if (event.type === 'result') {
          terminalReason = typeof event.subtype === 'string' ? event.subtype : undefined;
          if (event.is_error !== true && event.subtype === 'success') result = event.structured_output;
        }
      } catch { /* CLI noise is not model output. */ }
    });
    child.on('error', () => { spawnedError = true; cleanupMcp(); });
    child.stdin.on('error', () => {});
    child.once('close', (code) => {
      cleanupMcp();
      lines.close();
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      request.signal.removeEventListener('abort', stop);
      if (request.signal.aborted) return reject(request.signal.reason);
      if (timedOut) return reject(new Error('Claude Code 超时，已停止本次执行'));
      if (oversized) return reject(new Error('Runtime 输出超过上限'));
      if (spawnedError) return reject(new Error('无法启动 Claude Code，请检查本机安装'));
      const parsed = responseSchema.safeParse(result);
      if (code !== 0 || !parsed.success || session !== request.nativeId) {
        if (terminalReason === 'error_max_turns') return reject(new Error('Claude Code 达到轮数上限，未返回符合结构的结果'));
        return reject(new Error(request.resume
          ? '原生会话续接失败。可保留历史并选择开启新上下文后重试。'
          : 'Claude Code 未返回有效的结构化结果，请检查本机登录和 Runtime 状态。'));
      }
      const base = {
        summary: parsed.data.summary, edits: 'edits' in parsed.data ? parsed.data.edits as Edit[] : [],
        nativeId: request.nativeId,
      };
      if (request.teamReview) {
        const review = parsed.data as unknown as { verdict: 'approved' | 'changes_requested'; feedback: string };
        resolve({ ...base, review: { verdict: review.verdict, feedback: review.feedback } });
      } else resolve(base);
    });
    request.signal.addEventListener('abort', stop, { once: true });
    if (request.signal.aborted) stop();
    child.stdin.end(request.prompt);
  });
}
