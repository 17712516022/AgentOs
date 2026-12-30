import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { WebSocket } from 'ws';

const help = `pnpm --silent agentos:v2 [--port 8765] [--token-file FILE] COMMAND

  status | runtimes | channels
  project list | project add PATH [--name NAME]
  run --project ID --title TITLE --prompt TEXT --file PATH [--file PATH]
      [--runtime claude|codex] [--session ID] [--acceptance TEXT] [--plan] [--approval]
      [--depends-on TASK_ID]
  task list | task show ID | task accept ID | task stop ID
  task rework ID --prompt TEXT [--fresh]
  approval list | approval approve ID DIGEST | approval reject ID DIGEST
  schedule list | schedule pause ID | schedule resume ID | schedule run ID
  events [--after SEQ] [--project ID] [--follow]
  topic list | topic candidates
  topic bind --channel ID --chat ID --thread ID --actor ID --task ID
             [--anchor ID --notify] [--legacy-record ID]
  topic unbind --channel ID --chat ID --thread ID

设置 AGENTOS_TOKEN 或使用 --token-file。提交可通过 --idempotency-key 安全重试。`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, port: { type: 'string' }, 'token-file': { type: 'string' },
      title: { type: 'string' }, prompt: { type: 'string' }, acceptance: { type: 'string' }, name: { type: 'string' },
      file: { type: 'string', multiple: true }, runtime: { type: 'string' }, session: { type: 'string' }, project: { type: 'string' },
      'idempotency-key': { type: 'string' }, after: { type: 'string' }, follow: { type: 'boolean' },
      plan: { type: 'boolean' }, approval: { type: 'boolean' }, fresh: { type: 'boolean' },
      channel: { type: 'string' }, chat: { type: 'string' }, thread: { type: 'string' }, actor: { type: 'string' },
      task: { type: 'string' }, anchor: { type: 'string' }, notify: { type: 'boolean' }, 'legacy-record': { type: 'string' },
      'depends-on': { type: 'string', multiple: true },
    },
  });
  if (values.help || !positionals.length) { console.log(help); return; }
  const [command, operation, id, digest] = positionals;
  const port = Number(values.port ?? 8765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的端口');
  const origin = 'http://127.0.0.1:' + port;
  const token = (values['token-file'] ? await readFile(values['token-file'], 'utf8') : process.env.AGENTOS_TOKEN)?.trim();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const key = values['idempotency-key'] ?? randomUUID();
  const print = (value: unknown) => console.log(JSON.stringify(value));
  const required = (value: string | undefined, name: string) => {
    if (!value) throw new Error('缺少 ' + name);
    return value;
  };
  const resource = (value?: string) => encodeURIComponent(required(value, '记录 ID'));
  async function api(path: string, body?: unknown, writeKey?: string) {
    const response = await fetch(origin + '/api/v1' + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(writeKey ? { 'Idempotency-Key': writeKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'HTTP ' + response.status);
    return result;
  }
  switch (command) {
    case 'status': return print(await api(token ? '/overview' : '/health'));
    case 'runtimes': return print(await api('/runtimes'));
    case 'channels': return print(await api('/channels'));
    case 'project':
      if (operation === 'list') return print((await api('/overview')).projects);
      if (operation === 'add') return print(await api('/projects', { path: required(id, '仓库路径'), name: values.name }));
      break;
    case 'run':
      if (!values.file?.length) throw new Error('至少需要一个 --file');
      return print(await api('/tasks', { projectId: required(values.project, '--project'), title: required(values.title, '--title'),
        description: required(values.prompt, '--prompt'), paths: values.file, acceptance: values.acceptance,
        sessionId: values.session, runtimeId: values.runtime, requirePlan: values.plan, requireApproval: values.approval,
        ...(values['depends-on']?.length ? { dependsOn: values['depends-on'] } : {}) }, key));
    case 'task': {
      if (operation === 'list') return print((await api('/overview')).tasks);
      const path = '/tasks/' + resource(id);
      if (operation === 'show') return print(await api(path));
      if (['accept', 'stop', 'rework'].includes(operation)) {
        const { task } = await api(path);
        return print(await api(path, { command: operation, version: task.version,
          feedback: operation === 'rework' ? required(values.prompt, '--prompt') : undefined, fresh: values.fresh }));
      }
      break;
    }
    case 'approval':
      if (operation === 'list') {
        const overview = await api('/overview') as { tasks: { id: string; state: string }[] };
        const pending = overview.tasks.filter(({ state }) => state === 'waiting_approval');
        return print(await Promise.all(pending.map(async ({ id }) => ({ taskId: id, approval: (await api('/tasks/' + id)).approval }))));
      }
      if (operation === 'approve' || operation === 'reject') {
        return print(await api('/approvals/' + resource(id), { decision: operation, digest: required(digest, '审批摘要') }));
      }
      break;
    case 'schedule':
      if (operation === 'list') return print(await api('/schedules'));
      if (['pause', 'resume', 'run'].includes(operation)) {
        return print(await api('/schedules/' + resource(id), { command: operation }, key));
      }
      break;
    case 'topic': {
      if (operation === 'list') return print(await api('/topics'));
      if (operation === 'candidates') return print(await api('/topics/candidates'));
      const scope = { channel: required(values.channel, '--channel'), chatId: required(values.chat, '--chat'),
        threadId: required(values.thread, '--thread') };
      if (operation === 'unbind') return print(await api('/topics/unbind', scope));
      if (operation === 'bind') return print(await api('/topics', {
        ...scope, actorId: required(values.actor, '--actor'), taskId: required(values.task, '--task'),
        anchorMessageId: values.anchor, notify: values.notify, legacyRecordId: values['legacy-record'],
      }));
      break;
    }
    case 'events': {
      const query = new URLSearchParams();
      const after = values.after === undefined ? undefined : Number(values.after);
      if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new Error('游标无效');
      if (after !== undefined) query.set('after', String(after));
      if (values.project) query.set('project', values.project);
      if (!values.follow) return print(await api('/events?' + query));
      required(token, '本机访问码');
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/v1/ws', { headers, handshakeTimeout: 8000 });
        let stopping = false;
        let cursor = after;
        let resync = false;
        const close = () => { stopping = true; ws.close(); };
        process.once('SIGINT', close);
        process.once('SIGTERM', close);
        ws.on('open', () => ws.send(JSON.stringify({ op: 'subscribe', after, projects: values.project ? [values.project] : [] })));
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString());
          if (frame.type === 'events' || (frame.type === 'snapshot' && cursor === undefined)) cursor = frame.cursor;
          if (frame.type === 'resync_required') resync = true;
          print(frame);
        });
        ws.on('error', (error) => { if (!stopping) reject(error); });
        ws.on('close', () => {
          process.removeListener('SIGINT', close);
          process.removeListener('SIGTERM', close);
          if (stopping) resolve();
          else if (resync) reject(new Error('游标需重新同步，请执行 status 并使用当前 cursor'));
          else reject(new Error('事件流已断开' + (cursor === undefined ? '' : '，可使用 --after ' + cursor + ' 恢复')));
        });
      });
      return;
    }
    default: break;
  }
  throw new Error('未知命令，使用 --help 查看用法');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
