import { createHash } from 'node:crypto';
import type { StorageDatabase } from '../storage/database.js';
import { BotSchema } from '../core/bot-registry.js';
import { CoreError } from './errors.js';

const Preview = BotSchema.pick({ id: true, role: true, defaultCli: true, skills: true, systemPrompt: true, enabled: true,
  reviewBy: true, collaborationMaxRounds: true });
const instructionsLimit = 3000;

export class LegacyBots {
  constructor(private readonly db: StorageDatabase['db']) {}

  list() {
    return this.db.prepare(`
      SELECT id AS recordId, source_id AS sourceId, legacy_key AS botId,
        substr(json_extract(payload_json,'$.role'),1,120) AS oldRole
      FROM legacy_records WHERE kind='bot' ORDER BY source_id, legacy_key LIMIT 200
    `).all();
  }

  preview(recordId: string) {
    const row = this.db.prepare(`
      SELECT source_id, legacy_key, payload_json, fingerprint FROM legacy_records WHERE id=? AND kind='bot'
    `).get(recordId);
    if (!row) throw new CoreError(404, '找不到已导入的旧 Bot');
    const payload = String(row.payload_json);
    if (createHash('sha256').update(payload).digest('hex') !== row.fingerprint) {
      throw new CoreError(409, '旧 Bot 记录校验失败，请检查迁移报告');
    }
    const parsed = Preview.safeParse(JSON.parse(payload));
    if (!parsed.success || parsed.data.id !== row.legacy_key) throw new CoreError(409, '旧 Bot 记录格式无效');
    const bot = parsed.data;
    const skillNames = [...new Set(bot.skills)];
    const instructionsTooLong = bot.systemPrompt.length > instructionsLimit;
    const team = this.db.prepare(`
      SELECT json_extract(payload_json,'$.teamLeader') AS leader FROM legacy_records
      WHERE kind='settings' AND source_id=? AND legacy_key='settings'
    `).get(row.source_id);
    return { recordId, sourceId: String(row.source_id), botId: bot.id, oldRole: bot.role.slice(0, 120),
      runtimeId: bot.defaultCli, wasEnabled: bot.enabled, instructionsTooLong,
      instructions: instructionsTooLong ? '' : bot.systemPrompt,
      skillNames: skillNames.slice(0, 64), remainingSkillCount: Math.max(0, skillNames.length - 64),
      collaboration: { teamLeader: typeof team?.leader === 'string' ? team.leader : undefined,
        reviewBy: bot.reviewBy, maxRounds: bot.collaborationMaxRounds },
      mappings: this.db.prepare('SELECT project_id AS projectId, agent_id AS agentId FROM m5_legacy_bot_agents WHERE legacy_record_id=?')
        .all(recordId) };
  }

  origin(agentId: string) {
    const row = this.db.prepare(`
      SELECT src.id AS recordId, src.source_id AS sourceId, src.legacy_key AS botId
      FROM m5_legacy_bot_agents m JOIN legacy_records src ON src.id=m.legacy_record_id
      WHERE m.agent_id=?
    `).get(agentId) as { recordId: string; sourceId: string; botId: string } | undefined;
    return row && { ...row };
  }

  reviewer(projectId: string, developerId: string) {
    const row = this.db.prepare(`
      SELECT json_extract(src.payload_json,'$.reviewBy') AS botId, reviewer.agent_id AS agentId,
        src.payload_json AS payload, src.fingerprint
      FROM m5_legacy_bot_agents developer JOIN legacy_records src ON src.id=developer.legacy_record_id AND src.kind='bot'
      LEFT JOIN legacy_records target ON target.source_id=src.source_id AND target.kind='bot'
        AND target.legacy_key=json_extract(src.payload_json,'$.reviewBy') AND target.id<>src.id
      LEFT JOIN m5_legacy_bot_agents reviewer ON reviewer.legacy_record_id=target.id AND reviewer.project_id=developer.project_id
      WHERE developer.project_id=? AND developer.agent_id=?
    `).get(projectId, developerId);
    if (typeof row?.botId !== 'string' || createHash('sha256').update(String(row.payload)).digest('hex') !== row.fingerprint) return;
    return { botId: row.botId, agentId: typeof row.agentId === 'string' ? row.agentId : undefined };
  }

  mappedAgent(recordId: string, projectId: string, fingerprint: string) {
    const row = this.db.prepare(`
      SELECT agent_id, request_fingerprint FROM m5_legacy_bot_agents WHERE legacy_record_id=? AND project_id=?
    `).get(recordId, projectId);
    if (!row) return;
    if (row.request_fingerprint !== fingerprint) {
      throw new CoreError(409, '此 Bot 在所选项目已有 Agent，请编辑已有配置');
    }
    return String(row.agent_id);
  }

  bind(recordId: string, projectId: string, agentId: string, fingerprint: string, now: number) {
    this.db.prepare('INSERT INTO m5_legacy_bot_agents VALUES (?, ?, ?, ?, ?)')
      .run(recordId, projectId, agentId, fingerprint, now);
  }
}
