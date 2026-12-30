import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_CLI_TIMEOUT_MS,
  resolveCliTimeoutMs,
} from '../src/cli/timeout.js';

test('未配置时使用十分钟默认超时', () => {
  assert.equal(resolveCliTimeoutMs('codex', {}), DEFAULT_CLI_TIMEOUT_MS);
  assert.equal(resolveCliTimeoutMs('claude', {}), DEFAULT_CLI_TIMEOUT_MS);
});

test('不同 CLI 使用各自的超时配置', () => {
  const env = {
    CODEX_TIMEOUT_MS: '7200000',
    CLAUDE_TIMEOUT_MS: '3600000',
  };

  assert.equal(resolveCliTimeoutMs('codex', env), 7_200_000);
  assert.equal(resolveCliTimeoutMs('claude', env), 3_600_000);
});

test('拒绝非正整数超时配置', () => {
  assert.throws(
    () => resolveCliTimeoutMs('codex', { CODEX_TIMEOUT_MS: '0' }),
    /CODEX_TIMEOUT_MS/,
  );
  assert.throws(
    () => resolveCliTimeoutMs('claude', { CLAUDE_TIMEOUT_MS: 'invalid' }),
    /CLAUDE_TIMEOUT_MS/,
  );
});
