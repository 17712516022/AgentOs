import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { checksum, publishVerifiedDirectory } from './backup.js';
import { checkMigrationTarget, type LegacyPlan } from './legacy.js';

const MANIFEST_FILE = 'agentos-legacy-manifest.json';
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const RelativePath = z.string().min(1).refine((path) =>
  !path.includes('\\') && !path.includes(':') && !path.includes('\0') &&
  path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
const FileEntry = z.object({ path: RelativePath, sha256: Digest });
const LegacyManifest = z.object({
  format: z.literal('agentos-legacy-1'),
  fingerprint: Digest,
  files: z.array(FileEntry.extend({ path: RelativePath.refine((path) => path.endsWith('.json') && path !== MANIFEST_FILE) })).max(8),
  attachmentInventory: z.array(FileEntry).max(10_000),
  attachmentInventoryIssues: z.array(z.object({ code: z.string(), row: z.number().optional() })),
});

async function copyVerifiedFile(source: string, destination: string, entry: z.infer<typeof FileEntry>): Promise<void> {
  const input = join(source, entry.path);
  const output = join(destination, entry.path);
  const physical = await realpath(input);
  if (!(await lstat(input)).isFile() || relative(source, physical).split(sep).join('/') !== entry.path) {
    throw new Error('旧数据备份源必须是目录内的普通文件');
  }
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await copyFile(input, output, constants.COPYFILE_EXCL);
  await chmod(output, 0o600);
  if (await checksum(output) !== entry.sha256) throw new Error(`旧数据文件校验和不匹配：${entry.path}`);
}

export async function backupLegacy(plan: LegacyPlan, destination: string) {
  const manifest = LegacyManifest.parse({
    format: 'agentos-legacy-1',
    fingerprint: plan.fingerprint,
    files: Object.entries(plan.files).map(([path, sha256]) => ({ path, sha256 })),
    attachmentInventory: plan.attachmentDigests.map(([path, sha256]) => ({ path, sha256 })),
    attachmentInventoryIssues: plan.issues
      .filter((issue) => issue.file === 'data/downloads')
      .map(({ code, row }) => ({ code, row })),
  });
  if (manifest.files.length === 0) throw new Error('没有可备份的旧配置或 JSON 数据');
  const omittedFiles = plan.issues.filter((issue) =>
    ['unsafe_file', 'file_too_large', 'unreadable_file'].includes(issue.code));
  if (omittedFiles.length > 0) throw new Error('有旧数据无法安全备份，请查看迁移预演报告');

  return publishVerifiedDirectory(checkMigrationTarget(plan, destination), async (staging) => {
    for (const entry of manifest.files) await copyVerifiedFile(plan.sourceDirectory, staging, entry);
    await writeFile(join(staging, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    return { verified: true, files: manifest.files.length, attachmentsInventoried: manifest.attachmentInventory.length };
  });
}

export async function restoreLegacy(source: string, destination: string) {
  const canonical = await realpath(source);
  const path = join(canonical, MANIFEST_FILE);
  if (!(await lstat(path)).isFile()) throw new Error('旧数据备份清单必须是普通文件');
  const manifest = LegacyManifest.parse(JSON.parse(await readFile(path, 'utf8')));
  return publishVerifiedDirectory(destination, async (staging) => {
    for (const entry of manifest.files) await copyVerifiedFile(canonical, staging, entry);
    return { verified: true, files: manifest.files.length, attachmentsInventoried: manifest.attachmentInventory.length };
  });
}
