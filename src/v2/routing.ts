export type RuntimeRouting = 'priority' | 'load';

export interface RuntimeCandidate {
  id: string;
  available: boolean;
}

function rankOf(priority: string[]) {
  return (id: string) => {
    const index = priority.indexOf(id);
    return index < 0 ? priority.length : index;
  };
}

export function orderRuntimes<T extends RuntimeCandidate>(runtimes: T[], priority: string[] = []): T[] {
  const rank = rankOf(priority);
  return [...runtimes].sort((left, right) => rank(left.id) - rank(right.id));
}

/**
 * 只负责"没有显式指定执行器"时的兜底选择：
 * - priority：固定优先级，取第一个可用的；
 * - load：可用执行器里取当前排队/运行任务最少的，负载相同再按优先级。
 * 全部不可用时返回优先级最高的一个，交给后续 canRun 给出明确错误。
 */
export function selectRuntime<T extends RuntimeCandidate>(
  runtimes: T[],
  options: { routing?: RuntimeRouting; priority?: string[]; load?: Record<string, number> } = {},
): T | undefined {
  const priority = options.priority ?? [];
  const ordered = orderRuntimes(runtimes, priority);
  const available = ordered.filter((runtime) => runtime.available);
  if (!available.length) return ordered[0];
  if (options.routing !== 'load' || available.length === 1) return available[0];
  const load = options.load ?? {};
  const rank = rankOf(priority);
  return [...available].sort((left, right) =>
    (load[left.id] ?? 0) - (load[right.id] ?? 0) || rank(left.id) - rank(right.id))[0];
}
