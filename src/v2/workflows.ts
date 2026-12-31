import { z } from 'zod';

const workflowNodeKey = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const nodeBase = {
  key: workflowNodeKey,
  title: z.string().trim().min(1).max(120),
  dependsOn: z.array(workflowNodeKey).max(12).default([]),
  onError: z.enum(['fail', 'skip']).default('fail'),
};
const workflowAgentNode = z.object({
  ...nodeBase,
  type: z.literal('agent'),
  description: z.string().trim().min(1).max(4_000),
  paths: z.array(z.string().trim().min(1).max(240)).min(1).max(12),
  acceptance: z.string().trim().max(4_000).default(''),
  runtimeId: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  agent: z.object({ id: z.uuid(), version: z.number().int().positive() }).strict().optional(),
  requireApproval: z.boolean().optional(),
}).strict();
const workflowApprovalNode = z.object({
  ...nodeBase,
  type: z.literal('approval'),
  description: z.string().trim().max(4_000).default(''),
}).strict();

export const workflowGraphSchema = z.object({
  nodes: z.array(z.discriminatedUnion('type', [workflowAgentNode, workflowApprovalNode])).min(1).max(20),
}).strict();

export type WorkflowNode = z.infer<typeof workflowAgentNode> | z.infer<typeof workflowApprovalNode>;
export type WorkflowAgentNode = z.infer<typeof workflowAgentNode>;
export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;

/** Validate shape, unique keys, known dependencies and acyclicity. Dependencies are normalized. */
export function parseWorkflowGraph(input: unknown): WorkflowGraph {
  const graph = workflowGraphSchema.parse(input);
  const nodes = new Map(graph.nodes.map((node) => [node.key, node]));
  if (nodes.size !== graph.nodes.length) throw new Error('工作流节点 key 必须唯一');
  for (const node of graph.nodes) {
    node.dependsOn = [...new Set(node.dependsOn)].sort();
    if (node.dependsOn.includes(node.key)) throw new Error('工作流节点不能依赖自身');
    for (const dependency of node.dependsOn) {
      if (!nodes.has(dependency)) throw new Error('工作流节点依赖了不存在的节点：' + dependency);
    }
  }
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of graph.nodes) {
    remaining.set(node.key, node.dependsOn.length);
    for (const dependency of node.dependsOn) dependents.set(dependency, [...(dependents.get(dependency) ?? []), node.key]);
  }
  const queue = graph.nodes.filter((node) => node.dependsOn.length === 0).map((node) => node.key);
  let visited = 0;
  for (let index = 0; index < queue.length; index += 1) {
    const key = queue[index];
    visited += 1;
    for (const next of dependents.get(key) ?? []) {
      const count = (remaining.get(next) ?? 1) - 1;
      remaining.set(next, count);
      if (count === 0) queue.push(next);
    }
  }
  if (visited !== graph.nodes.length) throw new Error('工作流依赖不能形成环');
  return graph;
}
