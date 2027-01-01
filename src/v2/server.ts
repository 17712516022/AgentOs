import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { agentRoles } from './agents.js';
import type { AuditOperation } from './audit.js';
import type { Backups } from './backups.js';
import { ScheduleRuleSchema } from '../core/schedule.js';
import { feishuCreate, feishuInstanceId, feishuUpdate, type FeishuChannels } from './feishu-channels.js';
import { LegacyCreate, LegacyManage, LegacyPatch, type LegacySchedules } from './legacy-api.js';
import type { Topics } from './topic.js';
import { realtime } from './realtime.js';
import { CoreError, type Workbench } from './core.js';
import { mcpToolSchemas } from './mcp.js';
import { maxAgentSkills, skillBlob, skillName, skillSources } from './skills.js';
import { workflowGraphSchema } from './workflows.js';

const MAX_BODY = 48 * 1024;
const id = z.uuid();
const taskFields = z.object({
  projectId: id, title: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(8_000),
  paths: z.array(z.string().trim().min(1).max(240)).min(1).max(12),
  acceptance: z.string().trim().max(4_000).default(''),
  requireApproval: z.boolean().optional(),
  runtimeId: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  dependsOn: z.array(id).max(12).optional(),
}).strict();
const topicScope = z.object({
  channel: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  chatId: z.string().trim().min(1).max(160), threadId: z.string().trim().min(1).max(160),
}).strict();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const legacyRecordId = z.string().regex(/^legacy_[a-f0-9]{64}$/);
const skillRef = z.object({ name: z.string().regex(skillName), source: z.enum(skillSources), blob: z.string().regex(skillBlob) }).strict();
const agentSettings = z.object({
  name: z.string().trim().min(1).max(80), runtimeId: z.string().regex(/^[a-z0-9-]{1,32}$/),
  instructions: z.string().trim().max(3000), requireApproval: z.boolean(), enabled: z.boolean(),
  skills: z.array(skillRef).max(maxAgentSkills).optional(),
}).strict();
const positiveVersion = z.number().int().positive();
const agentRef = z.object({ id, version: positiveVersion }).strict().optional();
const teamMemberSelection = z.object({
  product: z.union([id, z.array(id).min(1).max(12)]),
  developer: z.union([id, z.array(id).min(1).max(12)]),
  reviewer: z.union([id, z.array(id).min(1).max(12)]),
}).strict();
const Input = {
  empty: z.object({}).strict(),
  backup: z.object({ id: z.string().regex(/^\d{13}-[a-f0-9-]{36}$/) }).strict(),
  topicUnbind: topicScope.extend({ expectedRevision: revision.optional() }),
  topic: topicScope.extend({
    actorId: z.string().trim().min(1).max(160), taskId: id,
    anchorMessageId: z.string().trim().min(1).max(160).optional(),
    expectedRevision: revision.nullable().optional(), notify: z.boolean().optional(), legacyRecordId: legacyRecordId.optional(),
  }),
  token: z.object({ token: z.string().max(128) }).strict(),
  project: z.object({ path: z.string().trim().min(1).max(4096), name: z.string().trim().max(80).optional() }).strict(),
  projectRename: z.object({ version: z.number().int().positive(), name: z.string().trim().min(1).max(80) }).strict(),
  memory: z.object({
    projectId: id, title: z.string().trim().min(1).max(120), content: z.string().trim().min(1).max(4_000),
  }).strict(),
  memoryAction: z.object({ command: z.literal('delete'), version: positiveVersion }).strict(),
  mcpTool: z.discriminatedUnion('name', [
    z.object({ name: z.literal('search_memories'), arguments: mcpToolSchemas.search_memories }).strict(),
    z.object({ name: z.literal('list_project_tasks'), arguments: mcpToolSchemas.list_project_tasks }).strict(),
  ]),
  workflow: z.object({
    projectId: id, name: z.string().trim().min(1).max(80), graph: workflowGraphSchema,
  }).strict(),
  workflowVersion: z.object({ graph: workflowGraphSchema }).strict(),
  workflowPublish: z.object({ versionNo: z.number().int().positive() }).strict(),
  workflowAction: z.object({
    command: z.enum(['approve', 'reject']), nodeKey: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  }).strict(),
  idea: z.object({
    body: z.string().trim().min(1).max(4_000), projectId: id.optional(),
  }).strict(),
  deviceCode: z.object({ ttlSeconds: z.number().int().min(60).max(900).optional() }).strict(),
  devicePair: z.object({
    code: z.string().trim().min(1).max(32), name: z.string().trim().min(1).max(80),
    kind: z.enum(['stackchan', 'remote', 'simulator']), firmware: z.string().trim().min(1).max(80),
    capabilities: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
  }).strict(),
  deviceClaim: z.object({ deviceId: id, claimSecret: z.string().min(16).max(256) }).strict(),
  deviceAction: z.object({ command: z.enum(['confirm', 'revoke']) }).strict(),
  briefingSave: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict(),
  briefingSchedule: z.object({
    enabled: z.boolean(), timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  }).strict(),
  agent: agentSettings.extend({ projectId: id, role: z.enum(agentRoles).default('developer') }),
  legacyAgent: agentSettings.extend({ projectId: id, role: z.enum(agentRoles), legacyRecordId }),
  agentUpdate: agentSettings.extend({ version: positiveVersion }),
  task: taskFields.extend({ sessionId: id.optional(), requirePlan: z.boolean().optional(), agent: agentRef }),
  plan: z.discriminatedUnion('command', [
    z.object({ command: z.literal('save'), version: z.number().int().positive(),
      questions: z.string().trim().max(2_000).default(''), spec: z.string().trim().min(1).max(6_000),
      tickets: z.string().trim().min(1).max(6_000) }).strict(),
    z.object({ command: z.literal('confirm'), version: z.number().int().positive(), revision: z.number().int().positive() }).strict(),
    z.object({ command: z.literal('generate'), version: positiveVersion, agent: agentRef }).strict(),
  ]),
  review: z.object({ runId: id, agent: agentRef }).strict(),
  approval: z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), decision: z.enum(['approve','reject']) }).strict(),
  schedule: z.object({ task: taskFields.extend({ agent: agentRef }), rule: ScheduleRuleSchema }).strict(),
  scheduleAction: z.discriminatedUnion('command', [
    z.object({ command: z.enum(['pause','resume','run']) }).strict(),
    z.object({ command: z.literal('updateAgent'), expectedVersion: positiveVersion, version: positiveVersion }).strict(),
  ]),
  action: z.object({
    command: z.enum(['accept', 'stop', 'rework', 'archive', 'unarchive']), version: z.number().int().positive(),
    feedback: z.string().trim().max(8_000).optional(), fresh: z.boolean().optional(),
  }).strict(),
  team: z.object({
    projectId: id, name: z.string().trim().min(1).max(80), enabled: z.boolean().default(true),
    maxReviewRounds: z.number().int().min(1).max(10).default(2),
    autoRework: z.boolean().default(true), requirePlanConfirmation: z.boolean().default(true),
    leaderAgentId: id.nullable().optional(), members: teamMemberSelection,
  }).strict(),
  teamUpdate: z.object({
    version: positiveVersion, name: z.string().trim().min(1).max(80), enabled: z.boolean(),
    maxReviewRounds: z.number().int().min(1).max(10).default(2),
    autoRework: z.boolean().default(true), requirePlanConfirmation: z.boolean().default(true),
    leaderAgentId: id.nullable().optional(), members: teamMemberSelection,
  }).strict(),
  teamRun: z.object({
    title: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(8_000),
    paths: z.array(z.string().trim().min(1).max(240)).min(1).max(12),
    acceptance: z.string().trim().max(4_000).default(''), requireApproval: z.boolean().optional(),
  }).strict(),
  teamRunAction: z.object({ command: z.enum(['pause', 'resume', 'stop', 'retry']) }).strict(),
};

