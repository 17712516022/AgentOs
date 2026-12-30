import { randomUUID } from 'node:crypto';
import type { StorageDatabase } from '../storage/database.js';
import { CoreError } from './errors.js';
import type { AgentSkill, AgentSkillRef } from './skills.js';

export interface AgentRef { id: string; version: number }
export const agentRoles = ['developer', 'product', 'reviewer'] as const;
export type AgentRole = typeof agentRoles[number];
export interface AgentSettings {
  name: string;
  runtimeId: string;
  instructions: string;
  requireApproval: boolean;
  enabled: boolean;
}
export interface AgentProfile extends AgentRef, AgentSettings { projectId: string; role: AgentRole }
type Row = Omit<AgentProfile, 'requireApproval' | 'enabled'> & { requireApproval: number; enabled: number };

const fields = `a.id, a.project_id AS projectId, r.version, r.name, r.runtime_id AS runtimeId,
  r.instructions, r.require_approval AS requireApproval, a.enabled, a.role`;

function profile(row: Row): AgentProfile {
  return { ...row, requireApproval: Boolean(row.requireApproval), enabled: Boolean(row.enabled) };
}

export class Agents {
  constructor(private readonly db: StorageDatabase['db']) {}

  list(projectId?: string) {
    return (this.db.prepare(`
      SELECT ${fields} FROM m5_agents a JOIN m5_agent_revisions r ON r.agent_id=a.id AND r.version=a.version
      WHERE (? IS NULL OR a.project_id=?) ORDER BY a.created_at,a.id
    `).all(projectId ?? null, projectId ?? null) as unknown as Row[]).map(profile);
  }

  current(id: string) {
    const row = this.db.prepare(`
      SELECT ${fields} FROM m5_agents a JOIN m5_agent_revisions r ON r.agent_id=a.id AND r.version=a.version WHERE a.id=?
    `).get(id) as Row | undefined;
    if (!row) throw new CoreError(404, '找不到 Agent');
    return profile(row);
  }

  select(ref: AgentRef, projectId: string, role: AgentRole = 'developer') {
    const agent = this.current(ref.id);
    this.assertProject(agent, projectId);
    if (agent.role !== role) throw new CoreError(422, 'Agent 角色与操作不匹配', 'agent_scope');
    if (agent.version !== ref.version) throw new CoreError(409, 'Agent 配置已更新，请重新选择');
    return agent;
  }

  revision(ref: AgentRef, projectId: string) {
    const row = this.db.prepare(`
      SELECT ${fields} FROM m5_agents a JOIN m5_agent_revisions r ON r.agent_id=a.id WHERE a.id=? AND r.version=?
    `).get(ref.id, ref.version) as Row | undefined;
    if (!row) throw new CoreError(409, '找不到计划绑定的 Agent 版本', 'agent_scope');
    this.assertProject(row, projectId);
    return profile(row);
  }

  private assertProject(agent: Pick<AgentProfile, 'projectId'>, projectId: string) {
    if (agent.projectId !== projectId) throw new CoreError(422, 'Agent 不属于所选项目', 'agent_scope');
  }

  forSession(sessionId: string) {
    const row = this.db.prepare(`
      SELECT ${fields} FROM m5_session_agents s
      JOIN m5_agents a ON a.id=s.agent_id JOIN m5_agent_revisions r ON r.agent_id=s.agent_id AND r.version=s.version
      WHERE s.session_id=?
    `).get(sessionId) as Row | undefined;
    return row ? profile(row) : undefined;
  }

  bind(sessionId: string, { id, version }: AgentRef) {
    this.db.prepare('INSERT INTO m5_session_agents VALUES (?, ?, ?)').run(sessionId, id, version);
  }

  skillRefs({ id, version }: AgentRef) {
    return this.db.prepare('SELECT name, source, blob FROM m5_agent_skills WHERE agent_id=? AND version=? ORDER BY ordinal')
      .all(id, version) as unknown as AgentSkillRef[];
  }

  skills({ id, version }: AgentRef) {
    return this.db.prepare('SELECT name, source, blob, content FROM m5_agent_skills WHERE agent_id=? AND version=? ORDER BY ordinal')
      .all(id, version) as unknown as AgentSkill[];
  }

  create(projectId: string, input: AgentSettings, now: number, role: AgentRole, skills: AgentSkill[]) {
    this.assertApprovalPolicy(input, role);
    const id = randomUUID();
    this.db.prepare('INSERT INTO m5_agents (id, project_id, version, enabled, created_at, role) VALUES (?, ?, 1, ?, ?, ?)')
      .run(id, projectId, Number(input.enabled), now, role);
    this.writeRevision(id, 1, input, skills);
    return { id, projectId, version: 1, role, ...input };
  }

  update(id: string, version: number, input: AgentSettings, skills: AgentSkill[]) {
    const previous = this.current(id);
    if (previous.version !== version) throw new CoreError(409, 'Agent 配置已更新，请重新打开表单');
    this.assertApprovalPolicy(input, previous.role);
    const next = version + 1;
    this.writeRevision(id, next, input, skills);
    this.db.prepare('UPDATE m5_agents SET version=?, enabled=? WHERE id=?').run(next, Number(input.enabled), id);
    return { id, projectId: previous.projectId, version: next, role: previous.role, ...input };
  }

  private assertApprovalPolicy(input: AgentSettings, role: AgentRole) {
    if (role !== 'developer' && input.requireApproval) {
      throw new CoreError(422, '产品及审查角色为只读，无需配置写入审批', 'agent_scope');
    }
  }

  private writeRevision(id: string, version: number, input: AgentSettings, skills: AgentSkill[]) {
    this.db.prepare('INSERT INTO m5_agent_revisions VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, version, input.name, input.runtimeId, input.instructions, Number(input.requireApproval));
    if (skills.length) {
      const insert = this.db.prepare('INSERT INTO m5_agent_skills VALUES (?, ?, ?, ?, ?, ?, ?)');
      skills.forEach((skill, ordinal) => insert.run(id, version, ordinal, skill.name, skill.source, skill.blob, skill.content));
    }
  }
}
