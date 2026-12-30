import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath as nativeRealpath } from 'node:fs';
import { chmod, mkdir, lstat, readFile, rename, rm, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { CoreError } from './errors.js';

const exec = promisify(execFile);
export const realpath = promisify(nativeRealpath.native);
const MAX_FILE = 48 * 1024;
const MAX_CONTEXT = 160 * 1024;

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

export function validatePaths(paths: string[]): string[] {
  const unique = [...new Set(paths)];
  if (new Set(unique.map((path) => path.toLowerCase())).size !== unique.length) {
    throw new Error('所选文件包含仅大小写不同的重复路径');
  }
  if (!unique.length || unique.length > 12) throw new Error('请选择 1 到 12 个文件');
  for (const path of unique) {
    if (path.length > 240 || path.includes('\\') || path.includes(':') ||
      /[\u0000-\u001f\u007f]/.test(path) || path.split('/').some((part) =>
        !part || part.startsWith('.') || /^(node_modules|vendor|secrets?)$/i.test(part)) ||
      /(?:^|\/)(?:id_(rsa|ed25519)|credentials(?:\.[^/]+)?|[^/]+\.(?:pem|key|p12|pfx))$/i.test(path)) {
      throw new CoreError(422, `文件路径不受支持：${path}`, 'file_scope');
    }
  }
  return unique;
}

const gitEnv = {
  ...(process.platform === 'win32' ? {
    // Git for Windows needs the Windows system variables (for Winsock, home directory,
    // temp files and credential helpers) in addition to PATH.
    SYSTEMROOT: process.env.SYSTEMROOT,
    WINDIR: process.env.WINDIR,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    HOMEDRIVE: process.env.HOMEDRIVE,
    HOMEPATH: process.env.HOMEPATH,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    PROGRAMDATA: process.env.PROGRAMDATA,
    PROGRAMFILES: process.env.PROGRAMFILES,
    'PROGRAMFILES(X86)': process.env['PROGRAMFILES(X86)'],
  } : {}),
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

const gitConfig = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.ext.allow=never'];
const localGitEnv = { ...gitEnv, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };

export async function git(cwd: string, args: string[], localOnly = false) {
  return exec('git', [...gitConfig, ...args], {
    cwd, env: localOnly ? localGitEnv : gitEnv, timeout: 30_000, maxBuffer: 512 * 1024, encoding: 'utf8',
  });
}

export async function readGitBlob(cwd: string, blob: string, maxBytes: number) {
  const { stdout } = await exec('git', [...gitConfig, '--no-replace-objects', 'cat-file', 'blob', blob], {
    cwd, env: localGitEnv, timeout: 5_000, maxBuffer: maxBytes, encoding: 'buffer',
  });
  return stdout;
}

export async function committedFiles(root: string, directory: string, offset: number) {
  if (directory) validatePaths([directory]);
  const tree = directory ? 'HEAD:' + directory : 'HEAD';
  const { stdout } = await exec('git', [...gitConfig, '--no-replace-objects', 'ls-tree', '-z', '-l', tree], {
    cwd: root, env: localGitEnv, timeout: 5_000, maxBuffer: 512 * 1024, encoding: 'buffer',
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new CoreError(422, '本层目录过大，请直接填写相对路径');
    throw new CoreError(422, '无法读取当前提交的目录，请返回上一级或直接填写相对路径');
  });
  const entries: { name: string; path: string; directory: boolean }[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let start = 0;
  for (let end = stdout.indexOf(0); end !== -1; end = stdout.indexOf(0, start)) {
    const row = stdout.subarray(start, end);
    start = end + 1;
    try {
      // Git modes distinguish regular files and trees from symlinks and submodules.
      const match = /^(040000 tree|100(?:644|755) blob) [a-f0-9]+ +(-|\d+)\t([^/]+)$/.exec(decoder.decode(row));
      if (!match) continue;
      const [, mode, size, name] = match;
      const isDirectory = mode === '040000 tree';
      if (name.trim() !== name || (!isDirectory && Number(size) > MAX_FILE)) continue;
      const path = directory ? directory + '/' + name : name;
      validatePaths([path]);
      entries.push({ name, path, directory: isDirectory });
    } catch { /* Entries outside the task's filename and encoding rules are not selectable. */ }
  }
  entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  const pageSize = 100;
  return { directory, entries: entries.slice(offset, offset + pageSize), total: entries.length,
    nextOffset: offset + pageSize < entries.length ? offset + pageSize : null };
}

export async function authorizeRepo(input: string, roots: string[], dataDirectory: string): Promise<string> {
  if (!isAbsolute(input)) throw new Error('请输入 Git 仓库的绝对路径');
  const path = await realpath(input).catch(() => { throw new Error('项目目录不存在'); });
  if (!roots.some((root) => within(root, path)) || within(dataDirectory, path) || within(path, dataDirectory)) {
    throw new CoreError(422, '项目不在已授权目录内，或与工作台数据目录重叠', 'project_scope');
  }
  const top = await git(path, ['rev-parse', '--show-toplevel'])
    .then(({ stdout }) => realpath(stdout.trim()))
    .catch(() => { throw new Error('请选择可用的 Git 仓库根目录'); });
  if (top !== path) throw new Error('请选择 Git 仓库根目录');
  await git(path, ['rev-parse', '--verify', 'HEAD'])
    .catch(() => { throw new Error('Git 仓库需要至少一个提交'); });
  return path;
}

async function exists(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

export async function worktree(source: string, destination: string): Promise<string> {
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await realpath(parent) !== parent) throw new Error('隔离副本的父目录不能是链接');
  const current = await exists(destination);
  if (!current) {
    const staging = await mkdtemp(join(parent, '.cloning-'));
    try {
      await git(parent, ['clone', '--quiet', '--no-local', '--no-tags', '--single-branch', '--no-recurse-submodules', '--', source, staging]);
      await git(staging, ['remote', 'remove', 'origin']);
      await rename(staging, destination);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } else if (!current.isDirectory() || await realpath(destination) !== destination) {
    throw new Error('隔离副本路径不安全');
  }
  return (await git(destination, ['rev-parse', 'HEAD'])).stdout.trim();
}

interface SourceFile { path: string; content: string | null }

async function safeFile(root: string, path: string): Promise<string> {
  let candidate = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    candidate = join(candidate, part);
    const item = await exists(candidate);
    if (!item) continue;
    if (item.isSymbolicLink() || (index === parts.length - 1 ? !item.isFile() || item.nlink !== 1 : !item.isDirectory())) {
      throw new CoreError(422, `拒绝链接或非普通文件：${path}`, 'file_scope');
    }
  }
  return candidate;
}

export async function collectFiles(root: string, paths: string[]): Promise<SourceFile[]> {
  let total = 0;
  const result: SourceFile[] = [];
  for (const path of validatePaths(paths)) {
    const file = await safeFile(root, path);
    const info = await exists(file);
    if (!info) { result.push({ path, content: null }); continue; }
    if (info.size > MAX_FILE || (total += info.size) > MAX_CONTEXT) throw new Error('所选文件超过本次任务的文本上限');
    const bytes = await readFile(file);
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (content.includes('\0')) throw new Error(`仅支持 UTF-8 文本文件：${path}`);
    result.push({ path, content });
  }
  return result;
}

export interface Edit { path: string; content: string }
export interface Evidence {
  summary: string; revision: string; workspace: string; diff: string;
  changes: { path: string; beforeSha: string | null; afterSha: string }[];
  checks: { name: string; status: 'passed' | 'failed' | 'unverified'; detail: string }[];
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function validateEdits(files: SourceFile[], edits: Edit[]) {
  const eligible = new Map(files.map((file) => [file.path, file.content]));
  const seen = new Set<string>();
  let total = 0;
  for (const edit of edits) {
    if (!eligible.has(edit.path) || seen.has(edit.path) || edit.content.includes('\0')) {
      throw new CoreError(422, 'Runtime 返回了重复或未授权的文件，未应用任何改动', 'file_scope');
    }
    seen.add(edit.path);
    const bytes = Buffer.byteLength(edit.content);
    if (bytes > MAX_FILE || (total += bytes) > MAX_CONTEXT) throw new Error('Runtime 返回的文本超过写入上限');
  }
  return eligible;
}

export async function applyEdits(root: string, files: SourceFile[], edits: Edit[], revision: string, summary: string,
  signal: AbortSignal, allowed: () => boolean = () => true): Promise<Evidence> {
  const eligible = validateEdits(files, edits);
  // Recheck the exact source contents so manual edits to the isolated copy are not overwritten.
  const current = await collectFiles(root, files.map(({ path }) => path));
  if (current.some(({ path, content }) => eligible.get(path) !== content)) {
    throw new Error('隔离副本在运行期间发生变化，请重新发起任务');
  }
  const staging = await mkdtemp(join(dirname(root), '.evidence-'));
  const selected = edits.filter(({ path, content }) => eligible.get(path) !== content);
  const changes: Evidence['changes'] = [];
  const whitespaceIssues: string[] = [];
  const written: string[] = [];
  const diffs: string[] = [];
  try {
    for (const { path, content } of selected) {
      const before = eligible.get(path) ?? null;
      // Git diff headers must use forward slashes on every platform, otherwise
      // `git apply -p2` on a Windows checkout cannot strip the a/before prefixes.
      const oldName = 'before/' + path;
      const newName = 'after/' + path;
      const newFile = join(staging, newName);
      await mkdir(dirname(newFile), { recursive: true });
      await writeFile(newFile, content, { flag: 'wx', mode: 0o600 });
      if (before !== null) {
        const oldFile = join(staging, oldName);
        await mkdir(dirname(oldFile), { recursive: true });
        await writeFile(oldFile, before, { flag: 'wx', mode: 0o600 });
        if (process.platform !== 'win32') {
          // Windows has no POSIX permission bits; chmod only toggles the read-only
          // attribute there, which must not be copied onto the staged replacement file.
          const permissions = await lstat(join(root, path));
          await chmod(newFile, permissions.mode & 0o777);
          await chmod(oldFile, permissions.mode & 0o777);
        }
      }
      const diff = await git(staging, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', before === null ? '/dev/null' : oldName, newName])
        .then(({ stdout }) => stdout)
        .catch((error: { code?: number; stdout?: string }) => {
          if (error.code !== 1) throw error;
          return error.stdout ?? '';
        });
      diffs.push(diff);
      const whitespace = await git(staging, ['diff', '--no-index', '--check', '--no-ext-diff', '--no-textconv', '--',
        before === null ? '/dev/null' : oldName, newName])
        .then(({ stdout }) => stdout)
        .catch((error: { code?: number; stdout?: string }) => {
          if (error.code !== 1 && error.code !== 2 && error.code !== 3) throw error;
          return error.stdout ?? '';
        });
      if (whitespace.trim()) whitespaceIssues.push(whitespace.trim());
      changes.push({ path, beforeSha: before === null ? null : hash(before), afterSha: hash(content) });
    }
    signal.throwIfAborted();
    for (const { path } of selected) {
      const target = await safeFile(root, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      if (!allowed()) throw new Error('写入授权已过期');
      await rename(join(staging, 'after', path), target);
      written.push(path);
    }
    const checks: Evidence['checks'] = [{
      name: 'Git 差异格式检查',
      status: !selected.length ? 'unverified' : whitespaceIssues.length ? 'failed' : 'passed',
      detail: whitespaceIssues.join('\n').slice(0, 2_000) ||
        (selected.length ? '本次改动（含新增文本文件）通过 git diff --check。' : '本次没有文件差异。'),
    }, {
      name: '项目测试与行为验收', status: 'unverified', detail: '工作台未运行项目脚本，请按验收标准核对。',
    }];
    signal.throwIfAborted();
    return { summary, revision, workspace: root, changes, diff: diffs.join('\n'), checks };
  } catch (error) {
    for (const path of written.reverse()) {
      const target = join(root, path);
      if (eligible.get(path) === null) await rm(target);
      else await rename(join(staging, 'before', path), target);
    }
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export const defaultProjectName = (path: string) => basename(resolve(path));