function requestKey(request: IncomingMessage) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[\w-]{8,100}$/.test(key)) throw new CoreError(400, '缺少有效的提交编号');
  return key;
}

async function body<T>(request: IncomingMessage, check: z.ZodType<T>, legacy = false): Promise<T> {
  const contentType = request.headers['content-type']?.split(';')[0];
  if (contentType !== 'application/json' && !(legacy && contentType === undefined)) {
    throw new CoreError(415, '请求必须使用 JSON');
  }
  const bytes: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      request.resume();
      throw new CoreError(413, '请求内容过长');
    }
    bytes.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(bytes).toString('utf8')); }
  catch { throw new CoreError(400, '请求内容不是有效 JSON'); }
  const parsed = check.safeParse(value);
  if (!parsed.success) throw new CoreError(legacy ? 400 : 422, '请检查输入内容和长度');
  return parsed.data;
}

function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function equals(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string' || candidate.length > 128) return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function auditOperation(path: string): AuditOperation {
  if (path === '/api/schedules' || path.startsWith('/api/schedules/')) return 'legacy_schedules';
  if (path.startsWith('/api/v1/')) {
    const operation = path.split('/')[3];
    switch (operation) {
      case 'login': case 'projects': case 'tasks': case 'approvals': case 'schedules':
      case 'agents': case 'teams': case 'team-runs': case 'channels': case 'topics': case 'backups': case 'audit': case 'memories': case 'mcp':
      case 'workflows': case 'workflow-runs': case 'ideas':
        return operation === 'team-runs' ? 'teams' : operation === 'workflow-runs' ? 'workflows' : operation;
      case 'device': case 'devices': case 'device-pairing-codes':
        return 'devices';
    }
  }
  return 'workbench';
}

