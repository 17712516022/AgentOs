import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { StorageDatabase } from '../storage/database.js';
import { CoreError } from './errors.js';
import { connectFeishu, type FeishuConnection, type FeishuConnector } from './feishu.js';
import type { Topics } from './topic.js';

const limit = 12;
export const feishuInstanceId = z.string().regex(/^[a-z0-9_-]{1,40}$/);
const envName = z.string().regex(/^[A-Z_][A-Z_0-9]{0,127}$/);
const settings = z.object({
  appIdEnv: envName, appSecretEnv: envName, botOpenId: z.string().trim().min(1).max(160).optional(),
}).strict();
const legacy = z.array(settings.extend({ id: feishuInstanceId })).max(limit);
export const feishuCreate = settings.extend({ id: feishuInstanceId, enabled: z.boolean().default(false) });
export const feishuUpdate = settings.extend({ version: z.number().int().positive(), enabled: z.boolean() });

type Settings = z.infer<typeof settings> & { enabled: boolean };
type Row = Omit<Settings, 'enabled' | 'botOpenId'> & {
  id: string; version: number; enabled: number; botOpenId: string | null; appKey: string | null;
};
type BindingProblem = 'identity_mismatch' | 'duplicate_app';
type Credentials = { appId: string; appSecret: string; key: string } |
  { problem: 'missing_credentials' | 'invalid_credentials' };
type StartOptions = { file?: string; inspection?: boolean; env?: NodeJS.ProcessEnv; connect?: FeishuConnector };

const fields = `id, app_id_env AS appIdEnv, app_secret_env AS appSecretEnv,
  bot_open_id AS botOpenId, enabled, version, app_key AS appKey`;
const credentialErrors: Record<BindingProblem, string> = {
  identity_mismatch: '此实例已绑定另一个飞书 App ID，请用新实例 ID 配置该应用',
  duplicate_app: '该飞书 App ID 已绑定到其他实例',
};

export class FeishuChannels {
  private readonly active = new Map<string, { abort: AbortController; connection: FeishuConnection }>();
  private readonly problems = new Map<string, string>();
  private closed = false;
  private configurationError = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly connect: FeishuConnector;

  constructor(private readonly storage: StorageDatabase, private readonly topics: Topics, private readonly options: StartOptions = {}) {
    this.env = options.env ?? process.env;
    this.connect = options.connect ?? connectFeishu;
  }

  async start() {
    if (this.options.inspection || this.closed) return;
    if (this.options.file) {
      try {
        const imported = legacy.parse(JSON.parse(await readFile(this.options.file, 'utf8')));
        if (new Set(imported.map((entry) => entry.id)).size !== imported.length) throw new Error('duplicate');
        if (this.closed) return;
        this.storage.transaction(() => {
          for (const { id, ...input } of imported) {
            if (!this.row(id)) {
              this.assertCapacity(true);
              this.insert(id, { ...input, enabled: true }, null);
            }
          }
        });
      } catch { this.configurationError = true; }
    }
    if (!this.closed) for (const entry of this.rows()) this.activate(entry);
  }

  status() {
    const instances = this.rows().map((row) => this.publicInstance(row));
    return { manageable: true, enabled: instances.some((entry) => entry.enabled),
      configurationError: this.configurationError, instances };
  }

  create(id: string, input: Settings) {
    this.assertWritable();
    this.storage.transaction(() => {
      if (this.row(id)) throw new CoreError(409, '飞书实例 ID 已存在');
      this.assertCapacity(input.enabled);
      this.insert(id, input, this.approvedAppKey(id, input, null));
    });
    return this.apply(id);
  }

  update(id: string, version: number, input: Settings) {
    this.assertWritable();
    this.storage.transaction(() => {
      const row = this.requireRow(id);
      if (row.version !== version) throw new CoreError(409, '飞书实例已更新，请重新打开表单');
      if (!row.enabled) this.assertCapacity(input.enabled);
      const key = this.approvedAppKey(id, input, row.appKey);
      this.storage.db.prepare(`
        UPDATE m5_feishu_channels SET app_id_env=?, app_secret_env=?, bot_open_id=?, enabled=?, version=?, app_key=? WHERE id=?
      `).run(input.appIdEnv, input.appSecretEnv, input.botOpenId ?? null, Number(input.enabled), version + 1, key, id);
    });
    return this.apply(id);
  }

  close() {
    this.closed = true;
    for (const id of this.active.keys()) this.retire(id);
  }

