import type {
  ChildProcess,
  ChildProcessByStdio,
  SpawnOptions,
} from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { spawnCommand, terminateTree } from '../process.js';

export function killCli(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGTERM',
): void {
  // Windows has no POSIX process groups: kill the cmd shim and its whole tree with taskkill.
  terminateTree(child, signal);
}

export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ['ignore', 'pipe', 'pipe'] },
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ['pipe', 'pipe', 'pipe'] },
): ChildProcessByStdio<Writable, Readable, Readable>;
export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: SpawnOptions['stdio'] },
): ChildProcessByStdio<any, any, any> {
  // The shared helper resolves Windows .cmd/.bat shims and shebang scripts and
  // escapes arguments for cmd.exe instead of using shell: true.
  return spawnCommand(command, args, options) as ChildProcessByStdio<any, any, any>;
}
