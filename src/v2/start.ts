import { rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { openStorage } from '../storage/database.js';
import { Backups } from './backups.js';
import { Workbench } from './core.js';
import { detectCodex } from './codex.js';
import { detectDeepSeek } from './deepseek.js';
import { startMaintenance } from './maintenance.js';
import { detectClaude } from './runtime.js';
import { listen } from './server.js';
import { startFeishu, type FeishuChannels } from './feishu-channels.js';
import { LegacySchedules } from './legacy-api.js';
import { Topics } from './topic.js';
import { realpath } from './workspace.js';

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function routingEnv(): 'priority' | 'load' {
  const value = (process.env.AGENTOS_RUNTIME_ROUTING ?? 'priority').trim();
  if (value === 'priority' || value === 'load') return value;
  throw new Error('AGENTOS_RUNTIME_ROUTING 只能是 priority 或 load');
}

function runtimePriorityEnv(): string[] {
  return (process.env.AGENTOS_RUNTIME_PRIORITY ?? '').split(',')
    .map((id) => id.trim()).filter(Boolean);
}

async function main() {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' }, 'env-file': { type: 'string' }, 'activate-restored': { type: 'boolean' }, allow: { type: 'string', multiple: true }, port: { type: 'string' }, 'max-concurrent-runs': { type: 'string' },
      model: { type: 'string' }, 'codex-model': { type: 'string' }, 'codex-transport': { type: 'string' }, 'deepseek-model': { type: 'string' }, 'feishu-config': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('pnpm start:v2 --allow /path/to/repos [--allow /another/root] [--data-dir /path/to/data] [--port 8765] [--max-concurrent-runs 1-5] [--env-file /path/to/.env] [--activate-restored] [--model claude-model] [--codex-model model] [--codex-transport chatgpt-http] [--deepseek-model model] [--feishu-config /path/to/channels.json]');
    return;
  }
  const envFile = values['env-file'] ?? '.env';
  const envResult = loadEnv({ path: envFile, quiet: true });
  if (values['env-file'] && envResult.error) throw new Error('无法读取指定的环境文件', { cause: envResult.error });
  const dataDir = values['data-dir'] ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'agentos-v2')
    : join(homedir(), '.local', 'share', 'agentos-v2'));
  const port = Number(values.port ?? 8765);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的端口');
  const roots = await Promise.all((values.allow ?? []).map(async (root) => {
    const path = await realpath(root);
    if (!(await stat(path)).isDirectory()) throw new Error('授权位置必须是目录');
    return path;
  }));
  const concurrency = values['max-concurrent-runs'];
  if (concurrency !== undefined && !/^[1-5]$/.test(concurrency)) throw new Error('并发上限须为 1 到 5 的整数');
  const transport = values['codex-transport'];
  if (transport !== undefined && transport !== 'chatgpt-http') throw new Error('Codex 传输方式仅支持 chatgpt-http');
  const runtimes = [
    detectDeepSeek({ model: values['deepseek-model'], historyDir: join(dataDir, 'deepseek-history') }),
    ...(await Promise.all([
      detectClaude('claude', values.model), detectCodex('codex', values['codex-model'], transport),
    ])),
  ];
  const storage = openStorage(dataDir);
  let feishu: FeishuChannels | undefined;
  try {
    const workbench = new Workbench(storage, runtimes, [...new Set(roots)], Date.now, {
      activateRestored: values['activate-restored'], maxConcurrentRuns: concurrency === undefined ? undefined : Number(concurrency),
      runtimeRouting: routingEnv(), runtimePriority: runtimePriorityEnv(),
    });
    const topics = new Topics(storage, workbench);
    const legacyToken = process.env.AGENTOS_LEGACY_SCHEDULE_TOKEN;
    if (legacyToken && !/^[\x21-\x7e]{24,128}$/.test(legacyToken)) throw new Error('旧调度接口访问码必须为 24–128 个可见 ASCII 字符');
    feishu = await startFeishu(storage, topics, { file: values['feishu-config'], inspection: workbench.inspection });
    const { origin, token, server, closeRealtime } = await listen(workbench, port, {
      topics, backups: new Backups(storage), feishu,
      legacy: legacyToken ? { schedules: new LegacySchedules(storage, workbench), token: legacyToken } : undefined,
      shutdown: () => close(),
    });
    const accessUrl = `${origin}/#access=${token}`;
    const accessUrlFile = join(storage.directory, 'access-url.txt');
    try {
      // Lets a desktop launcher reopen the browser without a terminal. The data
      // directory is owner-only (NTFS ACL on Windows, 0600 on POSIX).
      await writeFile(accessUrlFile, accessUrl + '\n', { mode: 0o600 });
    } catch { console.error('无法记录本机访问链接，请使用终端中的链接'); }
    if (workbench.inspection) console.log('当前打开的是恢复副本检查模式。');
    topics.start();
    const maintenance = startMaintenance(storage, {
      warnBytes: envNumber('AGENTOS_STORAGE_WARN_GB', 5) * 1024 ** 3,
      pruneDays: Math.floor(envNumber('AGENTOS_PRUNE_DAYS', 30)),
      keepBackups: Math.floor(envNumber('AGENTOS_BACKUP_KEEP', 10)),
    });
    console.log(`Agent OS · ${accessUrl}`);
    for (const runtime of runtimes) console.log(`${runtime.label} · ${runtime.available ? runtime.version : '不可用'}`);
    let closing = false;
    async function close() {
      if (closing) return;
      closing = true;
      closeRealtime();
      feishu?.close();
      const drained = new Promise<void>((resolve) => server.close(() => resolve()));
      // Idle browser keep-alive sockets would otherwise hold server.close() open.
      server.closeIdleConnections?.();
      const force = setTimeout(() => server.closeAllConnections?.(), 2_000);
      force.unref();
      await Promise.all([drained, workbench.shutdown(), topics.stop(), maintenance.stop()]);
      clearTimeout(force);
      await rm(accessUrlFile, { force: true }).catch(() => {});
      storage.close();
    }
    process.once('SIGINT', () => { void close(); });
    process.once('SIGTERM', () => { void close(); });
  } catch (error) {
    feishu?.close();
    storage.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