  private assertWritable() {
    if (this.options.inspection || this.closed) throw new CoreError(409, '当前模式不允许修改飞书实例');
  }

  private rows() {
    return this.storage.db.prepare(`SELECT ${fields} FROM m5_feishu_channels ORDER BY id`).all() as unknown as Row[];
  }

  private row(id: string) {
    return this.storage.db.prepare(`SELECT ${fields} FROM m5_feishu_channels WHERE id=?`).get(id) as Row | undefined;
  }

  private requireRow(id: string) {
    const row = this.row(id);
    if (!row) throw new CoreError(404, '找不到飞书实例');
    return row;
  }

  private assertCapacity(enabled: boolean) {
    if (enabled && Number(this.storage.db.prepare('SELECT COUNT(*) AS total FROM m5_feishu_channels WHERE enabled=1').get()?.total) >= limit) {
      throw new CoreError(422, '最多同时启用 12 个飞书实例');
    }
  }

  private insert(id: string, input: Settings, key: string | null) {
    this.storage.db.prepare('INSERT INTO m5_feishu_channels VALUES (?, ?, ?, ?, ?, 1, ?)')
      .run(id, input.appIdEnv, input.appSecretEnv, input.botOpenId ?? null, Number(input.enabled), key);
  }

  private publicInstance({ appKey: _appKey, enabled, ...entry }: Row) {
    const state = !enabled ? 'disabled' : this.options.inspection ? 'inspection' :
      this.active.get(entry.id)?.connection.state() ?? this.problems.get(entry.id) ?? 'idle';
    return { ...entry, enabled: Boolean(enabled), state };
  }

  private credentials(input: Pick<Settings, 'appIdEnv' | 'appSecretEnv'>): Credentials {
    const appId = this.env[input.appIdEnv];
    const appSecret = this.env[input.appSecretEnv];
    if (!appId || !appSecret) return { problem: 'missing_credentials' };
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId) || input.appIdEnv === input.appSecretEnv) return { problem: 'invalid_credentials' };
    return { appId, appSecret, key: createHash('sha256').update(appId).digest('hex') };
  }

  private bindingProblem(id: string, previous: string | null, key: string): BindingProblem | undefined {
    if (previous && previous !== key) return 'identity_mismatch';
    if (this.storage.db.prepare('SELECT 1 FROM m5_feishu_channels WHERE app_key=? AND id<>?').get(key, id)) return 'duplicate_app';
  }

  private approvedAppKey(id: string, input: Settings, previous: string | null) {
    if (!input.enabled) return previous;
    const credentials = this.credentials(input);
    if ('problem' in credentials) return previous;
    const problem = this.bindingProblem(id, previous, credentials.key);
    if (problem) throw new CoreError(409, credentialErrors[problem], 'channel_scope');
    return credentials.key;
  }

  private apply(id: string) {
    const row = this.requireRow(id);
    this.activate(row);
    return this.publicInstance(row);
  }

  private retire(id: string) {
    const item = this.active.get(id);
    if (item) {
      item.abort.abort();
      this.topics.setTransport(id);
      this.active.delete(id);
      try { item.connection.close(); } catch { /* Retired callbacks remain fenced by the signal. */ }
    }
    this.problems.delete(id);
  }

  private activate(row: Row) {
    this.retire(row.id);
    if (!row.enabled) return;
    const credentials = this.credentials(row);
    if ('problem' in credentials) { this.problems.set(row.id, credentials.problem); return; }
    const problem = this.bindingProblem(row.id, row.appKey, credentials.key);
    if (problem) { this.problems.set(row.id, problem); return; }
    if (!row.appKey) this.storage.db.prepare('UPDATE m5_feishu_channels SET app_key=? WHERE id=?').run(credentials.key, row.id);
    const abort = new AbortController();
    try {
      const connection = this.connect({ id: row.id, appId: credentials.appId, appSecret: credentials.appSecret,
        botOpenId: row.botOpenId ?? undefined }, this.topics, abort.signal);
      this.active.set(row.id, { abort, connection });
      this.topics.setTransport(row.id, connection.transport);
    } catch {
      abort.abort();
      this.problems.set(row.id, 'degraded');
    }
  }
}

export async function startFeishu(storage: StorageDatabase, topics: Topics, options?: StartOptions) {
  const channels = new FeishuChannels(storage, topics, options);
  await channels.start();
  return channels;
}
