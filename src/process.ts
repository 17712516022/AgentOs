import { spawn, type ChildProcess, type ChildProcessByStdio, type SpawnOptions } from 'node:child_process';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { delimiter, extname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';

// Cross-platform process helpers shared by the 1.x CLI adapters and the 2.0 workbench.
export const isWindows = process.platform === 'win32';

type SpawnCommandOptions = Omit<SpawnOptions, 'shell' | 'windowsVerbatimArguments'>;

interface ResolvedCommand {
  file: string;
  args: string[];
  /** True when the command must run through cmd.exe (`.cmd`/`.bat` scripts). */
  shell: boolean;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (!isWindows) return env[name];
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return undefined;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findExecutable(command: string, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const pathValue = envValue(env, 'PATH') ?? '';
  const extensions = (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';').map((extension) => extension.trim()).filter(Boolean);
  const hasDirectory = /[\\/]/.test(command) || /^[A-Za-z]:/.test(command);
  const directories = hasDirectory
    ? [undefined]
    : pathValue.split(delimiter).map((entry) => entry.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const directory of directories) {
    const base = hasDirectory ? resolve(cwd, command) : join(resolve(cwd, directory!), command);
    const candidates = extname(command)
      ? [base]
      : [...extensions.map((extension) => base + extension), base];
    for (const candidate of candidates) {
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function readShebang(file: string): { command: string; args: string[] } | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, 'r');
    const buffer = Buffer.alloc(150);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, length).toString('utf8');
    if (!text.startsWith('#!')) return undefined;
    const line = text.split(/\r?\n/, 1)[0]!.slice(2).trim().replace(/^"(.*)"$/, '$1');
    if (!line) return undefined;
    // A whole shebang line may itself be a path containing spaces (common on Windows).
    if (isFile(line)) return { command: line, args: [] };
    let tokens = line.split(/\s+/);
    // `#!/usr/bin/env node` and `#!/usr/bin/env -S node --flag`.
    if (/^(?:.*[\\/])?env(?:\.exe)?$/i.test(tokens[0]!)) {
      tokens = tokens.slice(1);
      if (/^-S$/i.test(tokens[0] ?? '')) tokens = tokens.slice(1);
    }
    for (let count = tokens.length; count >= 1; count -= 1) {
      const candidate = tokens.slice(0, count).join(' ');
      if (isFile(candidate)) return { command: candidate, args: tokens.slice(count) };
    }
    return tokens[0] ? { command: tokens[0], args: tokens.slice(1) } : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function resolveWindowsCommand(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, depth = 0): ResolvedCommand {
  if (depth > 3) return { file: command, args, shell: false };
  const file = findExecutable(command, env, cwd);
  if (!file) return { file: command, args, shell: false };
  const extension = extname(file).toLowerCase();
  if (extension === '.exe' || extension === '.com') return { file, args, shell: false };
  if (extension === '.cmd' || extension === '.bat') return { file, args, shell: true };
  const shebang = readShebang(file);
  if (shebang) {
    const interpreter = findExecutable(shebang.command, env, cwd);
    if (interpreter) {
      return resolveWindowsCommand(interpreter, [...shebang.args, file, ...args], env, cwd, depth + 1);
    }
  }
  // Other files cannot be created directly by CreateProcess; let cmd.exe resolve them
  // (or fail with the same diagnostic a terminal would show).
  return { file, args, shell: true };
}

// Windows cmd.exe argument escaping, adapted from cross-spawn's MIT-licensed
// implementation (https://github.com/moxystudio/node-cross-spawn/blob/master/lib/util/escape.js).
// Arguments are escaped twice because `.cmd`/`.bat` shims re-parse `%*`.
const metaCharacters = /([()\][%!^"`<>&|;, *?])/g;

function escapeCommand(value: string): string {
  return value.replace(metaCharacters, '^$1');
}

function escapeArgument(value: string): string {
  let text = `${value}`;
  text = text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  text = text.replace(/(?=(\\+?)?)\1$/, '$1$1');
  text = `"${text}"`;
  text = text.replace(metaCharacters, '^$1');
  return text.replace(metaCharacters, '^$1');
}

export function spawnCommand(
  command: string, args: string[], options: SpawnCommandOptions & { stdio: ['pipe', 'pipe', 'pipe'] },
): ChildProcessByStdio<Writable, Readable, Readable>;
export function spawnCommand(
  command: string, args: string[], options: SpawnCommandOptions & { stdio: ['ignore', 'pipe', 'pipe'] },
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnCommand(command: string, args: string[], options?: SpawnCommandOptions): ChildProcess;
export function spawnCommand(command: string, args: string[], options: SpawnCommandOptions = {}): ChildProcess {
  if (!isWindows) return spawn(command, args, options);
  const env = options.env ?? process.env;
  const cwd = typeof options.cwd === 'string' ? options.cwd : process.cwd();
  const resolved = resolveWindowsCommand(command, args, env, cwd);
  // A detached child gets its own console on Windows and piped stdin through a
  // cmd.exe shim then never reaches EOF; stop() uses taskkill /T instead of a
  // process group, so there is no reason to detach there.
  const windowsOptions: SpawnOptions = { ...options, detached: false, windowsHide: options.windowsHide ?? true };
  if (!resolved.shell) return spawn(resolved.file, resolved.args, windowsOptions);
  const commandLine = [escapeCommand(resolved.file), ...resolved.args.map(escapeArgument)].join(' ');
  return spawn(envValue(env, 'COMSPEC') || 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], {
    ...windowsOptions, windowsVerbatimArguments: true,
  });
}

/** End the child and every process it started. POSIX uses a process group, Windows uses taskkill /T. */
export function terminateTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = child.pid;
  if (!pid) {
    try { child.kill(signal); } catch { /* Already gone. */ }
    return;
  }
  if (isWindows) {
    // Windows has no POSIX process groups from Node, and a console program ignores
    // taskkill without /F. Force-stop the cmd.exe shim and its whole process tree.
    const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => { try { child.kill(); } catch { /* Already gone. */ } });
    return;
  }
  try {
    process.kill(-pid, signal);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
  }
  try { child.kill(signal); } catch { /* Already gone. */ }
}

export interface CaptureOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
}

/** Run a command and collect its output; rejects on a non-zero exit, timeout or oversized output. */
export function capture(command: string, args: string[], options: CaptureOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnCommand(command, args, {
      cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let failure: Error | undefined;
    let settled = false;
    const timer = setTimeout(() => {
      failure ??= new Error('命令执行超时');
      terminateTree(child, 'SIGTERM');
    }, options.timeout ?? 30_000);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxBuffer) {
        failure = new Error('命令输出超过上限');
        terminateTree(child);
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16_384);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (failure) return finish(failure);
      if (code === 0) return finish();
      finish(new Error('命令执行失败'));
    });
  });
}
