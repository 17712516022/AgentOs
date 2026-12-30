import { CoreError } from './errors.js';
import { git, readGitBlob } from './workspace.js';

export const skillSources = ['agents', 'claude'] as const;
export const skillName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const skillBlob = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
export const maxAgentSkills = 6;
const maxSkillBytes = 12 * 1024;

export interface AgentSkillRef {
  name: string;
  source: typeof skillSources[number];
  blob: string;
}
export interface AgentSkill extends AgentSkillRef { content: string }

export function skillRef({ name, source, blob }: AgentSkillRef): AgentSkillRef {
  return { name, source, blob };
}

export function sameSkill(left: AgentSkillRef, right: AgentSkillRef) {
  return left.name === right.name && left.source === right.source && left.blob === right.blob;
}

export async function projectSkillCatalog(root: string) {
  const { stdout } = await git(root, ['--no-replace-objects', 'ls-tree', '-rz', 'HEAD', '--', '.agents/skills', '.claude/skills'], true)
    .catch(() => { throw new CoreError(422, '无法读取项目当前提交的 Skill 目录'); });
  const skills = new Map<string, AgentSkillRef>();
  for (const entry of stdout.split('\0')) {
    // Only accept regular Git blobs at the exact configured paths, never symlinks or submodules.
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t\.(agents|claude)\/skills\/([^/]+)\/SKILL\.md$/.exec(entry);
    if (!match) continue;
    const [, blob, source, name] = match;
    if (skillName.test(name) && skillBlob.test(blob) && (!skills.has(name) || source === 'agents')) {
      skills.set(name, { name, blob, source: source as AgentSkillRef['source'] });
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function readProjectSkill(root: string, ref: AgentSkillRef, catalog: AgentSkillRef[]): Promise<AgentSkill> {
  const match = catalog.find((entry) => entry.name === ref.name && entry.source === ref.source);
  if (!match) throw new CoreError(409, '此 Skill 不在项目当前提交中，请刷新目录', 'skill_scope');
  if (!sameSkill(match, ref)) throw new CoreError(409, 'Skill 正文已更新，请刷新目录后重新预览');
  const invalidText = () => new CoreError(422, 'Skill 必须是 12 KiB 以内的非空 UTF-8 文本');
  const bytes = await readGitBlob(root, match.blob, maxSkillBytes).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw invalidText();
    throw new CoreError(422, '当前仓库缺少可读取的 Skill 正文');
  });
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!content.trim() || content.includes('\0')) throw new Error('Invalid Markdown text');
    return { ...match, content };
  } catch {
    throw invalidText();
  }
}
