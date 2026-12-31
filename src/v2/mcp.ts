import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** MCP server name; Claude Code exposes its tools as mcp__agent_os__<tool>. */
export const mcpServerName = 'agent_os';
export const mcpEndpointEnv = 'AGENTOS_MCP_ENDPOINT';
export const mcpTokenEnv = 'AGENTOS_MCP_TOKEN';
export const mcpClaudeAllowedTool = `mcp__${mcpServerName}__*`;

/**
 * The run-scoped tool surface shared by the stdio MCP server and the Core
 * validation endpoint. Every tool is read-only and scoped to one project.
 */
export const mcpToolSchemas = {
  search_memories: z.object({
    query: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }).strict(),
  list_project_tasks: z.object({
    limit: z.number().int().min(1).max(50).optional(),
    includeChildren: z.boolean().optional(),
  }).strict(),
} as const;

export type McpToolName = keyof typeof mcpToolSchemas;
export const mcpToolNames = Object.keys(mcpToolSchemas) as McpToolName[];

export interface McpGrant {
  endpoint: string;
  token: string;
}

export function mcpServerInvocation(): { command: string; args: string[] } {
  const runningFromTypeScript = import.meta.url.endsWith('.ts');
  const server = fileURLToPath(new URL(
    runningFromTypeScript ? './mcp-server.ts' : './mcp-server.js',
    import.meta.url,
  ));
  if (!runningFromTypeScript) return { command: process.execPath, args: [server] };
  const tsxCli = fileURLToPath(new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url));
  return { command: process.execPath, args: [tsxCli, server] };
}