interface ListenOptions {
  topics?: Topics;
  backups?: Backups;
  feishu?: FeishuChannels;
  legacy?: { schedules: LegacySchedules; token: string };
  /** Called after an authenticated request asks the local Core to exit. */
  shutdown?: () => void | Promise<void>;
}

export async function listen(workbench: Workbench, port: number, options: ListenOptions = {}) {
  const token = randomBytes(32).toString('base64url');
  const session = randomBytes(32).toString('base64url');
  const staticFiles = new Map(await Promise.all([
    ['/', 'index.html', 'text/html'],
    ['/app.js', 'app.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'],
    ['/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'],
    ['/sw.js', 'sw.js', 'text/javascript'],
    ['/offline.html', 'offline.html', 'text/html'],
    ['/icons/favicon-32.png', 'icons/favicon-32.png', 'image/png'],
    ['/icons/apple-touch-icon.png', 'icons/apple-touch-icon.png', 'image/png'],
    ['/icons/icon-192.png', 'icons/icon-192.png', 'image/png'],
    ['/icons/icon-512.png', 'icons/icon-512.png', 'image/png'],
    ['/icons/icon-maskable-512.png', 'icons/icon-maskable-512.png', 'image/png'],
  ].map(async ([route, file, mime]) => [route, {
    mime,
    bytes: await readFile(new URL('./public/' + file, import.meta.url)).catch(() =>
      readFile(new URL('../../src/v2/public/' + file, import.meta.url))),
  }] as const)));
  let origin = '';
  let host = '';
  function authenticated(request: IncomingMessage) {
    const bearer = equals(request.headers.authorization?.replace(/^Bearer /, ''), token);
    const cookie = request.headers.cookie?.split(';').map((part) => part.trim())
      .find((part) => part.startsWith('agentos='))?.slice('agentos='.length);
    return bearer || equals(cookie, session);
  }
  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    const path = request.url?.split('?')[0] ?? '/';
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; connect-src 'self' ws://${host}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    try {
      if (request.headers.host !== host) throw new CoreError(403, '只能从本机工作台地址访问', 'invalid_host');
      const method = request.method;
      if (request.headers.origin && request.headers.origin !== origin) throw new CoreError(403, '请求来源不受信任', 'untrusted_origin');
      if (path === '/api/schedules' || path.startsWith('/api/schedules/')) {
        const legacy = options.legacy;
        if (!legacy) throw new CoreError(404, '接口不存在');
        if (!equals(request.headers['x-api-token'], legacy.token)) throw new CoreError(401, '未授权', 'legacy_auth_required');
        if (workbench.inspection && method !== 'GET') throw new CoreError(409, '恢复副本处于检查模式');
        const schedules = legacy.schedules;
        const optionalKey = request.headers['idempotency-key'] === undefined ? undefined : requestKey(request);
        const key = optionalKey ?? randomUUID();
        const endpoint = /^\/api\/schedules\/([0-9a-f-]+)(?:\/(runs|run))?$/.exec(path);
        if (method === 'GET' && path === '/api/schedules') send(response, 200, { schedules: schedules.list() });
        else if (method === 'POST' && path === '/api/schedules') {
          send(response, 201, { schedule: schedules.create(await body(request, LegacyCreate, true), key) });
        } else if (method === 'POST' && path === '/api/schedules/manage') {
          const { request: command, ...scope } = await body(request, LegacyManage, true);
          send(response, 200, schedules.manage(scope, command, key));
        } else if (endpoint && id.safeParse(endpoint[1]).success) {
          const [, scheduleId, sub] = endpoint;
          if (method === 'PATCH' && !sub) {
            send(response, 200, { schedule: schedules.change(scheduleId, (await body(request, LegacyPatch, true)).action, key) });
          } else if (method === 'DELETE' && !sub) send(response, 200, schedules.remove(scheduleId));
          else if (method === 'GET' && sub === 'runs') send(response, 200, { runs: schedules.history(scheduleId) });
          else if (method === 'POST' && sub === 'run') send(response, 200, { schedule: schedules.change(scheduleId, 'run', key) });
          else throw new CoreError(404, '接口不存在');
        } else throw new CoreError(404, '接口不存在');
        return;
      }
      if (method !== 'GET' && method !== 'POST') throw new CoreError(405, '请求方式不受支持');
      const file = method === 'GET' && staticFiles.get(path);
      if (file) {
        response.setHeader('Cache-Control', 'no-cache');
        response.writeHead(200, { 'Content-Type': file.mime +
          (file.mime.startsWith('text/') || file.mime.endsWith('json') ? '; charset=utf-8' : '') });
        response.end(file.bytes);
        return;
      }
      if (method === 'GET' && path === '/api/v1/health') {
        send(response, 200, { ready: true });
        return;
      }
      if (method === 'POST' && path === '/api/v1/mcp/tool') {
        const toolToken = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
        const tool = await body(request, Input.mcpTool);
        send(response, 200, { result: workbench.mcpTool(toolToken, tool.name, tool.arguments) });
        return;
      }
      if (path.startsWith('/api/v1/device/')) {
        const remote = request.socket.remoteAddress;
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '')) {
          throw new CoreError(403, '设备接口只能从本机回环地址访问');
        }
        if (method === 'POST' && path === '/api/v1/device/pair') {
          send(response, 201, workbench.pairDevice(await body(request, Input.devicePair)));
          return;
        }
        if (method === 'POST' && path === '/api/v1/device/claim') {
          const { deviceId, claimSecret } = await body(request, Input.deviceClaim);
          send(response, 200, workbench.claimDevice(deviceId, claimSecret));
          return;
        }
        if (method === 'GET' && path === '/api/v1/device/state') {
          const query = new URL(request.url ?? '/', origin).searchParams;
          const project = query.get('project');
          if ([...query.keys()].some((key) => key !== 'project') ||
              (project !== null && !id.safeParse(project).success)) throw new CoreError(422, '设备状态筛选无效');
          const authorization = request.headers.authorization;
          const deviceToken = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
          send(response, 200, workbench.deviceSnapshot(deviceToken, project));
          return;
        }
        throw new CoreError(404, '接口不存在');
      }
      const bearer = equals(request.headers.authorization?.replace(/^Bearer /, ''), token);
      if (method === 'POST' && !bearer && request.headers.origin !== origin) throw new CoreError(403, '请求来源不受信任', 'untrusted_origin');
      if (path === '/api/v1/login' && method === 'POST') {
        const input = await body(request, Input.token);
        if (!equals(input.token, token)) throw new CoreError(401, '本机访问码不正确', 'invalid_access_code');
        response.setHeader('Set-Cookie', `agentos=${session}; Path=/; HttpOnly; SameSite=Strict`);
        send(response, 200, { authenticated: true });
        return;
      }
      if (!authenticated(request)) throw new CoreError(401, '请使用启动终端中的本机访问链接', 'owner_auth_required');
      if (workbench.inspection && method !== 'GET' && path !== '/api/v1/backups' && path !== '/api/v1/backups/restore' && path !== '/api/v1/shutdown') {
        throw new CoreError(409, '恢复副本处于检查模式，请核对后显式接管');
      }
      if (method === 'POST' && path === '/api/v1/shutdown') {
        const shutdown = options.shutdown;
        if (!shutdown) throw new CoreError(404, '接口不存在');
        send(response, 200, { closing: true });
        setImmediate(() => { void Promise.resolve().then(shutdown).catch(() => {}); });
      } else if (method === 'GET' && path === '/api/v1/overview') {
        send(response, 200, workbench.overview());
      } else if (method === 'GET' && path === '/api/v1/decisions') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const project = query.get('project');
        const kind = query.get('kind');
        const offset = Number(query.get('offset') ?? 0);
        if ((project !== null && !id.safeParse(project).success) ||
            (kind !== null && !['plan', 'approval', 'review'].includes(kind)) ||
            !Number.isSafeInteger(offset) || offset < 0) throw new CoreError(422, '决策筛选或分页参数无效');
        send(response, 200, workbench.decisions(project, kind, offset));
      } else if (method === 'GET' && path === '/api/v1/outcomes') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const project = query.get('project');
        const state = query.get('state');
        const archived = query.get('archived');
        const offset = Number(query.get('offset') ?? 0);
        if ([...query.keys()].some((key) => !['project', 'state', 'archived', 'offset'].includes(key)) ||
            (project !== null && !id.safeParse(project).success) ||
            (state !== null && !['review_required', 'completed'].includes(state)) ||
            (archived !== null && !['true', 'false'].includes(archived)) ||
            !Number.isSafeInteger(offset) || offset < 0) throw new CoreError(422, '成果筛选或分页参数无效');
        send(response, 200, workbench.outcomes(project, state as 'review_required' | 'completed' | null,
          archived === null ? null : archived === 'true', offset));
      } else if (method === 'GET' && path === '/api/v1/office') {
        send(response, 200, workbench.office());
      } else if (method === 'GET' && path === '/api/v1/ideas') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const project = query.get('project');
        if ([...query.keys()].some((key) => key !== 'project') ||
            (project !== null && !id.safeParse(project).success)) throw new CoreError(422, '创意筛选无效');
        send(response, 200, { ideas: workbench.listIdeas(project) });
      } else if (method === 'POST' && path === '/api/v1/ideas') {
        const input = await body(request, Input.idea);
        send(response, 201, workbench.createIdea(input.body, input.projectId));
      } else if (method === 'POST' && /^\/api\/v1\/ideas\/[0-9a-f-]+\/convert$/.test(path)) {
        const ideaId = path.slice('/api/v1/ideas/'.length, -'/convert'.length);
        if (!id.safeParse(ideaId).success) throw new CoreError(404, '创意不存在');
        const input = await body(request, Input.task);
        const result = workbench.convertIdea(ideaId, input);
        send(response, result.alreadyConverted ? 200 : 201, result);
      } else if (method === 'GET' && path === '/api/v1/briefing') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        if ([...query.keys()].some((key) => key !== 'date')) throw new CoreError(422, '简报筛选无效');
        const date = query.get('date');
        if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new CoreError(422, '简报日期格式应为 YYYY-MM-DD');
        send(response, 200, workbench.briefing(date ?? undefined));
      } else if (method === 'GET' && path === '/api/v1/briefing/schedule') {
        send(response, 200, workbench.briefingSchedule());
      } else if (method === 'POST' && path === '/api/v1/briefing/schedule') {
        const input = await body(request, Input.briefingSchedule);
        send(response, 200, workbench.setBriefingSchedule(input.enabled, input.timeOfDay));
      } else if (method === 'GET' && path === '/api/v1/briefings') {
        send(response, 200, { briefings: workbench.listBriefings() });
      } else if (method === 'POST' && path === '/api/v1/briefings') {
        const input = await body(request, Input.briefingSave);
        send(response, 201, workbench.saveBriefing(input.date));
      } else if (method === 'GET' && path.startsWith('/api/v1/briefings/')) {
        const date = path.slice('/api/v1/briefings/'.length);
        send(response, 200, workbench.getBriefing(date));
      } else if (method === 'POST' && path === '/api/v1/device-pairing-codes') {
        const input = await body(request, Input.deviceCode);
        send(response, 201, workbench.createDevicePairingCode(input.ttlSeconds));
      } else if (method === 'GET' && path === '/api/v1/devices') {
        send(response, 200, { devices: workbench.listDevices() });
      } else if (method === 'POST' && /^\/api\/v1\/devices\/[0-9a-f-]+$/.test(path)) {
        const deviceId = path.slice('/api/v1/devices/'.length);
        if (!id.safeParse(deviceId).success) throw new CoreError(404, '设备不存在');
        const action = await body(request, Input.deviceAction);
        send(response, 200, workbench.deviceAction(deviceId, action.command));
      } else if (method === 'GET' && path === '/api/v1/audit') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const limit = Number(query.get('limit') ?? 25);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new CoreError(422, '审计条数须为 1 到 100');
        send(response, 200, { entries: workbench.audit.list(limit) });
      } else if (method === 'GET' && path === '/api/v1/memories') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const projectId = query.get('project');
        if (query.size !== 1 || !projectId || !id.safeParse(projectId).success) throw new CoreError(422, '项目筛选无效');
        send(response, 200, { memories: workbench.listMemories(projectId) });
      } else if (method === 'POST' && path === '/api/v1/memories') {
        send(response, 201, workbench.createMemory(await body(request, Input.memory)));
      } else if (method === 'POST' && path.startsWith('/api/v1/memories/')) {
        const memoryId = path.slice('/api/v1/memories/'.length);
        if (!id.safeParse(memoryId).success) throw new CoreError(404, '找不到记忆');
        const action = await body(request, Input.memoryAction);
        send(response, 200, workbench.deleteMemory(memoryId, action.version));
      } else if (method === 'GET' && path === '/api/v1/channels') {
        send(response, 200, { web: true, feishu: options.feishu?.status() ?? { enabled: false, instances: [] } });
      } else if (options.feishu && method === 'POST' && path === '/api/v1/channels/feishu') {
        const { id: channel, ...settings } = await body(request, feishuCreate);
        send(response, 201, options.feishu.create(channel, settings));
      } else if (options.feishu && method === 'POST' && path.startsWith('/api/v1/channels/feishu/')) {
        const channel = feishuInstanceId.safeParse(path.slice('/api/v1/channels/feishu/'.length));
        if (!channel.success) throw new CoreError(404, '找不到飞书实例');
        const { version, ...settings } = await body(request, feishuUpdate);
        send(response, 200, options.feishu.update(channel.data, version, settings));
      } else if (options.backups && method === 'GET' && path === '/api/v1/backups') {
        send(response, 200, await options.backups.list());
      } else if (options.backups && method === 'POST' && path === '/api/v1/backups') {
        await body(request, Input.empty);
        send(response, 201, await options.backups.create());
      } else if (options.backups && method === 'POST' && path === '/api/v1/backups/restore') {
        const { id: snapshotId } = await body(request, Input.backup);
        send(response, 201, await options.backups.restore(snapshotId));
      } else if (options.topics && method === 'GET' && path === '/api/v1/topics') {
        send(response, 200, { topics: options.topics.list() });
      } else if (options.topics && method === 'GET' && path === '/api/v1/topics/candidates') {
        send(response, 200, { candidates: options.topics.candidates() });
      } else if (options.topics && method === 'POST' && path === '/api/v1/topics') {
        send(response, 200, options.topics.bind(await body(request, Input.topic)));
      } else if (options.topics && method === 'POST' && path === '/api/v1/topics/unbind') {
        const { channel, chatId, threadId, expectedRevision } = await body(request, Input.topicUnbind);
        send(response, 200, options.topics.unbind(channel, chatId, threadId, expectedRevision));
      } else if (method === 'GET' && path === '/api/v1/events') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const cursor = Number(query.get('after') ?? 0);
        const limit = Number(query.get('limit') ?? 100);
        const projects = query.getAll('project');
        if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200 ||
          projects.length > 100 || projects.some((project) => !id.safeParse(project).success)) {
          throw new CoreError(422, '事件游标、项目或分页参数无效');
        }
        send(response, 200, workbench.events(cursor, limit, projects));
      } else if (method === 'GET' && path === '/api/v1/workflows') {
        const projectId = new URL(request.url ?? '/', origin).searchParams.get('project');
        if (projectId !== null && !id.safeParse(projectId).success) throw new CoreError(422, '项目 ID 无效');
        send(response, 200, { workflows: workbench.listWorkflows(projectId) });
      } else if (method === 'POST' && path === '/api/v1/workflows') {
        const input = await body(request, Input.workflow);
        send(response, 201, workbench.createWorkflow(input.projectId, input.name, input.graph));
      } else if (method === 'GET' && path === '/api/v1/workflow-runs') {
        const query = new URL(request.url ?? '/', origin).searchParams;
        const projectId = query.get('project');
        const workflowId = query.get('workflow');
        if ([...query.keys()].some((key) => !['project', 'workflow'].includes(key)) ||
          (projectId !== null && !id.safeParse(projectId).success) ||
          (workflowId !== null && !id.safeParse(workflowId).success)) throw new CoreError(422, '工作流运行筛选无效');
        send(response, 200, { runs: workbench.workflowRuns(projectId, workflowId) });
      } else if (method === 'GET' && path.startsWith('/api/v1/workflow-runs/')) {
        const runId = path.slice('/api/v1/workflow-runs/'.length);
        if (!id.safeParse(runId).success) throw new CoreError(404, '找不到工作流运行');
        send(response, 200, workbench.workflowRunDetail(runId));
      } else if (method === 'POST' && path.startsWith('/api/v1/workflow-runs/')) {
        const runId = path.slice('/api/v1/workflow-runs/'.length);
        if (!id.safeParse(runId).success) throw new CoreError(404, '找不到工作流运行');
        const action = await body(request, Input.workflowAction);
        send(response, 200, workbench.workflowNodeAction(runId, action.nodeKey, action.command));
      } else if (path.startsWith('/api/v1/workflows/')) {
        const match = /^\/api\/v1\/workflows\/([0-9a-f-]+)(?:\/(versions|publish|run))?$/.exec(path);
        if (!match || !id.safeParse(match[1]).success) throw new CoreError(404, '页面不存在');
        const workflowId = match[1];
        const sub = match[2];
        if (method === 'GET' && !sub) {
          send(response, 200, workbench.workflowDetail(workflowId));
        } else if (method === 'POST' && sub === 'versions') {
          const input = await body(request, Input.workflowVersion);
          send(response, 201, workbench.createWorkflowVersion(workflowId, input.graph));
        } else if (method === 'POST' && sub === 'publish') {
          const input = await body(request, Input.workflowPublish);
          send(response, 200, workbench.publishWorkflowVersion(workflowId, input.versionNo));
        } else if (method === 'POST' && sub === 'run') {
          const header = request.headers['idempotency-key'];
          if (header !== undefined && (typeof header !== 'string' || !/^[\w-]{8,100}$/.test(header))) {
            throw new CoreError(400, '缺少有效的提交编号');
          }
          const key = typeof header === 'string' ? header : randomUUID();
          send(response, 202, workbench.runWorkflow(workflowId, key));
        } else throw new CoreError(405, '请求方法不支持');
      } else if (method === 'GET' && path === '/api/v1/runtimes') {
        send(response, 200, { runtimes: workbench.info().runtimes });
      } else if (method === 'GET' && path === '/api/v1/teams') {
        const projectId = new URL(request.url ?? '/', origin).searchParams.get('project');
        if (projectId !== null && !id.safeParse(projectId).success) throw new CoreError(422, '项目 ID 无效');
        send(response, 200, { teams: workbench.listTeams(projectId ?? undefined) });
      } else if (method === 'POST' && path === '/api/v1/teams') {
        send(response, 201, workbench.createTeam(await body(request, Input.team)));
      } else if (method === 'GET' && path === '/api/v1/team-runs') {
        send(response, 200, { runs: workbench.listTeamRuns() });
      } else if (method === 'POST' && path.startsWith('/api/v1/team-runs/')) {
        const teamRunId = path.slice('/api/v1/team-runs/'.length);
        if (!id.safeParse(teamRunId).success) throw new CoreError(404, '找不到团队运行');
        const action = await body(request, Input.teamRunAction);
        send(response, 200, workbench.teamRunAction(teamRunId, action.command));
      } else if (method === 'POST' && path === '/api/v1/projects') {
        const { path: directory, name } = await body(request, Input.project);
        send(response, 201, await workbench.register(directory, name));
      } else if (path === '/api/v1/agents/legacy-bots') {
        if (method === 'GET') {
          const query = new URL(request.url ?? '/', origin).searchParams;
          if (!query.size) send(response, 200, { bots: workbench.legacyBotCandidates() });
          else {
            const record = legacyRecordId.safeParse(query.get('id'));
            if (!record.success || query.size !== 1) throw new CoreError(422, '旧 Bot 引用无效');
            send(response, 200, { bot: workbench.previewLegacyBot(record.data) });
          }
        } else {
          const { projectId, role, skills, legacyRecordId, ...settings } = await body(request, Input.legacyAgent);
          const result = await workbench.createAgent(projectId, settings, role, skills, legacyRecordId);
          send(response, 'duplicate' in result ? 200 : 201, result);
        }
      } else if (path === '/api/v1/agents') {
        if (method === 'GET') {
          const projectId = new URL(request.url ?? '/', origin).searchParams.get('project');
          if (projectId !== null && !id.safeParse(projectId).success) throw new CoreError(422, '项目 ID 无效');
          send(response, 200, { agents: workbench.listAgents(projectId ?? undefined) });
        } else {
          const { projectId, role, skills, ...settings } = await body(request, Input.agent);
          send(response, 201, await workbench.createAgent(projectId, settings, role, skills));
        }
      } else if (method === 'POST' && path === '/api/v1/tasks') {
        const fields = await body(request, Input.task);
        send(response, 202, workbench.create(fields, requestKey(request)));
      } else if (method === 'GET' && path.startsWith('/api/v1/tasks/') && path.endsWith('/patch')) {
        const match = /^\/api\/v1\/tasks\/([0-9a-f-]+)\/runs\/([0-9a-f-]+)\/patch$/.exec(path);
        if (!match || !id.safeParse(match[1]).success || !id.safeParse(match[2]).success) throw new CoreError(404, '找不到文件补丁');
        const patch = workbench.runPatch(match[1], match[2]);
        if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(patch.revision)) response.setHeader('X-AgentOS-Base-Commit', patch.revision);
        response.writeHead(200, {
          'Content-Type': 'text/x-diff; charset=utf-8',
          'Content-Disposition': 'attachment; filename="' + patch.filename + '"',
          'X-AgentOS-Patch-Strip': '2',
        });
        response.end(patch.content);
      } else if (path === '/api/v1/schedules') {
        if (method === 'GET') send(response, 200, workbench.schedules());
        else {
          const input = await body(request, Input.schedule);
          send(response, 201, workbench.createSchedule(input.task, input.rule, requestKey(request)));
        }
      } else {
        const endpoint = /^\/api\/v1\/(projects|agents|tasks|approvals|schedules|teams)\/([0-9a-f-]+)(?:\/(plan|review|skills|files|runs))?$/.exec(path);
        if (!endpoint || !id.safeParse(endpoint[2]).success) throw new CoreError(404, '页面不存在');
        const [, collection, key, sub] = endpoint;
        if (method === 'POST' && collection === 'projects' && !sub) {
          const { version, name } = await body(request, Input.projectRename);
          send(response, 200, workbench.renameProject(key, version, name));
        } else if (method === 'GET' && collection === 'projects' && sub === 'files') {
          const query = new URL(request.url ?? '/', origin).searchParams;
          const directory = query.get('directory') ?? '';
          const offset = Number(query.get('offset') ?? 0);
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000 || offset % 100 !== 0) {
            throw new CoreError(422, '文件目录分页参数无效');
          }
          send(response, 200, await workbench.listProjectFiles(key, directory, offset));
        } else if (method === 'GET' && collection === 'projects' && sub === 'skills') {
          const query = new URL(request.url ?? '/', origin).searchParams;
          if (!query.size) send(response, 200, { skills: await workbench.listProjectSkills(key) });
          else {
            const ref = skillRef.safeParse(Object.fromEntries(query));
            if (!ref.success || query.size !== 3) throw new CoreError(422, 'Skill 引用无效');
            send(response, 200, { skill: await workbench.previewProjectSkill(key, ref.data) });
          }
        } else if (method === 'POST' && collection === 'agents' && !sub) {
          const { version, skills, ...settings } = await body(request, Input.agentUpdate);
          send(response, 200, await workbench.updateAgent(key, version, settings, skills));
        } else if (collection === 'tasks' && !sub) {
          if (method === 'GET') send(response, 200, workbench.detail(key));
          else {
            const action = await body(request, Input.action);
            send(response, 200, workbench.action(key, action.command, action.version, action.feedback, action.fresh));
          }
        } else if (method === 'POST' && collection === 'tasks' && sub === 'plan') {
          const action = await body(request, Input.plan);
          if (action.command === 'generate') send(response, 202, workbench.generatePlan(key, action.version, action.agent));
          else send(response, 200, action.command === 'save'
            ? workbench.savePlan(key, action.version, action) : workbench.confirmPlan(key, action.version, action.revision));
        } else if (method === 'POST' && collection === 'tasks' && sub === 'review') {
          const { runId, agent } = await body(request, Input.review);
          send(response, 202, workbench.dispatchReview(key, runId, agent));
        } else if (method === 'POST' && collection === 'approvals' && !sub) {
          const approval = await body(request, Input.approval);
          send(response, 200, workbench.decideApproval(key, approval.digest, approval.decision));
        } else if (method === 'POST' && collection === 'schedules' && !sub) {
          const action = await body(request, Input.scheduleAction);
          send(response, 200, action.command === 'updateAgent'
            ? workbench.updateScheduleAgent(key, action.expectedVersion, action.version)
            : workbench.scheduleAction(key, action.command, requestKey(request)));
        } else if (method === 'GET' && collection === 'teams' && sub === 'runs') {
          send(response, 200, { runs: workbench.listTeamRuns(key) });
        } else if (method === 'POST' && collection === 'teams' && sub === 'runs') {
          const input = await body(request, Input.teamRun);
          send(response, 202, workbench.createTeamRun(key, input, requestKey(request)));
        } else if (method === 'POST' && collection === 'teams' && !sub) {
          const { version, ...settings } = await body(request, Input.teamUpdate);
          send(response, 200, workbench.updateTeam(key, version, settings));
        } else throw new CoreError(404, '页面不存在');
      }
    } catch (error) {
      if (error instanceof CoreError && error.denial) {
        workbench.audit.denied('http', auditOperation(path), error.denial, { requestId });
      }
      if (response.headersSent || response.destroyed) return;
      if (error instanceof CoreError) send(response, error.status, { error: error.message });
      else {
        console.error(error);
        send(response, 500, { error: '工作台暂时无法处理请求' });
      }
    }
  });
  server.requestTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法确定工作台地址');
  host = '127.0.0.1:' + address.port;
  origin = 'http://' + host;
  const closeRealtime = realtime(server, workbench, (request) => {
    const denial = request.headers.host !== host ? 'invalid_host'
      : request.headers.origin && request.headers.origin !== origin ? 'untrusted_origin'
      : !authenticated(request) ? 'owner_auth_required' : undefined;
    if (!denial) return true;
    workbench.audit.denied('websocket', 'subscribe', denial);
    return false;
  });
  workbench.setMcpEndpoint(origin);
  workbench.start();
  return { origin, token, server, closeRealtime };
}
