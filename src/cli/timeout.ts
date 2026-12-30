import type { CliId } from './types.js';

export const DEFAULT_CLI_TIMEOUT_MS = 10 * 60 * 1000;

const TIMEOUT_ENV_BY_CLI: Record<CliId, string> = {
  claude: 'CLAUDE_TIMEOUT_MS',
  codex: 'CODEX_TIMEOUT_MS',
};

export function resolveCliTimeoutMs(
  cliId: CliId,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const key = TIMEOUT_ENV_BY_CLI[cliId];
  const configured = env[key]?.trim();
  if (!configured) return DEFAULT_CLI_TIMEOUT_MS;

  const timeoutMs = Number(configured);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${key} 必须是大于 0 的整数毫秒数，当前值: ${configured}`);
  }
  return timeoutMs;
}
