'use strict';
const byId = (id) => document.getElementById(id);
const state = { overview: null, id: null, detail: null, view: 'work', submission: null, connected: false, schedules: null,
  memories: [], memoryRequest: 0, outcomes: undefined, outcomeOffset: 0, outcomePrevious: [], outcomeRequest: 0,
  workflows: [], workflowId: null, workflow: null, workflowVersions: [], workflowRuns: [], workflowRequest: 0, workflowEdit: null,
  offlineSnapshot: null, lastSyncedAt: 0, office: null, officeRequest: 0, officeStatic: false,
  ideas: [], briefing: null, ideaRequest: 0, ideaConvertId: null,
  briefingHistory: [], briefingSchedule: null, savedBriefing: null, briefingSavedDate: null,
  devices: [], deviceRequest: 0, deviceCode: null };
const labels = { queued: '排队中', running: '运行中', starting: '启动中', review_required: '待验收', completed: '已验收',
  cancelled: '已停止', failed: '执行失败', interrupted: '已中断', blocked: '需要介入', succeeded: '执行成功',
  draft: '待确认方案', waiting_approval: '待写入审批' };
const checks = { passed: '通过', failed: '失败', unverified: '未验证' };
const toneOf = (state) => state === 'review_required' ? 'review'
  : state === 'waiting_approval' || state === 'draft' ? 'decision'
  : state === 'failed' || state === 'blocked' ? 'blocked'
  : state === 'running' || state === 'queued' || state === 'starting' ? 'active'
  : state === 'completed' || state === 'succeeded' ? 'done' : 'muted';
const roleLabels = { developer: '开发', product: '产品 · 只读', reviewer: '审查 · 只读' };
const stageLabels = { planning: '产品拟方案', plan_confirm: '待确认方案', developing: '开发执行', reviewing: '审查中',
  acceptance: '待验收', blocked: '需要介入', completed: '已完成', cancelled: '已停止' };
const eventLabels = { 'team.run_created': '团队任务创建', 'plan.generating': '产品 Agent 开始拟方案',
  'plan.proposed': '产品方案已生成', 'plan.confirmed': '方案已确认', 'run.queued': '执行已排队',
  'run.started': '开始执行', 'run.stop_requested': '请求停止', 'run.succeeded': '执行完成',
  'run.failed': '执行失败', 'run.cancelled': '执行停止', 'run.interrupted': '执行中断',
  'review.dispatched': '派发审查', 'review.returned': '审查返回', 'task.review_required': '等待验收',
  'task.completed': '任务已验收', 'approval.requested': '等待写入审批', 'approval.approved': '写入已批准',
  'approval.rejected': '写入已拒绝', 'approval.expired': '审批过期', 'approval.applying': '正在应用写入',
  'approval.consumed': '写入已应用', 'team.plan_ready': '方案待确认', 'team.review_passed': '审查通过',
  'team.rework_requested': '自动返工', 'team.blocked': '需要处理', 'team.completed': '团队任务完成',
  'team.paused': '团队已暂停', 'team.resumed': '团队已继续', 'team.stopped': '团队已停止',
  'team.retried': '团队继续返工', 'team.plan_confirmed': '方案已自动确认',
  'task.dependency_blocked': '等待前置任务', 'task.dependencies_ready': '前置任务完成，开始排队',
  'task.cancelled': '任务已取消',
  'task.archived': '成果已归档', 'task.unarchived': '取消成果归档',
  'workflow.created': '创建工作流', 'workflow.version_created': '保存工作流草稿', 'workflow.published': '发布工作流版本',
  'workflow.started': '工作流开始', 'workflow.node_started': '工作流节点开始', 'workflow.approval_requested': '工作流等待人工审批',
  'workflow.node_rejected': '人工审批被拒绝', 'workflow.node_completed': '工作流节点完成',
  'workflow.node_failed': '工作流节点失败', 'workflow.node_skipped': '工作流节点已跳过',
  'workflow.completed': '工作流完成', 'workflow.failed': '工作流失败',
  'idea.created': '记录创意', 'idea.converted': '创意转为任务',
  'memory.created': '新增记忆', 'memory.deleted': '删除记忆', 'memory.recorded': '已记录长期记忆' };

function el(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined && text !== null) element.textContent = String(text);
  if (className) element.className = className;
  return element;
}
function button(text, onClick, style) {
  const action = el('button', text, style);
  action.type = 'button';
  action.addEventListener('click', onClick);
  return action;
}
function decorateNav() {
  const icons = {
    'work-nav': '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>',
    'office-nav': '<path d="M4 21V8l8-4 8 4v13"/><path d="M9 21v-6h6v6"/><path d="M4 21h16"/>',
    'idea-nav': '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M8.5 14.5A6 6 0 1 1 15.5 14.5c-.7.6-1.5 1.6-1.5 3.5h-4c0-1.9-.8-2.9-1.5-3.5Z"/>',
    'device-nav': '<rect x="6" y="2.5" width="12" height="19" rx="2.2"/><path d="M10 18.5h4"/><path d="M9 6h6"/>',
    'team-nav': '<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M16 5.5a3 3 0 0 1 0 5.8"/><path d="M17 14.5a5 5 0 0 1 4 5.5"/>',
    'decision-nav': '<path d="M5 21V4"/><path d="M5 5h12l-2.5 4 2.5 4H5"/>',
    'outcome-nav': '<path d="M12 3l2.5 5.2 5.5.8-4 3.9.9 5.6L12 16l-4.9 2.5.9-5.6-4-3.9 5.5-.8z"/>',
    'workflow-nav': '<rect x="3" y="3" width="6" height="6" rx="1.6"/><rect x="15" y="15" width="6" height="6" rx="1.6"/><path d="M6 9v3a3 3 0 0 0 3 3h6"/><path d="M9 3h5a4 4 0 0 1 4 4v8"/>',
    'project-nav': '<path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    'session-nav': '<path d="M4 5h16v11H8l-4 3z"/><path d="M8 9h8"/><path d="M8 12h5"/>',
    'schedule-nav': '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    'memory-nav': '<path d="M6 4h12v17l-6-4-6 4z"/><path d="M9 8h6"/>',
    'settings-nav': '<path d="M4 7h10"/><circle cx="17" cy="7" r="2.5"/><path d="M10 17h10"/><circle cx="7" cy="17" r="2.5"/>',
  };
  for (const [id, path] of Object.entries(icons)) {
    const item = byId(id);
    if (!item) continue;
    const span = el('span', undefined, 'nav-icon');
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + path + '</svg>';
    item.prepend(span);
  }
}
async function api(path, data, key) {
  const options = { headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(data === undefined ? 15_000 : 120_000) };
  if (data !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(data);
  }
  if (key) options.headers['Idempotency-Key'] = key;
  const result = await fetch('/api/v1' + path, options);
  const json = await result.json();
  if (!result.ok) {
    const error = new Error(json.error || '请求失败');
    error.status = result.status;
    throw error;
  }
  return json;
}
function notice(text = '') {
  byId('notice').textContent = text;
  byId('notice').hidden = !text;
}
const offlineSnapshotKey = 'agentos.offline.overview.v1';
function saveOfflineSnapshot(overview) {
  try { localStorage.setItem(offlineSnapshotKey, JSON.stringify({ savedAt: Date.now(), overview })); } catch { /* Storage may be unavailable. */ }
}
function readOfflineSnapshot() {
  try {
    const saved = JSON.parse(localStorage.getItem(offlineSnapshotKey) ?? 'null');
    if (!saved || typeof saved.savedAt !== 'number' || !saved.overview ||
        !Array.isArray(saved.overview.tasks) || !Array.isArray(saved.overview.projects)) return null;
    return saved;
  } catch { return null; }
}
function updateOfflineBanner() {
  const banner = byId('offline-banner');
  if (!banner) return;
  const offline = !state.connected && Boolean(state.overview) && !byId('workspace').hidden;
  banner.hidden = !offline;
  if (offline) {
    const at = state.lastSyncedAt || state.offlineSnapshot;
    banner.textContent = '离线快照：显示最后同步的只读状态' + (at ? '（' + new Date(at).toLocaleString() + '）' : '') +
      '。写操作已冻结，正在自动重连。';
  }
}
function badge(key, stopping) {
  return el('span', stopping ? '正在停止' : labels[key] ?? key, 'state ' + key);
}
function taskBadge(task, stopping) {
  if (task.dependency_blocked && task.state === 'blocked') return el('span', '等待前置任务', 'state blocked');
  return badge(task.state, stopping);
}
function show(view) {
  state.view = view;
  const views = [
    ['work', 'work-nav', '我的工作', '先处理最值得处理的事：待决策、异常和待验收成果都在这里。'],
    ['office', 'office-nav', '办公室', '看看团队现在在忙什么，交付与决策一眼可见。'],
    ['ideas', 'idea-nav', '创意与简报', '随手记下灵感，需要时一键转为任务；每天用真实进展回顾。'],
    ['devices', 'device-nav', '设备', '连接规则、设备凭证和在线状态都从这里管理。'],
    ['teams', 'team-nav', '团队', '让产品、开发、审查组成团队，自动跑完整条交付链。'],
    ['decisions', 'decision-nav', '决策', '所有等你拍板的事项，集中在一处处理。'],
    ['outcomes', 'outcome-nav', '成果', '验收之后的成果，在这里回看、归档和下载补丁。'],
    ['workflows', 'workflow-nav', '工作流', '把 Agent 节点和人工审批串成可复用的流程。'],
    ['projects', 'project-nav', '项目', '管理 Agent 可以访问的本地 Git 仓库。'],
    ['sessions', 'session-nav', '会话', '查看每个会话的上下文和历史，并从已有会话继续。'],
    ['settings', 'settings-nav', '设置', '管理执行器、项目 Agent、渠道、备份与安装。'],
    ['schedules', 'schedule-nav', '定时任务', '让任务自己按时发生，并看清每次触发或跳过的原因。'],
    ['memories', 'memory-nav', '记忆', '把项目约定留给下一次任务，少解释一遍。'],
  ];
  for (const [key, nav, title, caption] of views) {
    byId(key).hidden = view !== key;
    byId(nav).removeAttribute('aria-current');
    if (key === view) {
      byId(nav).setAttribute('aria-current', 'page');
      byId('page-title').textContent = title;
      byId('page-caption').textContent = caption;
    }
  }
  const detail = byId('detail');
  const board = byId(view === 'decisions' ? 'decision-board' : view === 'outcomes' ? 'outcome-board' : 'work-board');
  if (detail.parentElement !== board) board.append(detail);
  if (['schedules', 'settings', 'decisions', 'outcomes', 'teams', 'memories', 'workflows', 'office', 'ideas', 'devices'].includes(view)) void refresh();
  if (view === 'work') autoSelectWorkTask();
}
function actionHint(task) {
  if (task.dependency_blocked) return '等待前置任务完成';
  if (task.state === 'review_required') return '待检查实际改动和未验证项';
  if (task.state === 'blocked' || task.state === 'failed') return task.error ?? '检查执行详情后决定是否返工';
  if (task.state === 'queued') return task.agent_paused ? '等待重新启用 Agent' : '等待可用执行位或同一会话释放';
  if (task.state === 'draft') return '确认 Spec 和 Tickets 后才会执行';
  if (task.state === 'waiting_approval') return '核对将写入隔离副本的文件';
  return null;
}
function renderQueue() {
  const root = byId('queue');
  const focusedTask = root.contains(document.activeElement) ? document.activeElement.dataset.taskId : undefined;
  root.replaceChildren();
  const tasks = state.overview?.tasks ?? [];
  const groups = [
    ['待我处理', (task) => ['review_required', 'blocked', 'failed', 'draft', 'waiting_approval'].includes(task.state) &&
      !task.dependency_blocked, '暂无需要处理的任务。'],
    ['正在推进', (task) => ['running', 'queued'].includes(task.state), '暂无排队或运行中的任务。'],
    ['等待前置任务', (task) => Boolean(task.dependency_blocked), '暂无等待前置任务的任务。'],
    ['历史', (task) => ['completed', 'cancelled'].includes(task.state), '验收或停止的任务会出现在这里。'],
  ];
  for (const [index, [title, matches, empty]] of groups.entries()) {
    const section = el('section', undefined, 'queue-section' + (index === 0 ? ' is-urgent' : ''));
    const matching = tasks.filter(matches);
    const header = el('div', undefined, 'section-head');
    header.append(el('h2', title), el('span', matching.length, 'count'));
    section.append(header);
    if (!matching.length) section.append(el('p', empty, 'empty'));
    for (const task of matching) {
      const row = button(undefined, () => selectTask(task.id), 'row tone-' + toneOf(task.state));
      row.dataset.taskId = task.id;
      if (state.id === task.id) row.setAttribute('aria-current', 'true');
      const stopping = task.run_state === 'running' && Boolean(task.stop_requested);
      row.append(el('strong', task.title), taskBadge(task, stopping),
        el('span', task.project_name ?? '', 'row-meta'));
      const hint = actionHint(task);
      if (hint) row.append(el('span', hint, 'row-hint'));
      section.append(row);
    }
    root.append(section);
  }
  const notifications = state.overview?.notifications ?? [];
  if (notifications.length) {
    const updates = el('details', undefined, 'queue-section activity');
    updates.open = Boolean(state.activityOpen);
    updates.addEventListener('toggle', () => { state.activityOpen = updates.open; });
    updates.append(el('summary', '最近通知'));
    const messages = {
      'run.failed': '执行失败', 'run.interrupted': '执行中断', 'task.review_required': '成果待验收',
      'task.completed': '成果已验收', 'plan.proposed': '方案待确认', 'plan.confirmed': '方案已确认',
      'approval.requested': '写入待审批', 'approval.expired': '审批已过期', 'review.returned': '审查已返回',
    };
    for (const entry of notifications) if (entry.task_id && messages[entry.type]) {
      updates.append(button([messages[entry.type], entry.title].filter(Boolean).join(' · '),
        () => selectTask(entry.task_id), 'row'));
    }
    root.append(updates);
  }
  if (focusedTask) root.querySelector('[data-task-id="' + CSS.escape(focusedTask) + '"]')?.focus({ preventScroll: true });
}
function renderDecisions() {
  const { items, nextOffset } = state.decisions;
  const root = byId('decision-list');
  const active = root.contains(document.activeElement) ? document.activeElement.dataset.decisionTask : undefined;
  const display = {
    approval: ['待写入审批', 'waiting_approval'], plan: ['待确认方案', 'draft'], review: ['待验收成果', 'review_required'],
  };
  root.replaceChildren();
  if (!items.length) root.append(el('p', '此范围没有待处理决策。', 'empty'));
  for (const item of items) {
    const [label, stateClass] = display[item.kind];
    const row = button(undefined, () => selectTask(item.task_id, 'decisions'), 'row');
    row.dataset.decisionTask = item.task_id;
    if (state.id === item.task_id) row.setAttribute('aria-current', 'true');
    const context = item.expires_at !== null ? '到期 ' + new Date(item.expires_at).toLocaleString()
      : item.revision !== null ? '方案 v' + item.revision : '执行结束 ' + new Date(item.requested_at).toLocaleString();
    row.append(el('strong', item.title), el('span', label, 'state ' + stateClass),
      el('span', item.project_name + ' · ' + context, 'row-meta'));
    root.append(row);
  }
  const pages = byId('decision-pages');
  pages.replaceChildren();
  if (state.decisionPrevious.length) pages.append(button('上一页', () => {
    state.decisionOffset = state.decisionPrevious.pop();
    loadDecisionPage(true);
  }, 'quiet'));
  if (nextOffset !== null) pages.append(button('下一页', () => {
    state.decisionPrevious.push(state.decisionOffset);
    state.decisionOffset = nextOffset;
    loadDecisionPage(true);
  }, 'quiet'));
  if (active) (root.querySelector('[data-decision-task="' + CSS.escape(active) + '"]') ?? byId('decision-kind')).focus({ preventScroll: true });
}
function loadDecisionPage(moveFocus = false) {
  state.decisions = undefined;
  byId('decision-list').replaceChildren();
  byId('decision-pages').replaceChildren();
  byId('decision-status').textContent = '正在读取决策…';
  void refreshDecisions().then(() => {
    if (moveFocus && state.view === 'decisions') {
      (byId('decision-list').querySelector('button') ?? byId('decision-kind')).focus();
    }
  });
}
async function refreshDecisions() {
  const request = (state.decisionRequest ?? 0) + 1;
  state.decisionRequest = request;
  state.decisionOffset ??= 0;
  state.decisionPrevious ??= [];
  const query = new URLSearchParams({ offset: state.decisionOffset });
  for (const key of ['project','kind']) {
    const value = byId('decision-' + key).value;
    if (value) query.set(key, value);
  }
  try {
    const value = await api('/decisions?' + query);
    if (state.view !== 'decisions' || state.decisionRequest !== request) return;
    if (!value.items.length && state.decisionPrevious.length) {
      state.decisionOffset = 0;
      state.decisionPrevious = [];
      return refreshDecisions();
    }
    byId('decision-status').textContent = '';
    if (JSON.stringify(state.decisions) !== JSON.stringify(value)) {
      state.decisions = value;
      renderDecisions();
    }
  } catch {
    if (state.view === 'decisions' && state.decisionRequest === request) {
      byId('decision-status').textContent = '暂时无法同步决策。';
    }
  }
}
function outcomeBadge(item) {
  return el('span', item.archivedAt ? '已归档' : labels[item.state] ?? item.state, 'state ' + item.state);
}
function renderOutcomes() {
  const root = byId('outcome-list');
  const active = root.contains(document.activeElement) ? document.activeElement.dataset.outcomeTask : undefined;
  const { items, nextOffset } = state.outcomes ?? { items: [], nextOffset: null };
  root.replaceChildren();
  if (!items.length) root.append(el('p', '此范围暂无成果。验收任务后会出现在这里。', 'empty'));
  for (const item of items) {
    const row = button(undefined, () => selectTask(item.id, 'outcomes'), 'row');
    row.dataset.outcomeTask = item.id;
    if (state.id === item.id) row.setAttribute('aria-current', 'true');
    row.append(el('strong', item.title), outcomeBadge(item),
      el('span', [item.projectName, item.files.length ? item.files.length + ' 个文件' : '无文件改动',
        item.runtime?.label || item.runtime?.id || '执行器',
        new Date(item.endedAt ?? item.createdAt).toLocaleString()].join(' · '), 'row-meta'));
    if (item.summary) row.append(el('span', item.summary, 'row-meta'));
    const passed = item.checks.filter((check) => check.status === 'passed').length;
    const failed = item.checks.filter((check) => check.status === 'failed').length;
    row.append(el('span', '检查：通过 ' + passed + ' · 失败 ' + failed + ' · 未验证 ' + (item.checks.length - passed - failed), 'row-meta'));
    root.append(row);
  }
  const pages = byId('outcome-pages');
  pages.replaceChildren();
  if (state.outcomePrevious.length) pages.append(button('上一页', () => {
    state.outcomeOffset = state.outcomePrevious.pop();
    loadOutcomePage(true);
  }, 'quiet'));
  if (nextOffset !== null) pages.append(button('下一页', () => {
    state.outcomePrevious.push(state.outcomeOffset);
    state.outcomeOffset = nextOffset;
    loadOutcomePage(true);
  }, 'quiet'));
  if (active) (root.querySelector('[data-outcome-task="' + CSS.escape(active) + '"]') ?? byId('outcome-state')).focus({ preventScroll: true });
}
function loadOutcomePage(moveFocus = false) {
  state.outcomes = undefined;
  byId('outcome-list').replaceChildren();
  byId('outcome-pages').replaceChildren();
  byId('outcome-status').textContent = '正在读取成果…';
  void refreshOutcomes().then(() => {
    if (moveFocus && state.view === 'outcomes') {
      (byId('outcome-list').querySelector('button') ?? byId('outcome-state')).focus();
    }
  });
}
async function refreshOutcomes() {
  const request = (state.outcomeRequest ?? 0) + 1;
  state.outcomeRequest = request;
  state.outcomeOffset ??= 0;
  state.outcomePrevious ??= [];
  const query = new URLSearchParams({ offset: state.outcomeOffset });
  const project = byId('outcome-project').value;
  if (project) query.set('project', project);
  const filter = byId('outcome-state').value;
  if (filter === 'pending') query.set('state', 'review_required');
  else if (filter === 'accepted') {
    query.set('state', 'completed');
    query.set('archived', 'false');
  } else if (filter === 'archived') query.set('archived', 'true');
  else query.set('archived', 'false');
  try {
    const value = await api('/outcomes?' + query);
    if (state.view !== 'outcomes' || state.outcomeRequest !== request) return;
    if (!value.items.length && state.outcomePrevious.length) {
      state.outcomeOffset = 0;
      state.outcomePrevious = [];
      return refreshOutcomes();
    }
    byId('outcome-status').textContent = '';
    if (JSON.stringify(state.outcomes) !== JSON.stringify(value)) {
      state.outcomes = value;
      renderOutcomes();
    }
  } catch {
    if (state.view === 'outcomes' && state.outcomeRequest === request) {
      byId('outcome-status').textContent = '暂时无法同步成果。';
    }
  }
}
function resetOutcomePage() {
  state.outcomeOffset = 0;
  state.outcomePrevious = [];
  loadOutcomePage(true);
}
const workflowNodeLabels = { pending: '等待', waiting_approval: '等待审批', running: '运行中', succeeded: '已完成',
  failed: '失败', skipped: '已跳过', cancelled: '已取消' };
const workflowRunLabels = { running: '运行中', completed: '已完成', failed: '失败' };
function workflowDepths(graph) {
  const byKey = new Map(graph.nodes.map((node) => [node.key, node]));
  const memo = new Map();
  const depthOf = (key, seen) => {
    if (memo.has(key)) return memo.get(key);
    if (seen.has(key)) return 0;
    const node = byKey.get(key);
    if (!node) return 0;
    seen.add(key);
    let depth = 0;
    for (const dependency of node.dependsOn ?? []) depth = Math.max(depth, depthOf(dependency, new Set(seen)) + 1);
    memo.set(key, depth);
    return depth;
  };
  const levels = [];
  for (const node of graph.nodes) {
    const depth = depthOf(node.key, new Set());
    (levels[depth] ??= []).push(node);
  }
  return levels.filter(Boolean);
}
function renderWorkflowGraph(container, graph, run) {
  container.replaceChildren();
  if (!graph) {
    container.append(el('p', '尚未保存流程图。', 'empty'));
    return;
  }
  const states = new Map((run?.nodes ?? []).map((node) => [node.key, node]));
  const flow = el('div', undefined, 'workflow-flow');
  workflowDepths(graph).forEach((nodes, index) => {
    if (index) flow.append(el('div', '→', 'workflow-arrow'));
    const level = el('div', undefined, 'workflow-level');
    for (const node of nodes) {
      const stateNode = states.get(node.key);
      const card = el('article', undefined, 'workflow-node');
      card.dataset.workflowNodeKey = node.key;
      const status = stateNode ? workflowNodeLabel(stateNode.state) : node.type === 'approval' ? '人工审批' : 'Agent';
      card.append(el('strong', node.title), el('span', status, 'state ' + (stateNode?.state ?? node.type)),
        el('span', node.key + ' · ' + (node.type === 'approval' ? '人工审批节点' : 'Agent 任务节点'), 'field-note'));
      if (node.dependsOn?.length) card.append(el('span', '前置：' + node.dependsOn.join('、'), 'row-meta'));
      if (node.type === 'agent') {
        card.append(el('span', '文件：' + node.paths.join('、'), 'row-meta'));
        if (node.requireApproval) card.append(el('span', '写入前需要审批', 'field-note'));
      } else if (node.description) card.append(el('span', node.description, 'field-note'));
      if (stateNode?.taskState) card.append(el('span', '子任务：' + (labels[stateNode.taskState] ?? stateNode.taskState), 'field-note'));
      if (stateNode?.error) card.append(el('span', stateNode.error, 'field-note'));
      if (stateNode?.taskId) card.append(button('打开任务', () => selectTask(stateNode.taskId), 'quiet'));
      level.append(card);
    }
    flow.append(level);
  });
  container.append(flow);
}
function workflowNodeLabel(value) {
  return workflowNodeLabels[value] ?? value;
}
function renderWorkflowList() {
  const root = byId('workflow-list');
  root.replaceChildren();
  byId('workflow-create').disabled = Boolean(state.overview?.inspection) || !(state.overview?.projects?.length);
  if (!state.workflows.length) {
    root.append(el('p', '还没有工作流。新建一个 DAG，把 Agent 任务和人工审批串起来。', 'empty'));
    return;
  }
  for (const workflow of state.workflows) {
    const row = button(undefined, () => selectWorkflow(workflow.id), 'row');
    row.dataset.workflowId = workflow.id;
    if (state.workflowId === workflow.id) row.setAttribute('aria-current', 'true');
    row.append(el('strong', workflow.name),
      el('span', workflow.activeVersionNo ? '已发布 v' + workflow.activeVersionNo : '未发布', 'state ' + (workflow.activeVersionNo ? 'completed' : 'draft')),
      el('span', [workflow.projectName, '最新 v' + workflow.latestVersionNo,
        '更新 ' + new Date(workflow.updatedAt).toLocaleString()].join(' · '), 'row-meta'));
    root.append(row);
  }
}
function renderWorkflowDetail() {
  const root = byId('workflow-detail');
  root.replaceChildren();
  if (!state.workflow) {
    root.append(el('p', '选择或新建一个工作流，查看版本和流程图。', 'empty'));
    return;
  }
  const workflow = state.workflow;
  const versions = state.workflowVersions ?? [];
  const latest = versions[0];
  const active = versions.find((version) => version.versionNo === workflow.activeVersionNo);
  const writable = !state.overview?.inspection;
  const panel = el('section', undefined, 'detail');
  panel.append(el('h2', workflow.name));
  const status = el('div', undefined, 'status-line');
  status.append(el('span', active ? '当前发布 v' + active.versionNo : '尚未发布', 'state ' + (active ? 'completed' : 'draft')),
    el('span', workflow.projectName, 'field-note'));
  panel.append(status);
  panel.append(el('p', '工作流只调度普通任务和人工审批；不会绕过任务的写入审批或验收。', 'field-note'));
  const actions = el('div', undefined, 'actions');
  const edit = button('编辑为新版本', () => openWorkflowEditor(workflow), 'quiet');
  edit.disabled = !writable;
  const run = button('运行当前版本', (event) => runWorkflow(workflow.id, event.currentTarget), 'primary');
  run.disabled = !writable || !active;
  actions.append(edit, run);
  panel.append(actions);
  const versionSection = el('section');
  versionSection.append(el('h3', '版本'));
  for (const version of versions) {
    const row = el('div', undefined, 'workflow-version-row');
    row.append(el('strong', 'v' + version.versionNo),
      el('span', version.versionNo === workflow.activeVersionNo ? '当前发布' : version.publishedAt ? '已发布过' : '草稿', 'field-note'));
    if (version.publishedAt) row.append(el('span', '发布 ' + new Date(version.publishedAt).toLocaleString(), 'field-note'));
    if (version.versionNo !== workflow.activeVersionNo) {
      const publish = button('发布 v' + version.versionNo, (event) => publishWorkflow(workflow.id, version.versionNo, event.currentTarget), 'quiet');
      publish.disabled = Boolean(state.overview?.inspection);
      row.append(publish);
    }
    versionSection.append(row);
  }
  panel.append(versionSection);
  const graphSection = el('section');
  graphSection.append(el('h3', '流程图' + (latest ? ' · 最新 v' + latest.versionNo : '')));
  if (latest) {
    const graph = el('div');
    renderWorkflowGraph(graph, latest.graph, null);
    graphSection.append(graph);
  }
  panel.append(graphSection);
  root.append(panel);
}
function renderWorkflowRuns() {
  const root = byId('workflow-runs');
  root.replaceChildren();
  if (!state.workflowId) {
    root.append(el('p', '选择工作流后查看运行记录。', 'empty'));
    return;
  }
  if (!state.workflowRuns.length) {
    root.append(el('p', '还没有运行记录。发布版本后点击「运行当前版本」。', 'empty'));
    return;
  }
  for (const run of state.workflowRuns) {
    const article = el('article', undefined, 'workflow-run');
    const head = el('div', undefined, 'workflow-run-head');
    head.append(el('strong', '运行 ' + run.id.slice(0, 8)),
      el('span', workflowRunLabels[run.state] ?? run.state, 'state ' + (run.state === 'running' ? 'running' : run.state === 'completed' ? 'completed' : 'failed')),
      el('span', 'v' + run.versionNo + ' · 开始 ' + new Date(run.startedAt).toLocaleString() +
        (run.endedAt ? ' · 结束 ' + new Date(run.endedAt).toLocaleString() : ''), 'field-note'));
    article.append(head);
    const nodeWrap = el('div', undefined, 'workflow-run-nodes');
    for (const node of run.nodes) {
      const entry = el('div', undefined, 'workflow-run-node');
      const line = el('div', undefined, 'status-line');
      line.append(el('strong', node.title), el('span', workflowNodeLabel(node.state), 'state ' + node.state));
      entry.append(line, el('span', (node.type === 'approval' ? '人工审批' : 'Agent 任务') + ' · ' + node.key, 'field-note'));
      if (node.taskId) entry.append(button('查看任务' + (node.taskState ? ' · ' + (labels[node.taskState] ?? node.taskState) : ''),
        () => selectTask(node.taskId), 'quiet'));
      if (node.state === 'waiting_approval') {
        entry.append(button('批准', (event) => workflowNodeAction(run.id, node.key, 'approve', event.currentTarget), 'primary'),
          button('拒绝', (event) => workflowNodeAction(run.id, node.key, 'reject', event.currentTarget), 'quiet'));
      }
      if (node.error) entry.append(el('span', node.error, 'field-note'));
      nodeWrap.append(entry);
    }
    article.append(nodeWrap);
    root.append(article);
  }
}
function renderWorkflows() {
  renderWorkflowList();
  renderWorkflowDetail();
  renderWorkflowRuns();
}
function selectWorkflow(id) {
  state.workflowId = id;
  state.workflow = null;
  state.workflowVersions = [];
  state.workflowRuns = [];
  renderWorkflows();
  void refreshWorkflows();
}
async function refreshWorkflows() {
  if (state.view !== 'workflows') return;
  const request = (state.workflowRequest ?? 0) + 1;
  state.workflowRequest = request;
  try {
    const list = await api('/workflows');
    if (state.view !== 'workflows' || state.workflowRequest !== request) return;
    state.workflows = list.workflows;
    if (state.workflowId && !state.workflows.some((workflow) => workflow.id === state.workflowId)) state.workflowId = null;
    if (!state.workflowId && state.workflows.length) state.workflowId = state.workflows[0].id;
    if (state.workflowId) {
      const [detail, runs] = await Promise.all([
        api('/workflows/' + state.workflowId),
        api('/workflow-runs?workflow=' + encodeURIComponent(state.workflowId)),
      ]);
      if (state.view !== 'workflows' || state.workflowRequest !== request) return;
      state.workflow = detail.workflow;
      state.workflowVersions = detail.versions;
      state.workflowRuns = runs.runs;
    } else {
      state.workflow = null;
      state.workflowVersions = [];
      state.workflowRuns = [];
    }
    byId('workflow-status').textContent = '';
    renderWorkflows();
  } catch (error) {
    if (state.view === 'workflows' && state.workflowRequest === request) {
      byId('workflow-status').textContent = error.message;
    }
  }
}
async function runWorkflow(id, trigger) {
  trigger.disabled = true;
  try {
    await api('/workflows/' + id + '/run', {}, crypto.randomUUID());
    notice('工作流已开始运行。');
    await refresh(true);
  } catch (error) {
    notice(error.message);
  } finally {
    trigger.disabled = false;
  }
}
async function publishWorkflow(id, versionNo, trigger) {
  trigger.disabled = true;
  try {
    await api('/workflows/' + id + '/publish', { versionNo });
    notice('已发布 v' + versionNo + '。');
    await refresh(true);
  } catch (error) {
    notice(error.message);
  } finally {
    trigger.disabled = false;
  }
}
async function workflowNodeAction(runId, nodeKey, command, trigger) {
  trigger.disabled = true;
  try {
    await api('/workflow-runs/' + runId, { command, nodeKey });
    notice(command === 'approve' ? '已批准人工节点。' : '已拒绝人工节点。');
    await refresh(true);
  } catch (error) {
    notice(error.message);
  } finally {
    trigger.disabled = false;
  }
}
function workflowField(labelText, tag, field, attributes = {}) {
  const label = el('label', labelText);
  const input = el(tag);
  input.dataset.field = field;
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'options') {
      for (const [text, optionValue] of value) input.append(new Option(text, optionValue));
    } else if (name in input) input[name] = value;
    else input.setAttribute(name, value);
  }
  label.append(input);
  return { label, input };
}
function fillWorkflowAgentSelect(select, selected) {
  const choices = [new Option('默认（按路由选择）', '')];
  const seen = new Set();
  for (const agent of state.overview?.agents ?? []) {
    if (agent.role !== 'developer' || !agent.enabled) continue;
    const value = agent.id + ':' + agent.version;
    seen.add(value);
    choices.push(new Option(agent.name + ' · v' + agent.version, value));
  }
  if (selected && !seen.has(selected)) choices.push(new Option('原绑定 Agent · v' + selected.split(':').pop(), selected));
  select.replaceChildren(...choices);
  select.value = selected ?? '';
}
function renumberWorkflowNodes() {
  [...byId('workflow-nodes').querySelectorAll('[data-workflow-node]')].forEach((fieldset, index) => {
    const label = fieldset.querySelector('[data-node-number]');
    if (label) label.textContent = '节点 ' + (index + 1);
  });
}
function addWorkflowNodeEditor(node = {}) {
  const root = byId('workflow-nodes');
  const fieldset = el('fieldset', undefined, 'workflow-node-edit');
  fieldset.dataset.workflowNode = '';
  const legend = el('legend');
  const number = el('span', '节点 ' + (root.querySelectorAll('[data-workflow-node]').length + 1));
  number.dataset.nodeNumber = '';
  const remove = button('移除', () => { fieldset.remove(); renumberWorkflowNodes(); }, 'quiet');
  legend.append(number, ' ', remove);
  fieldset.append(legend);
  const grid = el('div', undefined, 'workflow-node-grid');
  const keyField = workflowField('Key', 'input', 'key', { required: true, maxLength: 32, placeholder: 'build' });
  const typeLabel = el('label', '类型');
  const typeSelect = el('select');
  typeSelect.dataset.field = 'type';
  typeSelect.append(new Option('Agent 任务', 'agent'), new Option('人工审批', 'approval'));
  typeSelect.value = node.type ?? 'agent';
  typeLabel.append(typeSelect);
  grid.append(keyField.label, typeLabel);
  fieldset.append(grid);
  const titleField = workflowField('标题', 'input', 'title', { required: true, maxLength: 120 });
  const dependencyField = workflowField('前置节点（逗号分隔）', 'input', 'dependsOn', { maxLength: 400, placeholder: '例如：build, review' });
  const descriptionField = workflowField('说明 / 任务描述', 'textarea', 'description', { rows: 3, maxLength: 4000 });
  const errorField = workflowField('失败策略', 'select', 'onError', { options: [['失败并停止工作流', 'fail'], ['跳过此节点', 'skip']] });
  fieldset.append(titleField.label, dependencyField.label, descriptionField.label, errorField.label);
  const agentFields = el('div', undefined, 'workflow-agent-fields');
  agentFields.dataset.agentFields = '';
  const pathsField = workflowField('文件（每行一个，相对仓库根目录）', 'textarea', 'paths', { rows: 2, maxLength: 4000, placeholder: 'README.md' });
  const acceptanceField = workflowField('验收标准（选填）', 'textarea', 'acceptance', { rows: 2, maxLength: 4000 });
  const agentLabel = el('label', '项目 Agent（选填）');
  const agentSelect = el('select');
  agentSelect.dataset.field = 'agent';
  agentLabel.append(agentSelect);
  const approvalLabel = el('label', undefined, 'checkbox');
  const approvalCheck = el('input');
  approvalCheck.type = 'checkbox';
  approvalCheck.dataset.field = 'requireApproval';
  approvalLabel.append(approvalCheck, document.createTextNode('写入前需要审批'));
  agentFields.append(pathsField.label, acceptanceField.label, agentLabel, approvalLabel);
  fieldset.append(agentFields);
  const keyInput = keyField.input;
  const type = node.type ?? 'agent';
  keyInput.value = node.key ?? 'node' + (root.querySelectorAll('[data-workflow-node]').length + 1);
  titleField.input.value = node.title ?? '';
  dependencyField.input.value = (node.dependsOn ?? []).join(', ');
  descriptionField.input.value = node.description ?? '';
  errorField.input.value = node.onError ?? 'fail';
  pathsField.input.value = (node.paths ?? []).join('\n');
  acceptanceField.input.value = node.acceptance ?? '';
  approvalCheck.checked = Boolean(node.requireApproval);
  fillWorkflowAgentSelect(agentSelect, node.agent ? node.agent.id + ':' + node.agent.version : '');
  agentFields.hidden = type !== 'agent';
  typeSelect.addEventListener('change', () => { agentFields.hidden = typeSelect.value !== 'agent'; });
  root.append(fieldset);
}
function openWorkflowEditor(workflow) {
  const form = byId('workflow-form');
  form.reset();
  byId('workflow-nodes').replaceChildren();
  byId('workflow-error').textContent = '';
  state.workflowEdit = { id: workflow?.id ?? null };
  byId('workflow-dialog-title').textContent = workflow ? '编辑为新版本 · ' + workflow.name : '新建工作流';
  byId('workflow-name-label').hidden = Boolean(workflow);
  byId('workflow-project-label').hidden = Boolean(workflow);
  const projectSelect = byId('workflow-project');
  if (workflow) {
    form.elements.name.value = workflow.name;
    projectSelect.replaceChildren(new Option(workflow.projectName, workflow.projectId));
    projectSelect.value = workflow.projectId;
    projectSelect.disabled = true;
  } else {
    const projects = state.overview?.projects ?? [];
    projectSelect.replaceChildren(...projects.map((project) => new Option(project.name, project.id)));
    if (projects.length) projectSelect.value = projects[0].id;
    projectSelect.disabled = false;
  }
  const graph = workflow ? state.workflowVersions?.[0]?.graph : null;
  const nodes = graph?.nodes?.length ? graph.nodes : [{ key: 'first', type: 'agent' }];
  for (const node of nodes) addWorkflowNodeEditor(node);
  byId('workflow-add-node').disabled = Boolean(state.overview?.inspection);
  byId('workflow-dialog').showModal();
  if (workflow) byId('workflow-nodes').querySelector('[data-field="key"]')?.focus();
  else form.elements.name.focus();
}
const officeActiveStates = new Set(['queued', 'starting', 'running', 'waiting_approval']);
const officeDecisionLabels = { approval: '写入审批', plan: '方案确认', review: '成果验收' };
function officeStatus(tasks, enabled = true) {
  if (!enabled) return ['已停用', 'off'];
  if (tasks.some((task) => task.state === 'waiting_approval')) return ['等待审批', 'waiting'];
  if (tasks.some((task) => task.state === 'running' || task.state === 'starting')) return ['工作中', 'working'];
  if (tasks.length) return ['排队中', 'queued'];
  return ['待命', 'idle'];
}
function renderOfficeSeat(agent, tasks) {
  const publicSeat = !agent;
  const name = publicSeat ? '公共调度台' : agent.name;
  const role = publicSeat ? '未绑定 Agent 的任务' : (roleLabels[agent.role] ?? agent.role);
  const [status, state] = officeStatus(tasks, publicSeat ? true : Boolean(agent.enabled));
  const seat = el('article', undefined, 'office-seat is-' + state);
  if (publicSeat) seat.dataset.officePublic = 'true';
  else seat.dataset.agentId = agent.id;
  const head = el('div', undefined, 'office-seat-head');
  const avatar = el('span', Array.from(name)[0] ?? 'A', 'office-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  const identity = el('div');
  identity.append(el('strong', name),
    el('span', [role, publicSeat ? null : agent.projectName, publicSeat ? null : agent.runtimeId].filter(Boolean).join(' · '), 'field-note'));
  head.append(avatar, identity);
  seat.append(head);
  const line = el('div', undefined, 'office-seat-status');
  line.append(el('span', undefined, 'office-status-dot'),
    el('span', status + (tasks.length > 1 ? ' · ' + tasks.length + ' 个任务' : '')));
  seat.append(line);
  if (tasks.length) {
    const links = el('div', undefined, 'office-task-links');
    for (const task of tasks.slice(0, 4)) {
      links.append(button(task.title + ' · ' + (labels[task.state] ?? task.state), () => selectTask(task.id), 'quiet'));
    }
    if (tasks.length > 4) links.append(el('span', '另有 ' + (tasks.length - 4) + ' 个任务', 'field-note'));
    seat.append(links);
  }
  return seat;
}
function updateOfficeMotion() {
  const office = byId('office');
  if (!office) return;
  office.classList.toggle('office-static', Boolean(state.officeStatic));
  office.classList.toggle('office-paused', document.hidden);
}
async function refreshOffice() {
  if (state.view !== 'office') return;
  const request = (state.officeRequest ?? 0) + 1;
  state.officeRequest = request;
  try {
    const value = await api('/office');
    if (state.view !== 'office' || state.officeRequest !== request) return;
    state.office = value;
    renderOffice();
    byId('office-sync').textContent = '最后同步 ' + new Date(value.generatedAt).toLocaleTimeString();
  } catch {
    if (state.view === 'office' && state.officeRequest === request) {
      byId('office-sync').textContent = '暂时无法同步办公室。';
    }
  }
}
function renderOffice() {
  const office = state.office;
  if (!office) return;
  updateOfficeMotion();
  const active = office.tasks.filter((task) => officeActiveStates.has(task.state));
  const agentIds = new Set(office.agents.map((agent) => agent.id));
  const agentRoot = byId('office-agents');
  agentRoot.replaceChildren();
  for (const agent of office.agents) {
    agentRoot.append(renderOfficeSeat(agent, active.filter((task) => task.agentId === agent.id)));
  }
  const publicTasks = active.filter((task) => !task.agentId || !agentIds.has(task.agentId));
  if (publicTasks.length) agentRoot.append(renderOfficeSeat(null, publicTasks));
  if (!agentRoot.childNodes.length) {
    const empty = el('div');
    empty.append(el('p', '暂无真实 Agent 或活跃任务。到设置中创建 Agent 后，工位区会出现固定成员。', 'empty'),
      button('打开设置', () => show('settings'), 'quiet'));
    agentRoot.append(empty);
  }

  const deliverablesRoot = byId('office-deliverables');
  deliverablesRoot.replaceChildren();
  const deliverables = office.tasks.filter((task) => task.state === 'review_required').slice(0, 8);
  if (!deliverables.length) deliverablesRoot.append(el('p', '暂无待验收成果。', 'empty'));
  for (const task of deliverables) {
    const row = button(undefined, () => selectTask(task.id), 'row');
    row.append(el('strong', task.title), badge(task.state),
      el('span', [task.projectName, task.agentName ?? '未绑定 Agent'].join(' · '), 'row-meta'));
    deliverablesRoot.append(row);
  }

  const decisionsRoot = byId('office-decisions');
  decisionsRoot.replaceChildren();
  const decisions = (office.decisions ?? []).slice(0, 8);
  if (!decisions.length) decisionsRoot.append(el('p', '暂无待处理决策。', 'empty'));
  for (const item of decisions) {
    const row = button(undefined, () => selectTask(item.task_id, 'decisions'), 'row');
    row.append(el('strong', item.title), el('span', officeDecisionLabels[item.kind] ?? item.kind, 'field-note'),
      el('span', item.project_name, 'row-meta'));
    decisionsRoot.append(row);
  }

  const recentRoot = byId('office-recent');
  recentRoot.replaceChildren();
  const recent = office.tasks.filter((task) => task.state === 'completed' && !task.archived).slice(0, 6);
  if (!recent.length) recentRoot.append(el('p', '暂无已验收交付。', 'empty'));
  for (const task of recent) {
    const row = button(undefined, () => selectTask(task.id), 'row');
    row.append(el('strong', task.title), badge(task.state),
      el('span', [task.projectName, task.agentName ?? '未绑定 Agent'].join(' · '), 'row-meta'));
    recentRoot.append(row);
  }

  const activityRoot = byId('office-activity');
  activityRoot.replaceChildren();
  const events = office.recentEvents ?? [];
  if (!events.length) activityRoot.append(el('p', '暂无最近事件。', 'empty'));
  for (const event of [...events].reverse()) {
    const line = el('div', undefined, 'office-event');
    line.append(el('span', new Date(event.occurredAt).toLocaleTimeString(), 'field-note'),
      el('strong', eventLabels[event.type] ?? event.type));
    if (event.taskId) line.append(button(event.taskTitle ?? event.taskId, () => selectTask(event.taskId), 'quiet'));
    activityRoot.append(line);
  }
}
async function refreshIdeas() {
  if (state.view !== 'ideas') return;
  const request = (state.ideaRequest ?? 0) + 1;
  state.ideaRequest = request;
  try {
    const [ideasResult, briefingResult, historyResult, scheduleResult] = await Promise.all([
      api('/ideas'), api('/briefing'), api('/briefings'), api('/briefing/schedule'),
    ]);
    if (state.view !== 'ideas' || state.ideaRequest !== request) return;
    state.ideas = ideasResult.ideas;
    state.briefing = briefingResult;
    state.briefingHistory = historyResult.briefings;
    state.briefingSchedule = scheduleResult;
    const editingSchedule = [byId('briefing-schedule-enabled'), byId('briefing-schedule-time'),
      byId('briefing-schedule-save')].includes(document.activeElement);
    if (!editingSchedule) applyBriefingScheduleControls(scheduleResult);
    byId('idea-status').textContent = '';
    renderIdeas();
    renderBriefing();
  } catch (error) {
    if (state.view === 'ideas' && state.ideaRequest === request) {
      byId('idea-status').textContent = error.message;
      byId('briefing-status').textContent = '暂时无法生成简报。';
    }
  }
}
function renderIdeas() {
  byId('idea-save').disabled = Boolean(state.overview?.inspection);
  const root = byId('idea-list');
  root.replaceChildren();
  if (!state.ideas.length) {
    root.append(el('p', '还没有创意草稿。先记下一条灵感，确认后再转为任务。', 'empty'));
    return;
  }
  for (const idea of state.ideas) {
    const entry = el('article', undefined, 'idea-entry');
    entry.append(el('p', idea.body, 'idea-body'));
    const meta = [idea.projectName ?? '未指定项目', idea.state === 'converted' ? '已转为任务' : '草稿',
      new Date(idea.createdAt).toLocaleString()];
    entry.append(el('p', meta.join(' · '), 'field-note'));
    const actions = el('div', undefined, 'actions');
    if (idea.state === 'draft') {
      const convert = button('转为任务', () => openTaskForm(null, idea), 'quiet');
      convert.disabled = Boolean(state.overview?.inspection);
      actions.append(convert);
    }
    if (idea.convertedTaskId) actions.append(button('查看任务', () => selectTask(idea.convertedTaskId), 'quiet'));
    if (actions.childNodes.length) entry.append(actions);
    root.append(entry);
  }
}
function briefingTaskRows(items, stateClass, stateLabel, detailKey, emptyText) {
  const list = el('div');
  if (!items.length) {
    list.append(el('p', emptyText, 'empty'));
    return list;
  }
  for (const item of items) {
    const row = button(undefined, () => selectTask(item.id), 'row');
    row.append(el('strong', item.title), el('span', stateLabel, 'state ' + stateClass),
      el('span', [item.projectName, item[detailKey]].filter(Boolean).join(' · '), 'row-meta'));
    list.append(row);
  }
  return list;
}
function applyBriefingScheduleControls(schedule) {
  byId('briefing-schedule-enabled').checked = Boolean(schedule.enabled);
  byId('briefing-schedule-time').value = schedule.timeOfDay;
  byId('briefing-schedule-status').textContent = schedule.enabled
    ? '已启用 · 每天 ' + schedule.timeOfDay + (schedule.lastGeneratedDate ? ' · 最近生成 ' + schedule.lastGeneratedDate : '')
    : '未启用';
}
function displayedBriefing() {
  return state.briefingSavedDate && state.savedBriefing ? state.savedBriefing : state.briefing;
}
function renderBriefingHistory() {
  const root = byId('briefing-history');
  root.replaceChildren();
  const items = state.briefingHistory ?? [];
  if (!items.length) {
    root.append(el('p', '还没有保存的简报。点击「保存当前」或启用每日自动生成。', 'empty'));
    return;
  }
  for (const item of items) {
    const row = el('div', undefined, 'briefing-history-item');
    const open = button((state.briefingSavedDate === item.date ? '● ' : '') + item.date + ' · ' +
      (item.trigger === 'scheduled' ? '自动' : '手动'), () => { void openSavedBriefing(item.date); }, 'quiet');
    row.append(open, el('span', '生成 ' + new Date(item.generatedAt).toLocaleString(), 'field-note'));
    const counts = item.counts ?? {};
    row.append(el('span', '已验收 ' + (counts.completed ?? 0) + ' · 待验收 ' + (counts.awaitingAcceptance ?? 0) +
      ' · 待决策 ' + (counts.decisions ?? 0), 'field-note'));
    root.append(row);
  }
}
async function openSavedBriefing(date) {
  try {
    const saved = await api('/briefings/' + encodeURIComponent(date));
    state.savedBriefing = saved;
    state.briefingSavedDate = saved.date ?? date;
    renderBriefing();
  } catch (error) {
    notice(error.message);
  }
}
function renderBriefing() {
  const root = byId('briefing-body');
  root.replaceChildren();
  const saved = Boolean(state.briefingSavedDate && state.savedBriefing);
  const data = saved ? state.savedBriefing : state.briefing;
  byId('briefing-copy').disabled = !data;
  byId('briefing-download').disabled = !data;
  byId('briefing-save').disabled = saved || !state.briefing || Boolean(state.overview?.inspection);
  renderBriefingHistory();
  if (!data) {
    byId('briefing-status').textContent = '暂时无法生成简报。';
    return;
  }
  byId('briefing-status').textContent = saved
    ? '历史快照：' + new Date(data.generatedAt).toLocaleString() + (data.trigger === 'scheduled' ? ' · 自动生成' : ' · 手动保存')
    : '实时简报：' + new Date(data.generatedAt).toLocaleString();
  if (saved) {
    const banner = el('div', undefined, 'briefing-saved-banner');
    banner.append(el('span', '历史快照', 'field-note'),
      button('查看实时简报', () => { state.savedBriefing = null; state.briefingSavedDate = null; renderBriefing(); }, 'quiet'));
    root.append(banner);
  }
  const counts = data.counts ?? {};
  const summary = el('div', undefined, 'briefing-counts');
  const tiles = [
    ['已验收', counts.completed ?? 0], ['待验收', counts.awaitingAcceptance ?? 0],
    ['失败', counts.failed ?? 0], ['待决策', counts.decisions ?? 0],
    ['运行 / 排队', (counts.running ?? 0) + (counts.starting ?? 0) + (counts.queued ?? 0)],
    ['创意草稿', counts.draftIdeas ?? 0],
  ];
  for (const [label, value] of tiles) {
    const tile = el('div', undefined, 'briefing-count');
    tile.append(el('strong', value), el('span', label, 'field-note'));
    summary.append(tile);
  }
  root.append(summary);
  const section = (title, content) => {
    const block = el('section', undefined, 'briefing-section');
    block.append(el('h3', title), content);
    return block;
  };
  root.append(section('今日已验收成果（' + data.completed.length + '）',
    briefingTaskRows(data.completed, 'completed', '已验收', 'summary', '今日暂无已验收成果。')));
  root.append(section('待验收（' + data.awaitingAcceptance.length + '）',
    briefingTaskRows(data.awaitingAcceptance, 'review_required', '待验收', 'summary', '暂无待验收成果。')));
  root.append(section('失败任务（' + data.failed.length + '）',
    briefingTaskRows(data.failed, 'failed', '失败', 'error', '暂无失败任务。')));
  const decisions = el('div');
  if (!data.decisions.length) decisions.append(el('p', '暂无待处理决策。', 'empty'));
  for (const item of data.decisions) {
    const row = button(undefined, () => selectTask(item.task_id, 'decisions'), 'row');
    row.append(el('strong', item.title), el('span', officeDecisionLabels[item.kind] ?? item.kind, 'field-note'),
      el('span', item.project_name, 'row-meta'));
    decisions.append(row);
  }
  root.append(section('待决策（' + data.decisions.length + '）', decisions));
  const steps = el('ol');
  for (const step of data.nextSteps) steps.append(el('li', step));
  root.append(section('下一步', steps));
}
async function refreshDevices() {
  if (state.view !== 'devices') return;
  const request = (state.deviceRequest ?? 0) + 1;
  state.deviceRequest = request;
  try {
    const { devices } = await api('/devices');
    if (state.view !== 'devices' || state.deviceRequest !== request) return;
    state.devices = devices;
    byId('device-status').textContent = '';
    renderDevices();
  } catch (error) {
    if (state.view === 'devices' && state.deviceRequest === request) {
      byId('device-status').textContent = error.message;
    }
  }
}
const deviceStateLabels = { pending: '等待确认', confirmed: '已确认 · 等待设备领取凭证',
  active: '已启用', revoked: '已撤销' };
const deviceKindLabels = { stackchan: 'StackChan', remote: '遥控器', simulator: '模拟器' };
function renderDevices() {
  byId('device-code-create').disabled = Boolean(state.overview?.inspection);
  byId('device-code-value').textContent = state.deviceCode?.code ?? '';
  if (state.deviceCode) {
    byId('device-code-status').textContent = '有效期至 ' + new Date(state.deviceCode.expiresAt).toLocaleTimeString() + '；仅可使用一次。';
  }
  const root = byId('device-list');
  root.replaceChildren();
  if (!state.devices.length) {
    root.append(el('p', '还没有设备。先生成配对码，再由设备提交配对请求。', 'empty'));
    return;
  }
  const writable = !state.overview?.inspection;
  for (const device of state.devices) {
    const card = el('article', undefined, 'device-card');
    const head = el('div', undefined, 'status-line');
    const stateClass = device.state === 'active' ? 'completed' : device.state === 'revoked' ? 'failed' : 'draft';
    head.append(el('strong', device.name), el('span', deviceStateLabels[device.state] ?? device.state, 'state ' + stateClass));
    card.append(head);
    const meta = [deviceKindLabels[device.kind] ?? device.kind, '固件 ' + device.firmware,
      ...(device.capabilities?.length ? ['能力 ' + device.capabilities.join('、')] : [])];
    card.append(el('p', meta.join(' · '), 'field-note'));
    let sync = '';
    if (device.state === 'active') {
      sync = device.online ? '在线' : device.lastSeenAt
        ? '离线 · 最后心跳 ' + new Date(device.lastSeenAt).toLocaleString() : '尚未连接';
    } else if (device.state === 'confirmed') sync = '等待设备领取凭证';
    else if (device.state === 'pending') sync = '等待工作台确认';
    else if (device.state === 'revoked') sync = device.revokedAt ? '撤销于 ' + new Date(device.revokedAt).toLocaleString() : '已撤销';
    card.append(el('p', '创建 ' + new Date(device.createdAt).toLocaleString() + (sync ? ' · ' + sync : ''), 'field-note'));
    const actions = el('div', undefined, 'actions');
    if (writable && device.state === 'pending') {
      actions.append(button('确认设备', (event) => deviceAction(device, 'confirm', event.currentTarget), 'primary'));
    }
    if (writable && ['pending', 'confirmed', 'active'].includes(device.state)) {
      actions.append(button('撤销', (event) => deviceAction(device, 'revoke', event.currentTarget), 'quiet'));
    }
    if (actions.childNodes.length) card.append(actions);
    root.append(card);
  }
}
async function deviceAction(device, command, trigger) {
  if (command === 'revoke' && !window.confirm('撤销设备「' + device.name + '」？撤销后设备凭证立即失效。')) return;
  trigger.disabled = true;
  try {
    await api('/devices/' + device.id, { command });
    notice(command === 'confirm' ? '设备已确认，等待设备领取凭证。' : '设备已撤销。');
    await refreshDevices();
  } catch (error) {
    notice(error.message);
    trigger.disabled = false;
  }
}
async function createDeviceCode(trigger) {
  trigger.disabled = true;
  try {
    state.deviceCode = await api('/device-pairing-codes', {});
    notice('配对码已生成，5 分钟内有效。');
    renderDevices();
  } catch (error) {
    notice(error.message);
  } finally {
    trigger.disabled = Boolean(state.overview?.inspection);
  }
}
function workFocusGroups() {
  const tasks = (state.overview?.tasks ?? []).filter((task) => !task.child_task);
  return {
    tasks,
    review: tasks.filter((task) => task.state === 'review_required'),
    decisions: tasks.filter((task) => task.state === 'waiting_approval' || task.state === 'draft'),
    attention: tasks.filter((task) => task.state === 'failed' || (task.state === 'blocked' && !task.dependency_blocked)),
    active: tasks.filter((task) => task.state === 'running' || task.state === 'queued'),
  };
}
function setNavBadge(id, count) {
  const badge = byId(id);
  if (!badge) return;
  badge.textContent = count > 99 ? '99+' : String(count);
  badge.hidden = !count;
}
function renderNavBadges() {
  if (!state.overview) return;
  const { review, decisions, attention } = workFocusGroups();
  setNavBadge('work-badge', review.length + decisions.length + attention.length);
  setNavBadge('decision-badge', decisions.length);
  setNavBadge('outcome-badge', review.length);
}
function autoSelectWorkTask() {
  if (state.view !== 'work' || state.id || !state.connected || !state.overview || state.overview.inspection) return;
  if (window.matchMedia('(max-width: 750px)').matches) return;
  const focus = workFocusGroups();
  const top = focus.decisions[0] ?? focus.attention[0] ?? focus.review[0] ?? focus.active[0] ?? focus.tasks[0];
  if (top) void selectTask(top.id);
}
function renderWorkFocus() {
  const root = byId('work-focus');
  const overview = state.overview;
  if (!root) return;
  root.replaceChildren();
  if (!overview || !overview.projects.length) {
    root.hidden = true;
    return;
  }
  const { tasks, review, decisions, attention, active } = workFocusGroups();
  let hero;
  if (decisions.length) {
    hero = { title: '有 ' + decisions.length + ' 项决定在等你', copy: '先处理待确认方案或写入审批，后面的任务才能继续推进。', cta: '去决策', action: () => show('decisions') };
  } else if (attention.length) {
    hero = { title: '有 ' + attention.length + ' 项任务需要介入', copy: '失败或被阻塞的任务需要你检查，再决定是否返工。', cta: '查看任务', action: () => selectTask(attention[0].id) };
  } else if (review.length) {
    hero = { title: '有 ' + review.length + ' 项成果等你验收', copy: '核对差异与检查证据，确认后接受成果；不满意可以退回返工。', cta: '开始验收', action: () => selectTask(review[0].id) };
  } else if (active.length) {
    hero = { title: '工作正在推进中', copy: 'Agent 正在处理任务，到办公室里看看谁在忙什么。', cta: '打开办公室', action: () => show('office') };
  } else if (tasks.some((task) => task.state === 'completed')) {
    hero = { title: '现在的任务都处理好了', copy: '去成果中心回看交付，或者开始下一件值得做的事。', cta: '查看成果', action: () => show('outcomes') };
  } else {
    hero = { title: '项目已就绪，开始第一项任务', copy: '写下一个小目标，选择要改的文件，剩下的交给 Agent。', cta: '新建任务', action: () => openTaskForm() };
  }
  root.hidden = false;
  const panel = el('div', undefined, 'focus-hero');
  const copy = el('div', undefined, 'focus-hero-copy');
  copy.append(el('span', '下一步重点', 'focus-eyebrow'), el('h2', hero.title), el('p', hero.copy));
  panel.append(copy, button(hero.cta, hero.action, 'primary'));
  root.append(panel);
  const metrics = el('div', undefined, 'focus-metrics');
  const metricDefs = [
    { label: '待验收', count: review.length, note: '检查并接受成果', tone: 'review', action: review.length ? () => selectTask(review[0].id) : null },
    { label: '待决策', count: decisions.length, note: '方案 / 审批', tone: 'decision', action: decisions.length ? () => show('decisions') : null },
    { label: '需介入', count: attention.length, note: '失败 / 阻塞', tone: 'blocked', action: attention.length ? () => selectTask(attention[0].id) : null },
    { label: '进行中', count: active.length, note: '运行 / 排队', tone: 'active', action: active.length ? () => show('office') : null },
  ];
  for (const def of metricDefs) {
    const item = el('button', undefined, 'focus-metric tone-' + def.tone + (def.count ? '' : ' is-zero'));
    item.type = 'button';
    if (def.action) item.addEventListener('click', def.action);
    else item.disabled = true;
    const top = el('span', undefined, 'metric-top');
    top.append(el('span', undefined, 'metric-dot'), el('span', def.label, 'metric-label'));
    item.append(top, el('strong', def.count, 'metric-value'), el('span', def.note, 'metric-note'));
    metrics.append(item);
  }
  root.append(metrics);
}
function renderProjects() {
  const root = byId('project-list');
  root.replaceChildren();
  const overview = state.overview;
  if (!overview.projects.length) root.append(el('p', '注册一个 Git 仓库后，就可以提交任务。', 'empty'));
  for (const project of overview.projects) {
    const entry = el('div', undefined, 'project-entry');
    const rename = button('重命名', () => editProject(project), 'quiet');
    rename.disabled = Boolean(overview.inspection);
    rename.dataset.projectId = project.id;
    rename.setAttribute('aria-label', '重命名 ' + project.name);
    entry.append(el('h3', project.name), el('p', project.workspace_root, 'row-meta'), rename);
    if (!project.workspace_authorized) entry.append(el('p', '先在启动命令中授权此目录，再提交新任务。', 'field-note'));
    root.append(entry);
  }
  byId('authorized-roots').textContent = overview.roots.length
    ? '可注册范围：' + overview.roots.join('、')
    : '启动时未授权目录。请在终端用 --allow 指定一个或多个工作目录后重启。';
  byId('project-form').hidden = Boolean(overview.inspection);
  byId('project-form').querySelector('[type=submit]').disabled = !overview.roots.length;
}
function editProject(project) {
  const form = byId('project-edit-form');
  state.projectEdit = { id: project.id, version: project.version };
  form.elements.name.value = project.name;
  byId('project-edit-error').textContent = '';
  byId('project-dialog').showModal();
  form.elements.name.focus();
  form.elements.name.select();
}
function renderSessions() {
  const root = byId('session-list');
  const overview = state.overview;
  const picker = byId('session-project');
  const currentProject = picker.value;
  picker.replaceChildren(new Option('全部项目', ''),
    ...overview.projects.map((project) => new Option(project.name, project.id)));
  if (overview.projects.some((project) => project.id === currentProject)) picker.value = currentProject;
  const runtimes = runtimeOptions();
  const focused = root.contains(document.activeElement) ? document.activeElement.dataset.sessionAction : undefined;
  const entries = overview.sessions.flatMap((session) => {
    if (picker.value && session.project_id !== picker.value) return [];
    const project = overview.projects.find((item) => item.id === session.project_id);
    const runtime = runtimes.find((item) => item.id === session.runtime_id);
    const entry = el('article', undefined, 'project-entry');
    const actions = el('div', undefined, 'inline-actions');
    const resume = button('续接会话', () => openTaskForm(session), 'quiet');
    resume.dataset.sessionAction = session.id + ':resume';
    resume.disabled = overview.inspection || !runtime?.available || !project?.workspace_authorized ||
      session.local_workspace === false || session.agent?.enabled === false;
    actions.append(resume);
    if (session.last_task_id) {
      const last = button('最近任务', () => selectTask(session.last_task_id), 'quiet');
      last.dataset.sessionAction = session.id + ':recent';
      actions.prepend(last);
    }
    entry.append(el('h3', session.title),
      el('p', [project?.name, runtime?.label ?? session.runtime_id, session.agent && agentVersion(session.agent),
        session.agent?.enabled === false ? 'Agent 已停用' : null,
        session.native_session_id ? '已有原生上下文' : '原生上下文尚未建立',
        labels[session.last_task_state], session.local_workspace === false ? '需要新建会话' : null, runtime?.available ? null : '执行器不可用'].filter(Boolean).join(' · '), 'row-meta'), actions);
    return [entry];
  });
  root.replaceChildren(...(entries.length ? entries : [el('p', '此范围暂无会话。提交任务后可在这里继续。', 'empty')]));
  if (focused) root.querySelector('[data-session-action="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
}
function syncMemoryProjectOptions() {
  const select = byId('memory-project');
  const projects = state.overview?.projects ?? [];
  const signature = JSON.stringify(projects.map((project) => [project.id, project.name]));
  if (select.dataset.signature !== signature) {
    const current = select.value;
    select.replaceChildren(...projects.map((project) => new Option(project.name, project.id)));
    select.dataset.signature = signature;
    if (projects.some((project) => project.id === current)) select.value = current;
  }
  if (!select.value && projects.length) select.value = projects[0].id;
  select.disabled = !projects.length;
  byId('memory-save').disabled = !projects.length || Boolean(state.overview?.inspection);
}
async function loadMemories(force = false) {
  syncMemoryProjectOptions();
  const projectId = byId('memory-project').value;
  const request = (state.memoryRequest ?? 0) + 1;
  state.memoryRequest = request;
  if (!projectId) {
    state.memories = [];
    byId('memory-status').textContent = '';
    renderMemories();
    return;
  }
  try {
    const { memories } = await api('/memories?project=' + encodeURIComponent(projectId));
    if (state.memoryRequest !== request || byId('memory-project').value !== projectId) return;
    if (force || JSON.stringify(memories) !== JSON.stringify(state.memories)) {
      state.memories = memories;
      renderMemories();
    }
    byId('memory-status').textContent = '';
    byId('memory-save').disabled = Boolean(state.overview?.inspection);
  } catch (error) {
    if (state.memoryRequest !== request) return;
    state.memories = [];
    renderMemories();
    byId('memory-status').textContent = error.message;
  }
}
function renderMemories() {
  const root = byId('memory-list');
  root.replaceChildren();
  if (!byId('memory-project').value) {
    root.append(el('p', '请先注册并选择一个项目。', 'empty'));
    return;
  }
  const memories = state.memories ?? [];
  if (!memories.length) {
    root.append(el('p', '此项目暂无记忆。验收任务后会自动记录成果摘要。', 'empty'));
    return;
  }
  const writable = !state.overview?.inspection;
  for (const memory of memories) {
    const entry = el('article', undefined, 'project-entry');
    entry.append(el('h3', memory.title), el('p', memory.content, 'memory-content'));
    const meta = [memory.source === 'task' ? '来自已验收任务' : '手动添加',
      new Date(memory.updated_at ?? memory.created_at).toLocaleString()];
    if (memory.version > 1) meta.push('第 ' + memory.version + ' 版');
    entry.append(el('p', meta.join(' · '), 'field-note'));
    const actions = el('div', undefined, 'actions');
    if (memory.source_task_id) actions.append(button('查看来源任务', () => selectTask(memory.source_task_id), 'quiet'));
    if (writable) actions.append(button('删除', (event) => deleteMemory(memory, event.currentTarget), 'quiet'));
    if (actions.childNodes.length) entry.append(actions);
    root.append(entry);
  }
}
async function deleteMemory(memory, trigger) {
  if (!window.confirm('删除记忆「' + memory.title + '」？')) return;
  trigger.disabled = true;
  try {
    await api('/memories/' + memory.id, { command: 'delete', version: memory.version });
    notice('记忆已删除。');
    await loadMemories(true);
  } catch (error) {
    byId('memory-status').textContent = error.message;
    trigger.disabled = false;
  }
}
function runtimeOptions() {
  return state.overview.runtimes ?? [state.overview.runtime];
}
function taskProjects() {
  return state.overview.projects.filter((project) => project.workspace_authorized);
}
const onboardingDismissKey = 'agentos.onboarding.dismissed';
function onboardingDismissed() {
  try { return localStorage.getItem(onboardingDismissKey) === '1'; } catch { return false; }
}
const onboardingActionLabels = { roots: '查看目录授权', project: '注册 Git 仓库', runtime: '查看执行器',
  task: '新建第一项任务', accept: '去验收成果' };
function onboardingSteps() {
  const { roots, runtime, tasks } = state.overview;
  const projects = taskProjects();
  const available = runtimeOptions().filter((item) => item.available);
  return [
    { key: 'roots', title: '授权项目目录', done: roots.length > 0,
      detail: roots.length ? '已授权 ' + roots.length + ' 个目录'
        : '启动时用 --allow 指定项目所在目录，然后重启工作台。' },
    { key: 'project', title: '注册 Git 仓库', done: projects.length > 0,
      detail: projects.length ? projects.map((project) => project.name).join('、')
        : '选一个位于已授权目录内、至少有一次提交的本地 Git 仓库。' },
    { key: 'runtime', title: '准备执行器', done: available.length > 0,
      detail: available.length ? available.map((item) => item.label).join('、')
        : '安装并登录 Claude Code 或 Codex，或配置 DeepSeek 后重启工作台。' },
    { key: 'task', title: '提交第一项任务', done: tasks.length > 0,
      detail: tasks.length ? '已提交 ' + tasks.length + ' 项任务'
        : '写下一个小目标，选择允许改动的文件，剩下交给 Agent。' },
    { key: 'accept', title: '验收第一项成果', done: tasks.some((task) => task.state === 'completed'),
      detail: '执行完成后核对差异与检查记录，接受成果或退回返工。' },
  ];
}
function onboardingStep() {
  return onboardingSteps().find((step) => !step.done);
}
function renderFirstRun() {
  const { inspection, tasks } = state.overview;
  const projects = taskProjects();
  const hasTasks = Boolean(tasks.length || state.id);
  const ready = projects.length > 0 && state.overview.runtime.available;
  byId('new-task').disabled = inspection || !ready;
  byId('work-board').hidden = !inspection && !hasTasks;
  const steps = onboardingSteps();
  const done = steps.filter((step) => step.done).length;
  const panel = byId('first-run');
  panel.hidden = inspection || done === steps.length || onboardingDismissed();
  if (panel.hidden) return;
  const current = steps.find((step) => !step.done);
  byId('first-run-title').textContent = done ? '继续完成上手步骤' : '开始使用工作台';
  byId('first-run-instructions').textContent = '跟着下面五步走一遍，就能把第一个需求交给 Agent 并验收成果。';
  byId('first-run-progress').textContent = '已完成 ' + done + ' / ' + steps.length;
  byId('first-run-steps').replaceChildren(...steps.map((step, index) => {
    const item = el('li', undefined, 'setup-step' + (step.done ? ' is-done' : step === current ? ' is-current' : ''));
    const mark = el('span', step.done ? '✓' : String(index + 1), 'setup-step-mark');
    mark.setAttribute('aria-hidden', 'true');
    const body = el('div', undefined, 'setup-step-body');
    body.append(el('strong', step.title), el('p', step.detail, 'field-note'));
    item.append(mark, body);
    return item;
  }));
  byId('first-run-action').textContent = onboardingActionLabels[current?.key] ?? '新建任务';
}
function agentVersion(agent) {
  return agent.name + ' · v' + agent.version;
}
function agentOptionValue(agent) {
  return agent.id + ':' + agent.version;
}
function selectedAgentRef(value = '') {
  const [id, version] = value.split(':');
  return id ? { id, version: Number(version) } : undefined;
}
function projectAgents(projectId, role) {
  const available = new Set(runtimeOptions().filter((runtime) => runtime.available).map((runtime) => runtime.id));
  return state.overview.agents.filter((agent) => agent.projectId === projectId && agent.role === role &&
    agent.enabled && available.has(agent.runtimeId));
}
function projectAgentOptions(projectId) {
  return [new Option('手动选择执行器', ''), ...projectAgents(projectId, 'developer')
    .map((agent) => new Option(agentVersion(agent), agentOptionValue(agent)))];
}
function teamMemberOptions(projectId, selected = {}) {
  const form = byId('team-form');
  for (const role of ['product', 'developer', 'reviewer']) {
    const select = form.elements[role];
    const chosen = new Set();
    const wanted = selected?.[role];
    if (Array.isArray(wanted)) wanted.forEach((agent) => chosen.add(agent.id));
    else if (wanted?.id) chosen.add(wanted.id);
    if (!chosen.size) for (const option of select.selectedOptions) chosen.add(option.value);
    const agents = state.overview.agents.filter((agent) => agent.projectId === projectId && agent.role === role);
    select.replaceChildren(...agents.map((agent) => {
      const option = new Option(agentVersion(agent) + (agent.enabled ? '' : ' · 已停用'), agent.id);
      option.selected = chosen.has(agent.id);
      return option;
    }));
    if (![...select.selectedOptions].length && select.options.length) select.options[0].selected = true;
  }
}
function teamLeaderOptions(projectId, selectedId = '') {
  const select = byId('team-form').elements.leaderAgentId;
  const current = selectedId || select.value;
  const agents = state.overview.agents.filter((agent) => agent.projectId === projectId);
  select.replaceChildren(new Option('不指定', ''), ...agents.map((agent) =>
    new Option([roleLabels[agent.role] ?? agent.role, agentVersion(agent), agent.enabled ? '' : '已停用']
      .filter(Boolean).join(' · '), agent.id)));
  if ([...select.options].some((option) => option.value === current)) select.value = current;
}
function teamControlButton(run, command, label, style = 'quiet') {
  return button(label, (event) => mutate('/team-runs/' + run.id, { command }, event.currentTarget), style);
}
function renderTeamDecision(run) {
  const decision = run.decision;
  if (!decision) return undefined;
  const panel = el('section');
  if (decision.kind === 'plan') {
    panel.append(el('h3', '待确认方案 v' + decision.plan.revision));
    if (decision.plan.questions) panel.append(el('p', '澄清：' + decision.plan.questions, 'field-note'));
    const details = el('details');
    details.open = true;
    details.append(el('summary', '查看方案摘要'), el('h3', 'Spec'), el('pre', decision.plan.spec),
      el('h3', 'Tickets'), el('pre', decision.plan.tickets));
    panel.append(details);
    const actions = el('div', undefined, 'actions');
    actions.append(button('确认方案并开始开发', (event) => mutate('/tasks/' + decision.taskId + '/plan',
      { command: 'confirm', version: decision.taskVersion, revision: decision.plan.revision },
      event.currentTarget), 'primary'));
    panel.append(actions);
  } else if (decision.kind === 'approval') {
    panel.append(el('h3', '待审批写入'));
    panel.append(el('p', '拟写入 ' + decision.approval.editCount + ' 个文件：' + decision.approval.paths.join('、'),
      'field-note'));
    const actions = el('div', undefined, 'actions');
    actions.append(button('批准这次写入', (event) => mutate('/approvals/' + decision.approval.id,
      { digest: decision.approval.digest, decision: 'approve' }, event.currentTarget), 'primary'),
      button('拒绝写入', (event) => mutate('/approvals/' + decision.approval.id,
        { digest: decision.approval.digest, decision: 'reject' }, event.currentTarget)),
      button('查看提案文件', () => selectTask(decision.taskId, 'work'), 'quiet'));
    panel.append(actions);
  } else if (decision.kind === 'acceptance') {
    panel.append(el('h3', '审查通过，等待验收'));
    if (decision.feedback) panel.append(el('p', '审查结论：' + decision.feedback, 'field-note'));
    const actions = el('div', undefined, 'actions');
    actions.append(button('接受成果', (event) => mutate('/tasks/' + decision.taskId,
      { command: 'accept', version: decision.taskVersion }, event.currentTarget), 'primary'));
    panel.append(actions);
    const rework = el('details');
    const feedback = el('textarea');
    feedback.rows = 2;
    feedback.maxLength = 8000;
    feedback.placeholder = '填写返工要求';
    const submit = button('提交返工', (event) => {
      const value = feedback.value.trim();
      if (!value) { notice('请填写返工要求。'); return; }
      void mutate('/tasks/' + decision.taskId,
        { command: 'rework', version: decision.taskVersion, feedback: value }, event.currentTarget);
    });
    rework.append(el('summary', '提出返工'), feedback, el('div', undefined, 'actions'));
    rework.querySelector('.actions').append(submit);
    panel.append(rework);
  } else if (decision.kind === 'blocked') {
    panel.append(el('h3', '需要介入'));
    panel.append(el('p', '阻塞原因：' + (decision.reason ?? '需要处理'), 'notice'));
    const actions = el('div', undefined, 'actions');
    if (decision.canRetry) actions.append(button('继续返工并重置轮次',
      (event) => mutate('/team-runs/' + run.id, { command: 'retry' }, event.currentTarget), 'primary'));
    if (decision.canAccept) actions.append(button('接受当前成果',
      (event) => mutate('/tasks/' + decision.taskId,
        { command: 'accept', version: decision.taskVersion }, event.currentTarget)));
    if (!decision.canAccept) actions.append(button('打开主任务', () => selectTask(decision.taskId, 'work'), 'quiet'));
    panel.append(actions);
  }
  return panel;
}
function renderTeams() {
  const overview = state.overview;
  if (!overview) return;
  const { teams = [], teamRuns = [], projects = [], inspection } = overview;
  byId('team-create').disabled = Boolean(inspection) || !projects.length;
  byId('team-run-create').disabled = Boolean(inspection) || !teams.some((team) => team.enabled);
  const teamList = byId('team-list');
  teamList.replaceChildren();
  if (!teams.length) teamList.append(el('p', projects.length
    ? '还没有项目团队。创建团队并绑定产品、开发和审查 Agent。' : '请先注册 Git 项目并创建项目 Agent。', 'empty'));
  for (const team of teams) {
    const entry = el('article', undefined, 'project-entry');
    const actions = el('div', undefined, 'inline-actions');
    const run = button('团队任务', () => openTeamRun(team.id), 'quiet');
    run.disabled = Boolean(inspection) || !team.enabled;
    const edit = button('编辑', () => openTeam(team), 'quiet');
    edit.disabled = Boolean(inspection);
    actions.append(run, edit);
    const memberText = ['product', 'developer', 'reviewer'].map((role) => {
      const raw = team.members?.[role];
      const members = Array.isArray(raw) ? raw : raw ? [raw] : [];
      return roleLabels[role] + '：' + (members.length ? members.map((member) =>
        agentVersion(member) + (member.enabled ? '' : '（停用）')).join('、') : '未设置');
    }).join(' · ');
    const settings = [team.autoRework ? '自动返工' : '手动返工',
      team.requirePlanConfirmation ? '方案人工确认' : '方案自动确认', '审查上限 ' + team.maxReviewRounds];
    entry.append(el('h3', team.name + (team.enabled ? '' : ' · 已停用')),
      el('p', [team.projectName ?? team.projectId, memberText].join(' · '), 'row-meta'),
      el('p', [team.leader ? 'Leader：' + agentVersion(team.leader) : null, settings.join(' · ')]
        .filter(Boolean).join(' · '), 'field-note'), actions);
    teamList.append(entry);
  }
  const runList = byId('team-run-list');
  runList.replaceChildren();
  if (!teamRuns.length) runList.append(el('p', '还没有团队运行。提交团队任务后会显示每个阶段和 Agent。', 'empty'));
  for (const run of teamRuns) {
    const entry = el('article', undefined, 'project-entry');
    const head = el('div', undefined, 'section-head');
    head.append(el('h3', run.title), el('span', stageLabels[run.stage] ?? run.stage, 'state ' + run.stage));
    if (run.control === 'paused') head.append(el('span', '已暂停', 'state waiting_approval'));
    entry.append(head, el('p', [run.teamName, run.projectName, '审查 ' + run.reviewRounds + '/' + run.maxReviewRounds,
      '主任务 · ' + (labels[run.rootState] ?? run.rootState),
      run.control === 'stopped' ? '已停止' : run.control === 'paused' ? '暂停中' : null]
      .filter(Boolean).join(' · '), 'row-meta'));
    const actions = el('div', undefined, 'actions');
    if (!inspection) {
      if (run.control === 'running' && !['completed', 'cancelled'].includes(run.stage)) {
        actions.append(teamControlButton(run, 'pause', '暂停团队'));
      }
      if (run.control === 'paused') actions.append(teamControlButton(run, 'resume', '继续团队'));
      if (run.control !== 'stopped' && !['completed', 'cancelled'].includes(run.stage)) {
        actions.append(teamControlButton(run, 'stop', '停止团队'));
      }
      actions.append(button('打开主任务', () => selectTask(run.rootTaskId, 'work'), 'quiet'));
      entry.append(actions);
    }
    if (run.blockedReason && run.stage !== 'blocked') entry.append(el('p', '说明：' + run.blockedReason, 'field-note'));
    const decisionPanel = renderTeamDecision(run);
    if (decisionPanel) entry.append(decisionPanel);
    for (const task of run.tasks) {
      const role = roleLabels[task.role] ?? task.role;
      const duration = task.started_at ? (task.ended_at ? Math.max(0, Math.round((task.ended_at - task.started_at) / 1000)) + ' 秒' : '执行中') : null;
      const meta = [role, task.agent_name ? task.agent_name + ' · v' + task.agent_version : null, duration,
        task.round ? '第 ' + task.round + ' 轮' : null,
        task.verdict === 'approved' ? '审查通过' : task.verdict === 'changes_requested' ? '要求返工' : null]
        .filter(Boolean).join(' · ');
      const row = button(undefined, () => selectTask(task.task_id), 'row');
      row.append(el('strong', task.title), el('span', labels[task.state] ?? task.state, 'state ' + task.state),
        el('span', meta, 'row-meta'));
      entry.append(row);
      if (task.feedback && task.verdict === 'changes_requested') entry.append(el('p', '审查意见：' + task.feedback, 'field-note'));
    }
    const timeline = run.timeline ?? [];
    if (timeline.length) {
      const details = el('details');
      details.append(el('summary', '运行时间线'));
      const taskMap = new Map(run.tasks.map((task) => [task.task_id, task]));
      for (const item of timeline.slice(-80)) {
        const task = item.taskId ? taskMap.get(item.taskId) : undefined;
        details.append(el('p', new Date(item.at).toLocaleString() + ' · ' + (eventLabels[item.type] ?? item.type) +
          (task ? ' · ' + (roleLabels[task.role] ?? task.role) + ' ' + task.title : ''), 'field-note'));
      }
      entry.append(details);
    }
    const artifacts = run.artifacts;
    if (artifacts && (artifacts.plan || artifacts.evidence || artifacts.review)) {
      const details = el('details');
      details.append(el('summary', '产物摘要'));
      if (artifacts.plan) {
        details.append(el('h3', '方案 v' + artifacts.plan.revision + (artifacts.plan.confirmed ? ' · 已确认' : ' · 未确认')));
        details.append(el('pre', artifacts.plan.spec));
        details.append(el('pre', artifacts.plan.tickets));
      }
      if (artifacts.review) {
        details.append(el('h3', '审查结论 · ' + (artifacts.review.verdict === 'approved' ? '通过' : '要求返工')));
        if (artifacts.review.feedback) details.append(el('p', artifacts.review.feedback));
      }
      if (artifacts.evidence) {
        details.append(el('h3', '最近一次开发结果'), el('p', artifacts.evidence.summary));
        details.append(el('p', '变更文件：' + (artifacts.evidence.changes.join('、') || '没有文件变更'), 'field-note'));
      }
      entry.append(details);
    }
    runList.append(entry);
  }
}
function openTeam(team) {
  const dialog = byId('team-dialog');
  if (dialog.open) return;
  const form = byId('team-form');
  form.reset();
  form.elements.projectId.replaceChildren(...state.overview.projects.map((project) => new Option(project.name, project.id)));
  if (team) {
    form.elements.projectId.value = team.projectId;
    form.elements.projectId.disabled = true;
    form.elements.name.value = team.name;
    form.elements.maxReviewRounds.value = team.maxReviewRounds;
    form.elements.autoRework.checked = team.autoRework;
    form.elements.requirePlanConfirmation.checked = team.requirePlanConfirmation;
    form.elements.enabled.checked = team.enabled;
  } else {
    form.elements.projectId.disabled = false;
    form.elements.maxReviewRounds.value = 2;
    form.elements.autoRework.checked = true;
    form.elements.requirePlanConfirmation.checked = true;
    form.elements.enabled.checked = true;
  }
  teamMemberOptions(form.elements.projectId.value, team?.members);
  teamLeaderOptions(form.elements.projectId.value, team?.leader?.id ?? '');
  state.teamEdit = team;
  byId('team-title').textContent = team ? '编辑团队' : '新建团队';
  byId('team-error').textContent = '';
  dialog.showModal();
  form.elements.name.focus();
}
function openTeamRun(teamId) {
  const dialog = byId('team-run-dialog');
  if (dialog.open) return;
  const form = byId('team-run-form');
  form.reset();
  const teams = (state.overview.teams ?? []).filter((team) => team.enabled || team.id === teamId);
  if (!teams.length) { byId('team-status').textContent = '请先创建并启用项目团队。'; return; }
  form.elements.teamId.replaceChildren(...teams.map((team) => new Option(team.name, team.id)));
  if (teamId && teams.some((team) => team.id === teamId)) form.elements.teamId.value = teamId;
  state.teamRunSubmission = null;
  byId('team-run-error').textContent = '';
  dialog.showModal();
  form.elements.title.focus();
}
function renderAgents() {
  const { agents, projects, inspection } = state.overview;
  const root = byId('agent-list');
  const focused = root.contains(document.activeElement) && document.activeElement.dataset.agentId;
  const entries = agents.map((agent) => {
    const entry = el('article', undefined, 'project-entry');
    const runtime = runtimeOptions().find((runtime) => runtime.id === agent.runtimeId);
    const project = projects.find((project) => project.id === agent.projectId);
    const edit = button('编辑', () => openAgent(agent), 'quiet');
    edit.dataset.agentId = agent.id;
    edit.setAttribute('aria-label', '编辑 Agent ' + agent.name);
    edit.disabled = inspection || !project;
    entry.append(el('h3', agentVersion(agent)),
      el('p', [project?.name, roleLabels[agent.role], runtime?.label ?? agent.runtimeId, agent.enabled ? '已启用' : '已停用',
        agent.requireApproval ? '强制写入审批' : null].filter(Boolean).join(' · '), 'row-meta'), edit);
    return entry;
  });
  root.replaceChildren(...(entries.length ? entries : [el('p', projects.length
    ? '还没有项目 Agent。' : '注册 Git 项目后即可配置 Agent。', 'empty')]));
  if (focused) root.querySelector('[data-agent-id="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
}
async function openAgent(summary, migrate = false) {
  const status = byId('agent-status');
  status.textContent = '';
  let agent;
  if (summary) {
    try {
      const { agents } = await api('/agents?project=' + encodeURIComponent(summary.projectId));
      agent = agents.find((item) => item.id === summary.id);
      if (!agent) throw new Error('找不到 Agent，请刷新设置。');
    } catch (error) {
      status.textContent = error.message;
      return;
    }
  }
  const dialog = byId('agent-dialog');
  if (dialog.open || state.view !== 'settings') return;
  const form = byId('agent-form');
  form.reset();
  const projects = state.overview.projects.map((project) => new Option(project.name, project.id));
  if (migrate) projects.unshift(new Option('选择目标项目', '', true, true));
  form.elements.projectId.replaceChildren(...projects);
  form.elements.projectId.disabled = Boolean(agent);
  form.elements.role.disabled = Boolean(agent);
  form.elements.role.querySelector('option[value=""]')?.remove();
  if (migrate) form.elements.role.add(new Option('选择新角色', '', true, true), 0);
  const source = byId('agent-legacy-bot');
  source.disabled = !migrate;
  source.required = migrate;
  byId('agent-legacy-panel').hidden = !migrate;
  const origin = byId('agent-legacy-origin');
  origin.hidden = !agent?.legacyBot;
  origin.textContent = agent?.legacyBot ? '来源 · ' + agent.legacyBot.botId + ' · ' + agent.legacyBot.sourceId : '';
  form.elements.runtimeId.replaceChildren(...runtimeOptions().map((runtime) =>
    new Option(runtime.label + (runtime.available ? '' : ' · 不可用'), runtime.id)));
  if (agent) {
    for (const field of ['projectId', 'name', 'role', 'runtimeId', 'instructions']) form.elements[field].value = agent[field];
    form.elements.requireApproval.checked = agent.requireApproval;
    form.elements.enabled.checked = agent.enabled;
  }
  if (migrate) form.elements.enabled.checked = false;
  renderAgentPolicy();
  state.agentEdit = agent;
  state.agentMigration = migrate ? {} : undefined;
  byId('agent-title').textContent = agent ? '编辑 Agent' : migrate ? '从旧 Bot 创建项目 Agent' : '新建 Agent';
  byId('agent-error').textContent = '';
  dialog.showModal();
  if (migrate) void loadLegacyBots(state.agentMigration);
  else form.elements.name.focus();
  void loadAgentSkills(form.elements.projectId.value, agent?.skills);
}
async function loadLegacyBots(migration) {
  const picker = byId('agent-legacy-bot');
  const note = byId('agent-legacy-note');
  picker.replaceChildren(new Option('选择旧 Bot', ''));
  picker.disabled = true;
  note.textContent = '正在读取已导入的旧 Bot…';
  try {
    const { bots } = await api('/agents/legacy-bots');
    if (state.agentMigration !== migration) return;
    picker.append(...bots.map((bot) => new Option([bot.botId, bot.oldRole, bot.sourceId].filter(Boolean).join(' · '), bot.recordId)));
    picker.disabled = !bots.length;
    note.textContent = bots.length ? '' : '暂无旧 Bot。请先用 storage:v2 的迁移入口导入旧数据。';
    if (bots.length && byId('agent-dialog').open) picker.focus();
  } catch (error) {
    if (state.agentMigration === migration) note.textContent = error.message;
  }
}
function renderLegacyBotNote() {
  const bot = state.agentMigration?.bot;
  if (!bot) return;
  const projectId = byId('agent-form').elements.projectId.value;
  const mapping = bot.mappings.find((item) => item.projectId === projectId);
  const mapped = mapping && state.overview.agents.find((agent) => agent.id === mapping.agentId);
  const notes = ['旧角色 · ' + bot.oldRole, bot.wasEnabled ? '旧配置已启用' : '旧配置已停用'];
  const collaboration = bot.collaboration;
  if (collaboration) {
    if (collaboration.teamLeader) notes.push('旧团队负责人 ' + collaboration.teamLeader);
    if (collaboration.reviewBy) notes.push('旧审查 Bot ' + collaboration.reviewBy);
    notes.push('旧协作上限 ' + collaboration.maxRounds + ' 轮');
  }
  if (bot.instructionsTooLong) notes.push('旧提示词超过 3,000 字符，请填写可迁移的角色指引。');
  if (bot.skillNames.length) {
    notes.push('旧 Skills · ' + bot.skillNames.join('、') + (bot.remainingSkillCount ? '、另有 ' + bot.remainingSkillCount + ' 个' : '') +
      '。可在目标项目中预览后绑定。');
  }
  if (mapping) notes.push('此项目已迁移为 ' + (mapped?.name ?? '现有 Agent') + '。可在列表中编辑。');
  byId('agent-legacy-note').textContent = notes.join(' · ');
}
async function previewLegacyBot(recordId) {
  const migration = state.agentMigration;
  if (!migration) return;
  const note = byId('agent-legacy-note');
  migration.bot = undefined;
  note.textContent = '';
  if (!recordId) return;
  note.textContent = '正在读取旧配置…';
  const current = () => state.agentMigration === migration && byId('agent-legacy-bot').value === recordId;
  try {
    const { bot } = await api('/agents/legacy-bots?id=' + encodeURIComponent(recordId));
    if (!current()) return;
    migration.bot = bot;
    const { name, runtimeId, instructions, enabled } = byId('agent-form').elements;
    name.value = bot.botId;
    runtimeId.value = bot.runtimeId;
    instructions.value = bot.instructions;
    enabled.checked = false;
    state.agentSkills.selected.length = 0;
    renderBoundSkills();
    resetSkillPreview();
    renderLegacyBotNote();
  } catch (error) {
    if (current()) note.textContent = error.message;
  }
}
function renderAgentPolicy() {
  const { role, requireApproval } = byId('agent-form').elements;
  const readOnly = role.value !== 'developer';
  byId('agent-approval-field').hidden = requireApproval.disabled = readOnly;
  byId('agent-readonly-note').hidden = !readOnly;
}
function skillLabel(skill) {
  return skill.name + ' · .' + skill.source + ' · ' + skill.blob.slice(0, 8);
}
function renderBoundSkills() {
  const { selected } = state.agentSkills;
  const root = byId('agent-bound-skills');
  root.replaceChildren(...selected.map((skill, index) => {
    const item = el('li');
    const actions = el('div', undefined, 'inline-actions');
    const moveUp = button('上移', () => {
      [selected[index - 1], selected[index]] = [selected[index], selected[index - 1]];
      renderBoundSkills();
      root.children[index - 1].querySelector('button:not(:disabled)').focus();
    }, 'quiet');
    moveUp.setAttribute('aria-label', '上移 ' + skill.name);
    moveUp.disabled = index === 0;
    const remove = button('移除', () => {
      selected.splice(index, 1);
      renderBoundSkills();
      const picker = byId('agent-skill-choice');
      (picker.disabled ? byId('agent-form').querySelector('[type=submit]') : picker).focus();
    }, 'quiet');
    remove.setAttribute('aria-label', '移除 ' + skill.name);
    actions.append(moveUp, remove);
    item.append(el('span', skillLabel(skill), 'field-note'), actions);
    return item;
  }));
}
function resetSkillPreview() {
  state.agentSkills.preview = undefined;
  byId('agent-skill-preview').disabled = !byId('agent-skill-choice').value;
  byId('agent-skill-reading').hidden = true;
  byId('agent-skill-reading').open = false;
  byId('agent-skill-content').textContent = '';
  byId('agent-skill-attach').hidden = true;
}
async function loadAgentSkills(projectId, selected = []) {
  const scope = { projectId, selected: [...selected], catalog: [] };
  state.agentSkills = scope;
  renderBoundSkills();
  const picker = byId('agent-skill-choice');
  const status = byId('agent-skill-status');
  picker.replaceChildren(new Option('选择 Skill', ''));
  picker.disabled = true;
  resetSkillPreview();
  status.textContent = projectId ? '正在读取项目 Skill…' : '选择目标项目后可查看 Skills。';
  if (!projectId) return;
  try {
    const { skills } = await api('/projects/' + projectId + '/skills');
    if (state.agentSkills !== scope) return;
    scope.catalog = skills;
    picker.append(...skills.map((skill) => new Option(skillLabel(skill), skill.name)));
    picker.disabled = !skills.length;
    status.textContent = skills.length ? '' : '当前提交中没有可选的 Skill。';
  } catch (error) {
    if (state.agentSkills === scope) status.textContent = error.message;
  }
}
async function previewAgentSkill() {
  const scope = state.agentSkills;
  const picker = byId('agent-skill-choice');
  const ref = scope.catalog.find((skill) => skill.name === picker.value);
  if (!ref) return;
  const trigger = byId('agent-skill-preview');
  const status = byId('agent-skill-status');
  resetSkillPreview();
  trigger.disabled = true;
  picker.disabled = true;
  status.textContent = '正在读取预览…';
  try {
    const { skill } = await api('/projects/' + scope.projectId + '/skills?' + new URLSearchParams(ref));
    if (state.agentSkills !== scope) return;
    const { content, ...snapshot } = skill;
    scope.preview = snapshot;
    byId('agent-skill-content').textContent = content;
    byId('agent-skill-reading').hidden = false;
    byId('agent-skill-reading').open = true;
    byId('agent-skill-attach').hidden = false;
    status.textContent = '';
  } catch (error) {
    if (state.agentSkills === scope) status.textContent = error.message;
  } finally {
    if (state.agentSkills === scope) picker.disabled = trigger.disabled = false;
  }
}
function renderSettings() {
  const runtimes = runtimeOptions().map((runtime) => {
    const entry = el('article', undefined, 'project-entry');
    entry.append(el('h3', runtime.label), statusDetails([
      ['本机启动能力', runtime.available ? '已通过探测' : '不可用'],
      ['CLI 版本', runtime.version], ['指定模型', runtime.model ?? '执行器默认模型'],
      ...(runtime.transport ? [['模型请求', runtime.transport === 'chatgpt-http' ? 'ChatGPT HTTPS' : runtime.transport]] : []),
    ]));
    return entry;
  });
  byId('runtime-list').replaceChildren(el('p', '并发上限 · ' + (state.overview.maxConcurrentRuns ?? 2), 'field-note'),
    ...runtimes, el('h2', '授权目录'),
    ...state.overview.roots.map((root) => el('p', root, 'row-meta')));
  if (!state.overview.roots.length) byId('runtime-list').append(el('p', '请在启动时通过 --allow 授权项目所在的目录。', 'field-note'));
}
function renderChannels(feishu) {
  const names = {
    connected: '已连接', connecting: '连接中', reconnecting: '重新连接中', disabled: '已停用',
    missing_credentials: '缺少环境变量', invalid_credentials: '凭证格式有误', identity_mismatch: 'App ID 与此实例不匹配',
    duplicate_app: 'App ID 已绑定其他实例', failed: '连接失败', degraded: '初始化失败', inspection: '恢复检查中', idle: '离线',
  };
  const writable = feishu.manageable && !state.overview.inspection;
  const list = byId('channel-list');
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.feishuAction;
  byId('feishu-create').disabled = !writable;
  list.replaceChildren(el('h3', '飞书'));
  if (feishu.configurationError) list.append(el('p', '启动配置文件未能导入。请核对文件或从工作台添加实例。', 'field-note'));
  if (!feishu.instances.length) list.append(el('p', '暂无飞书实例。', 'empty'));
  for (const instance of feishu.instances) {
    const row = el('article', undefined, 'project-entry');
    row.append(el('h3', instance.id), el('p', names[instance.state] ?? '离线', 'row-meta'));
    if (instance.state === 'missing_credentials') row.append(el('p',
      '在本机启动环境中设置 ' + instance.appIdEnv + ' 和 ' + instance.appSecretEnv + '。', 'field-note'));
    if (writable) {
      const actions = el('div', undefined, 'inline-actions');
      const edit = button('编辑', () => editFeishu(instance), 'quiet');
      edit.setAttribute('aria-label', '编辑飞书实例 ' + instance.id);
      edit.dataset.feishuAction = instance.id + ':edit';
      const toggle = button(instance.enabled ? '停用' : '启用', async (event) => {
        const input = { appIdEnv: instance.appIdEnv, appSecretEnv: instance.appSecretEnv,
          botOpenId: instance.botOpenId ?? undefined, version: instance.version, enabled: !instance.enabled };
        const status = byId('feishu-status');
        status.textContent = '';
        if (await mutate('/channels/feishu/' + instance.id, input, event.currentTarget, status)) {
          status.textContent = instance.enabled ? '飞书实例已停用。' : '已保存启用设置。';
        }
      }, 'quiet');
      toggle.dataset.feishuAction = instance.id + ':toggle';
      toggle.setAttribute('aria-label', (instance.enabled ? '停用 ' : '启用 ') + instance.id);
      actions.append(edit, toggle);
      row.append(actions);
    }
    list.append(row);
  }
  if (focused) list.querySelector('[data-feishu-action="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
}
function editFeishu(instance) {
  const form = byId('feishu-form');
  form.reset();
  form.elements.id.disabled = Boolean(instance);
  if (instance) {
    for (const key of ['id', 'appIdEnv', 'appSecretEnv', 'botOpenId']) form.elements[key].value = instance[key] ?? '';
    form.elements.enabled.checked = instance.enabled;
  }
  state.feishuEdit = instance;
  byId('feishu-title').textContent = instance ? '编辑飞书实例' : '新建飞书实例';
  byId('feishu-error').textContent = '';
  byId('feishu-dialog').showModal();
  (instance ? form.elements.appIdEnv : form.elements.id).focus();
}

function renderAudit({ entries }) {
  const reasons = {
    invalid_host: '工作台地址不受信任', untrusted_origin: '请求来源不受信任', owner_auth_required: '需要工作台登录',
    invalid_access_code: '本机访问码无效', legacy_auth_required: '旧调度接口未授权', project_scope: '项目目录超出授权范围',
    file_scope: '文件超出读写范围或不受支持', session_scope: '会话或隔离副本超出授权范围',
    approval_scope: '审批摘要、状态或有效期不匹配', topic_scope: '飞书操作者或话题超出绑定范围',
    agent_scope: 'Agent 已停用或不符合项目、会话或角色要求',
    skill_scope: 'Skill 超出项目当前提交的目录范围',
    channel_scope: '飞书 App ID 与实例绑定冲突',
  };
  const sources = { http: '工作台 API', websocket: '实时事件', feishu: '飞书', runtime: '执行器' };
  const operations = {
    workbench: '访问工作台', login: '登录', projects: '项目', tasks: '任务', approvals: '审批', schedules: '计划', agents: 'Agent',
    legacy_schedules: '旧调度接口', channels: '渠道配置', topics: '话题绑定', backups: '备份', audit: '查询审计', subscribe: '订阅事件',
    topic_message: '话题消息', status_card: '状态卡片', execute: '执行任务', apply_approval: '应用写入审批',
  };
  const root = byId('audit-list');
  if (!entries.length) {
    root.replaceChildren(el('p', '暂无权限拒绝记录。', 'empty'));
    return;
  }
  root.replaceChildren(...entries.map((entry) => {
    const row = el('article', undefined, 'project-entry');
    row.append(el('h3', reasons[entry.reason] ?? '权限拒绝'), el('p',
      [sources[entry.source], operations[entry.operation], new Date(entry.occurred_at).toLocaleString()].filter(Boolean).join(' · '),
      'row-meta'));
    if (entry.request_id || entry.run_id) {
      row.append(el('p', entry.request_id ? '请求 ' + entry.request_id : 'Run ' + entry.run_id, 'row-meta'));
    }
    return row;
  }));
}

async function refreshSettings() {
  const views = [
    ['/channels', 'feishu', ({ feishu }) => renderChannels(feishu), 'channel-list', '暂时无法读取渠道状态。'],
    ['/topics', 'topicBindings', ({ topics }) => renderTopics(topics), 'topic-list', '暂时无法读取话题绑定。'],
    ['/backups', 'backups', renderBackups, 'backup-list', '暂时无法读取本机备份。'],
    ['/audit', 'securityAudit', renderAudit, 'audit-list', '暂时无法读取权限拒绝记录。'],
  ];
  await Promise.all(views.map(async ([path, key, render, target, message]) => {
    try {
      const value = await api(path);
      if (JSON.stringify(state[key]) !== JSON.stringify(value)) {
        state[key] = value;
        render(value);
      }
    } catch {
      state[key] = undefined;
      byId(target).textContent = message;
      if (key === 'backups') byId('backup-create').disabled = true;
      if (key === 'topicBindings') byId('topic-create').disabled = true;
      if (key === 'feishu') byId('feishu-create').disabled = true;
    }
  }));
}

function renderTopics(topics) {
  const root = byId('topic-list');
  const focus = root.contains(document.activeElement) ? document.activeElement.dataset.topicAction : undefined;
  root.replaceChildren();
  if (!topics.length) root.append(el('p', '暂无绑定的话题。', 'empty'));
  byId('topic-create').disabled = state.overview.inspection || !state.overview.tasks.length;
  for (const current of topics) {
    const entry = el('article', undefined, 'project-entry');
    const scope = { channel: current.channel, chatId: current.chat_id, threadId: current.thread_id, expectedRevision: current.revision };
    const key = JSON.stringify([scope.channel, scope.chatId, scope.threadId]);
    const actions = el('div', undefined, 'inline-actions');
    const edit = button('修改绑定', () => openTopic(current), 'quiet');
    edit.dataset.topicAction = key + ':edit';
    const remove = button('解除绑定', async (event) => {
      if (!window.confirm('解除飞书话题 ' + scope.threadId + ' 的绑定？')) return;
      const status = byId('topic-status');
      status.textContent = '';
      if (await mutate('/topics/unbind', scope, event.currentTarget, status)) {
        status.textContent = '已解除绑定。';
        byId('topic-create').focus();
      }
    }, 'quiet');
    edit.disabled = remove.disabled = Boolean(state.overview.inspection);
    remove.dataset.topicAction = key + ':remove';
    actions.append(edit, remove);
    entry.append(el('h3', current.task_title ?? current.task_id),
      statusDetails([['Bot 实例', scope.channel], ['群或私聊', scope.chatId], ['话题', scope.threadId],
        ['操作者', current.actor_id], ['通知', current.notify ? '已开启' : '已关闭']]), actions);
    root.append(entry);
  }
  if (focus) root.querySelector('[data-topic-action="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
}

function topicNotificationFields() {
  const { notify, anchorMessageId } = byId('topic-form').elements;
  byId('topic-anchor-field').hidden = !notify.checked;
  anchorMessageId.required = notify.checked;
  anchorMessageId.disabled = !notify.checked;
}

async function openTopic(current) {
  const form = byId('topic-form');
  form.reset();
  byId('topic-error').textContent = '';
  byId('topic-title').textContent = current ? '修改飞书话题绑定' : '绑定飞书话题';
  const context = state.topicEdit = { current, candidates: [] };
  for (const [name, value] of Object.entries({ channel: current?.channel, chatId: current?.chat_id, threadId: current?.thread_id })) {
    form.elements[name].readOnly = Boolean(current);
    form.elements[name].value = value ?? '';
  }
  form.elements.actorId.value = current?.actor_id ?? '';
  form.elements.notify.checked = Boolean(current?.notify);
  form.elements.anchorMessageId.value = current?.anchor_message_id ?? '';
  const tasks = state.overview.tasks;
  const options = tasks.map(({ title, project_name, id }) => new Option(project_name + ' · ' + title, id));
  if (current && !tasks.some(({ id }) => id === current.task_id)) {
    options.push(new Option(current.task_title ?? current.task_id, current.task_id));
  }
  form.elements.taskId.replaceChildren(new Option('选择一个任务', ''), ...options);
  if (current) form.elements.taskId.value = current.task_id;
  byId('topic-candidate-field').hidden = true;
  topicNotificationFields();
  byId('topic-dialog').showModal();
  (current ? form.elements.actorId : form.elements.channel).focus();
  if (current) return;
  try {
    const { candidates } = await api('/topics/candidates');
    if (state.topicEdit !== context || !byId('topic-dialog').open) return;
    context.candidates = candidates.filter((item) => item.botId && item.chatId && item.threadId);
    if (!context.candidates.length) return;
    form.elements.candidate.replaceChildren(new Option('手动输入', ''), ...context.candidates
      .map((item) => new Option(item.botId + ' · ' + item.threadId, item.id)));
    byId('topic-candidate-field').hidden = false;
  } catch { /* Manual binding remains available. */ }
}

function renderBackups({ snapshots, directory }) {
  byId('backup-create').disabled = Boolean(state.backupBusy);
  const root = byId('backup-list');
  root.replaceChildren(el('p', directory, 'row-meta'));
  if (!snapshots.length) root.append(el('p', '暂无备份。', 'empty'));
  for (const snapshot of snapshots) {
    const entry = el('article', undefined, 'project-entry');
    entry.append(el('h3', snapshot.damaged ? '备份清单无法读取' : new Date(snapshot.createdAt).toLocaleString()),
      el('p', snapshot.damaged ? snapshot.id : 'Schema ' + snapshot.schemaVersion, 'row-meta'));
    if (!snapshot.damaged) {
      const restore = button('恢复到独立目录', () => backupOperation(snapshot.id), 'quiet');
      restore.disabled = Boolean(state.backupBusy);
      entry.append(restore);
    }
    root.append(entry);
  }
}

async function backupOperation(id) {
  const status = byId('backup-status');
  if (!state.connected || state.backupBusy) return;
  state.backupBusy = true;
  renderBackups(state.backups);
  status.textContent = id ? '正在校验并恢复…' : '正在创建备份…';
  try {
    if (id) {
      const { path } = await api('/backups/restore', { id });
      status.textContent = '已验证并恢复到 ' + path;
    } else {
      await api('/backups', {});
      status.textContent = '备份已创建。';
    }
  } catch (error) { status.textContent = error.message; }
  finally {
    state.backupBusy = false;
    if (state.backups) renderBackups(state.backups);
    await refresh(true);
    if (state.view === 'settings') byId('backup-create').focus();
  }
}

function statusDetails(items) {
  const list = el('dl', undefined, 'definition');
  for (const [label, value] of items) list.append(el('dt', label), el('dd', value ?? '—'));
  return list;
}
function roleDispatch(label, role, projectId, path, fields, previous, legacyReviewer) {
  const candidates = projectAgents(projectId, role);
  const suggested = candidates.find((agent) => agent.id === legacyReviewer?.agentId);
  const selection = previous ?? (suggested ? agentOptionValue(suggested) : '');
  const group = el('div', undefined, 'inline-actions');
  const picker = el('select');
  if (candidates.length || selection) {
    picker.dataset.dispatch = path + (fields.runId ?? '');
    picker.setAttribute('aria-label', role === 'product' ? '选择产品 Agent' : '选择审查 Agent');
    picker.append(new Option('沿用任务的执行器', ''),
      ...candidates.map((agent) => new Option(agentVersion(agent) + (agent === suggested ? ' · 旧审查关系' : ''),
        agentOptionValue(agent))));
    if (selection && ![...picker.options].some((option) => option.value === selection)) {
      picker.add(new Option('原选项已更新或不可用，请重新选择', selection));
    }
    picker.value = selection;
    group.append(picker);
  }
  group.append(button(label, (event) => mutate(path,
    { ...fields, agent: selectedAgentRef(picker.value) }, event.currentTarget), 'quiet'));
  if (legacyReviewer && !suggested) group.append(el('p',
    '旧审查 Bot ' + legacyReviewer.botId + ' 尚无可用的项目审查 Agent。', 'field-note'));
  return group;
}
const stageOrder = [['plan', '方案'], ['run', '执行'], ['approval', '审批'], ['review', '验收'], ['done', '完成']];
function taskStage(task) {
  if (task.state === 'draft') return 'plan';
  if (task.state === 'waiting_approval') return 'approval';
  if (task.state === 'review_required') return 'review';
  if (task.state === 'completed') return 'done';
  return 'run';
}
function renderStageStepper(detail) {
  const { task, parent, dependencyBlocked } = detail;
  if (parent) return null;
  const index = stageOrder.findIndex(([key]) => key === taskStage(task));
  const problem = ['failed', 'blocked', 'cancelled'].includes(task.state) && !dependencyBlocked;
  const finished = task.state === 'completed';
  const list = el('ol', undefined, 'stage-stepper');
  list.setAttribute('aria-label', '任务阶段');
  for (const [position, [key, label]] of stageOrder.entries()) {
    const state = finished || position < index ? 'is-done'
      : position === index ? (problem ? 'is-problem' : 'is-current') : 'is-pending';
    const item = el('li', undefined, 'stage-step ' + state);
    item.append(el('span', label));
    if (position === index && !finished) item.setAttribute('aria-current', 'step');
    list.append(item);
  }
  return list;
}
function nextStep(detail, { writable, canAccept, stopping }) {
  const { task, dependencyBlocked, run, plans, agent, parent } = detail;
  if (!writable) return { tone: 'muted', title: '恢复副本检查模式',
    body: '当前只读。核对记录并停止原实例后，用 --activate-restored 启动即可接管。' };
  if (dependencyBlocked) return { tone: 'blocked', title: '等待前置任务',
    body: '前置任务全部验收后自动入队；也可以取消这个等待中的任务。' };
  if (canAccept) return { tone: 'review', title: '核对证据并验收',
    body: '查看实际差异和核对记录，无误就接受成果；有问题就退回返工。' };
  if (task.state === 'waiting_approval') return { tone: 'decision', title: '审批这次写入',
    body: '核对将写入隔离副本的文件内容，再决定批准或拒绝。' };
  if (task.state === 'draft') return { tone: 'decision', title: plans.length ? '确认方案后开始执行' : '先给出方案',
    body: plans.length ? '确认这一版 Spec 和 Tickets 后才会启动执行。' : '填写澄清、Spec 和 Tickets，或让产品角色先拟一版。' };
  if (task.state === 'review_required') return { tone: 'review', title: '等待团队审查结束',
    body: '进入待验收阶段后才可验收。' };
  if (task.state === 'failed' || task.state === 'blocked') return { tone: 'blocked', title: '需要你介入',
    body: run?.error ?? '查看执行记录后决定是否返工。' };
  if (task.state === 'cancelled') return { tone: 'muted', title: '任务已停止', body: '需要时可以重新提交返工。' };
  if (task.state === 'running' || task.state === 'starting') return { tone: 'active',
    title: stopping ? '正在停止执行' : 'Agent 正在执行', body: '完成后这里会出现差异、核对记录和验收操作。' };
  if (task.state === 'queued') return { tone: 'active', title: '排队等待执行',
    body: agent?.enabled === false ? '等待重新启用 Agent。' : '等待可用执行位或同一会话释放。' };
  if (task.state === 'completed') return { tone: 'done', title: '成果已验收',
    body: '可以在成果中心回看、下载补丁或归档。' };
  return { tone: 'muted', title: '暂无需要处理的事项', body: parent ? '这是只读子任务。' : '' };
}
function renderDetail() {
  const root = byId('detail');
  const selectedAgents = new Map([...root.querySelectorAll('select[data-dispatch]')]
    .map((picker) => [picker.dataset.dispatch, picker.value]));
  root.replaceChildren();
  if (!state.detail) {
    root.classList.add('is-empty');
    const empty = el('div', undefined, 'detail-empty');
    const mark = el('span', '✦', 'detail-empty-mark');
    mark.setAttribute('aria-hidden', 'true');
    empty.append(mark, el('h2', '今天先处理最重要的事'),
      el('p', '从左侧选中一项任务，或点击上面的重点提示。这里会显示差异、检查证据和验收操作。'));
    root.append(empty);
    return;
  }
  root.classList.remove('is-empty');
  const { task, capabilities, agent, project, session, runs, acceptance, paths, plans, approval, approvals, reviews, parent, planJobs,
    legacyReviewer, team, dependencies, dependencyBlocked } = state.detail;
  const canAccept = capabilities ? Boolean(capabilities.accept) : task.state === 'review_required';
  const run = runs[0];
  const writable = !state.overview?.inspection;
  const stopping = run?.state === 'running' && Boolean(run.stop_requested);
  root.append(el('h2', task.title));
  const title = el('div', undefined, 'status-line');
  title.append(dependencyBlocked ? el('span', '等待前置任务', 'state blocked') : badge(task.state, stopping),
    el('span', project.name, 'field-note'));
  if (state.detail.archivedAt) title.append(el('span', '已归档', 'field-note'));
  if (agent) title.append(el('span', [agentVersion(agent), roleLabels[agent.role]].filter(Boolean).join(' · '), 'field-note'));
  root.append(title);
  const stepper = renderStageStepper(state.detail);
  if (stepper) root.append(stepper);
  root.append(el('p', run?.attempt_no > 1 ? run.instruction : task.description));
  if (team) root.append(el('p', ['团队：' + team.teamName, '阶段：' + (stageLabels[team.stage] ?? team.stage),
    roleLabels[team.role] ?? team.role, team.round ? '第 ' + team.round + ' 轮' : null,
    '审查 ' + team.reviewRounds + '/' + team.maxReviewRounds].filter(Boolean).join(' · '), 'field-note'));
  if (run?.error) root.append(el('p', run.error, 'notice'));
  const primary = el('div', undefined, 'actions');
  const secondary = el('div', undefined, 'actions secondary-actions');
  if (writable && canAccept) {
    primary.append(button('接受成果', (event) => runAction('accept', {}, event.currentTarget), 'primary'),
      button('退回并继续', openRework));
  } else if (writable && capabilities?.cancel) {
    primary.append(button('取消等待', (event) => runAction('stop', {}, event.currentTarget)));
  } else if (writable && ['blocked', 'failed', 'cancelled'].includes(task.state) && capabilities?.rework !== false) {
    primary.append(button('检查后重试', openRework));
  } else if (writable && ['running', 'queued'].includes(task.state)) {
    const stop = button(stopping ? '正在停止…' : '停止执行', (event) => runAction('stop', {}, event.currentTarget));
    stop.disabled = stopping;
    primary.append(stop);
  }
  if (writable && approval?.state === 'pending') {
    for (const [label, decision, style] of [['批准这次写入', 'approve', 'primary'], ['拒绝写入', 'reject', 'quiet']]) {
      primary.append(button(label, (event) => mutate('/approvals/' + approval.id,
        { digest: approval.digest, decision }, event.currentTarget), style));
    }
  }
  const latestPlan = plans[0];
  if (writable && !parent && task.state === 'draft') {
    if (latestPlan && !latestPlan.confirmed_at) {
      primary.append(button('确认这版并执行', (event) => mutate('/tasks/' + task.id + '/plan',
        { command: 'confirm', version: task.version, revision: latestPlan.revision }, event.currentTarget), 'primary'));
    } else if (!latestPlan) primary.append(button('填写方案', openPlan, 'primary'));
  }
  if (writable && capabilities?.archive) secondary.append(button('归档成果', (event) => runAction('archive', {}, event.currentTarget), 'quiet'));
  if (writable && capabilities?.unarchive) secondary.append(button('取消归档', (event) => runAction('unarchive', {}, event.currentTarget), 'quiet'));
  if (parent) {
    secondary.append(button(parent.mode === 'plan' ? '查看所属任务' : '查看开发任务', () => selectTask(parent.task_id), 'quiet'));
  }
  const step = nextStep(state.detail, { writable, canAccept, stopping });
  const card = el('section', undefined, 'next-step tone-' + step.tone);
  card.append(el('span', '下一步', 'next-step-eyebrow'), el('h3', step.title), el('p', step.body, 'field-note'));
  if (primary.childNodes.length) card.append(primary);
  root.append(card);
  if (secondary.childNodes.length) root.append(secondary);
  if (dependencies?.length) {
    const section = el('section');
    section.append(el('h3', '前置任务'));
    for (const dependency of dependencies) {
      section.append(button(dependency.title + ' · ' + (labels[dependency.state] ?? dependency.state),
        () => selectTask(dependency.id), 'quiet'));
    }
    if (dependencyBlocked) {
      section.append(el('p', '等待前置任务全部验收完成后自动入队；也可以取消这个等待中的任务。', 'field-note'));
    }
    root.append(section);
  }
  if (task.state === 'draft' || plans.length || (!parent && ['review_required','blocked','failed','cancelled'].includes(task.state))) {
    const plan = el('section');
    plan.append(el('h3', '方案与工单'));
    if (!plans.length && task.state === 'draft') plan.append(el('p', '填写澄清、Spec 和 Tickets，确认该版本后开始执行。', 'field-note'));
    if (writable && !parent && ['review_required','blocked','failed','cancelled'].includes(task.state)) {
      plan.append(button('提交方案修订', openPlan, 'quiet'));
    }
    if (writable && task.state === 'draft' && !planJobs.some((job) => ['queued','running'].includes(job.state))) {
      const path = '/tasks/' + task.id + '/plan';
      plan.append(roleDispatch('让产品角色拟方案', 'product', project.id, path,
        { command: 'generate', version: task.version }, selectedAgents.get(path)));
    }
    for (const job of planJobs) {
      plan.append(button('产品角色 · ' + (labels[job.state] ?? job.state), () => selectTask(job.child_task_id), 'quiet'));
      if (job.draft && job.result_revision === null) {
        const concurrent = el('details');
        concurrent.append(el('summary', '查看未采用的并行草稿'), el('pre', job.draft.spec), el('pre', job.draft.tickets));
        plan.append(concurrent);
      }
    }
    for (const entry of plans) {
      const revision = el('details');
      revision.open = task.state === 'draft' && entry === plans[0];
      revision.append(el('summary', 'v' + entry.revision + (entry.confirmed_at ? ' · 已确认' : entry === plans[0] ? ' · 待确认' : ' · 已被替代')));
      if (entry.questions) revision.append(el('h3', '澄清'), el('pre', entry.questions));
      revision.append(el('h3', 'Spec'), el('pre', entry.spec), el('h3', 'Tickets'), el('pre', entry.tickets));
      const tools = el('div', undefined, 'actions');
      tools.append(button('下载 Spec', () => downloadText('spec-v' + entry.revision + '.md', entry.spec)),
        button('下载 Tickets', () => downloadText('tickets-v' + entry.revision + '.md', entry.tickets)));
      revision.append(tools);
      plan.append(revision);
    }
    root.append(plan);
  }
  if (approval && ['pending','approved','consuming'].includes(approval.state)) {
    const panel = el('section');
    panel.append(el('h3', '写入审批'), el('p', '目标：此任务的隔离副本。有效期至 ' +
      new Date(approval.expires_at).toLocaleString(), 'field-note'));
    if (approval.state === 'pending') {
      for (const edit of approval.edits) {
        const file = el('details');
        file.append(el('summary', edit.path), el('pre', edit.content));
        panel.append(file);
      }
    } else panel.append(el('p', '批准已记录，正在核对文件和应用提案。', 'field-note'));
    root.append(panel);
  }
  if (reviews.length) {
    const review = el('section');
    review.append(el('h3', '审查回传'));
    for (const entry of reviews) {
      const verdict = entry.verdict === 'approved' ? ' · 通过' : entry.verdict === 'changes_requested' ? ' · 要求返工' : '';
      const row = button('查看审查 · ' + labels[entry.state] + verdict, () => selectTask(entry.child_task_id), 'quiet');
      review.append(row);
      if (entry.summary) review.append(el('p', entry.summary));
      if (entry.feedback) review.append(el('p', '审查结论：' + entry.feedback, 'field-note'));
    }
    root.append(review);
  }
  const scope = el('details', undefined, 'scope');
  scope.append(el('summary', '执行范围'), statusDetails([
    ['任务 ID', task.id], ['Runtime', run?.runtime?.label ?? state.overview?.runtime.label],
    ...(parent ? [['只读输入', parent.mode === 'plan' ? '需求、验收标准和选定文件的路径' : '指定 Run 的差异和检查记录']]
      : [['隔离副本', session.workspace], ['所选文件', paths.join('、')]]),
    ['验收标准', acceptance || '未填写'],
    ['原生会话', session.native_session_id ?? '尚未建立'],
    ...(run?.attempt_no > 1 ? [['原始需求', task.description]] : []),
  ]));
  const history = el('section');
  history.append(el('h3', '执行记录'));
  for (const attempt of runs) {
    const panel = el('details');
    panel.open = attempt.id === run.id;
    const summary = el('summary', '第 ' + attempt.attempt_no + ' 次执行 · ' + (labels[attempt.state] ?? attempt.state));
    panel.append(summary, statusDetails([
      ['Run', attempt.id], ['这次要求', attempt.instruction],
      ...(attempt.runtime?.skills?.length ? [['Skills', attempt.runtime.skills.map(skillLabel).join('、')]] : []),
      ...(attempt.native_session_id ? [[attempt.resumed ? '已续接会话' : '已建立会话', attempt.native_session_id]] : []),
    ]));
    if (attempt.error) panel.append(el('p', attempt.error, 'field-note'));
    const decision = approvals.find((entry) => entry.run_id === attempt.id);
    if (decision && !['pending','approved','consuming'].includes(decision.state)) {
      const states = { consumed: '已批准并写入', rejected: '已拒绝', expired: '已过期', interrupted: '应用时中断', failed: '应用失败' };
      panel.append(el('p', '写入审批 · ' + (states[decision.state] ?? decision.state), 'field-note'));
    }
    if (attempt.evidence) {
      const evidence = attempt.evidence;
      panel.append(el('h3', '执行器摘要'), el('p', evidence.summary),
        statusDetails([['基线提交', evidence.revision], ['本次变更', evidence.changes.map((change) => change.path).join('、') || '没有文件变更']]));
      panel.append(el('h3', '核对记录'));
      const checkList = el('ul', undefined, 'checks');
      for (const check of evidence.checks) {
        const item = el('li', checks[check.status] + ' · ' + check.name);
        item.append(el('small', check.detail));
        checkList.append(item);
      }
      panel.append(checkList);
      if (evidence.diff) {
        const diff = el('details');
        diff.append(el('summary', '查看实际差异'), el('pre', evidence.diff));
        panel.append(diff);
        if (attempt.state === 'succeeded' && evidence.changes.length) {
          const download = el('a', '下载补丁', 'patch-download');
          download.href = '/api/v1/tasks/' + task.id + '/runs/' + attempt.id + '/patch';
          download.download = 'agentos-' + attempt.id + '.patch';
          const guidance = el('p', '本补丁包含这次执行相对其输入文件的改动。应用前先运行 ', 'field-note');
          guidance.append(el('code', 'git apply --check -p2 <补丁文件>'), document.createTextNode('。'));
          panel.append(download, guidance);
        }
      }
      if (writable && !parent && attempt.state === 'succeeded' && !reviews.some((entry) => entry.parent_run_id === attempt.id)) {
        const path = '/tasks/' + task.id + '/review';
        panel.append(roleDispatch('发给审查', 'reviewer', project.id, path,
          { runId: attempt.id }, selectedAgents.get(path + attempt.id), legacyReviewer));
      }
    }
    history.append(panel);
  }
  root.append(history, scope);
}
async function selectTask(id, view = 'work') {
  state.id = id;
  state.detail = null;
  show(view);
  renderQueue();
  if (view === 'decisions' && state.decisions) renderDecisions();
  renderDetail();
  try {
    const detail = await api('/tasks/' + id);
    if (state.id !== id) return;
    state.detail = detail;
    renderDetail();
    if (state.view !== view) return;
    if (view === 'decisions') byId('detail').focus({ preventScroll: true });
    if (window.matchMedia('(max-width: 750px)').matches) byId('detail').scrollIntoView({ block: 'start' });
  } catch (error) { notice(error.message); }
}
function renderOverview(previous) {
  const overview = state.overview;
  renderFirstRun();
  byId('restore-inspection').hidden = !overview.inspection;
  byId('schedule-form').hidden = Boolean(overview.inspection);
  byId('runtime-version').textContent = (overview.runtimes ?? [overview.runtime])
    .filter((runtime) => runtime.available).map((runtime) => runtime.label + ' · ' + runtime.version).join(' / ') ||
    '执行器不可用';
  renderQueue();
  renderWorkFocus();
  renderNavBadges();
  autoSelectWorkTask();
  const projectsChanged = JSON.stringify(overview.projects) !== JSON.stringify(previous?.projects);
  const runtimesChanged = JSON.stringify(overview.runtimes ?? overview.runtime) !== JSON.stringify(previous?.runtimes ?? previous?.runtime);
  const agentsChanged = JSON.stringify(overview.agents) !== JSON.stringify(previous?.agents);
  const teamsChanged = JSON.stringify(overview.teams) !== JSON.stringify(previous?.teams) ||
    JSON.stringify(overview.teamRuns) !== JSON.stringify(previous?.teamRuns);
  if (projectsChanged || JSON.stringify(overview.roots) !== JSON.stringify(previous?.roots)) renderProjects();
  if (projectsChanged) {
    const picker = byId('schedule-project');
    const selected = picker.value;
    picker.replaceChildren(...overview.projects.map((project) => new Option(project.name, project.id)));
    if (overview.projects.some((project) => project.id === selected)) picker.value = selected;
    const decisionPicker = byId('decision-project');
    const decisionProject = decisionPicker.value;
    decisionPicker.replaceChildren(new Option('全部项目', ''),
      ...overview.projects.map((project) => new Option(project.name, project.id)));
    if (overview.projects.some((project) => project.id === decisionProject)) decisionPicker.value = decisionProject;
    const outcomePicker = byId('outcome-project');
    const outcomeProject = outcomePicker.value;
    outcomePicker.replaceChildren(new Option('全部项目', ''),
      ...overview.projects.map((project) => new Option(project.name, project.id)));
    if (overview.projects.some((project) => project.id === outcomeProject)) outcomePicker.value = outcomeProject;
    const ideaPicker = byId('idea-project');
    const ideaProject = ideaPicker.value;
    ideaPicker.replaceChildren(new Option('未指定项目', ''),
      ...overview.projects.map((project) => new Option(project.name, project.id)));
    if (overview.projects.some((project) => project.id === ideaProject)) ideaPicker.value = ideaProject;
  }
  if (runtimesChanged) {
    const picker = byId('schedule-runtime');
    const selected = picker.value;
    picker.replaceChildren(new Option('默认 · ' + overview.runtime.label, ''), ...runtimeOptions()
      .filter((runtime) => runtime.available).map((runtime) => new Option(runtime.label, runtime.id)));
    if ([...picker.options].some((option) => option.value === selected)) picker.value = selected;
  }
  if (runtimesChanged || JSON.stringify(overview.roots) !== JSON.stringify(previous?.roots)) renderSettings();
  if (projectsChanged || runtimesChanged || agentsChanged) updateScheduleAgentOptions();
  if (projectsChanged || runtimesChanged || agentsChanged || overview.inspection !== previous?.inspection) renderAgents();
  if (teamsChanged || projectsChanged || agentsChanged) renderTeams();
  if ((runtimesChanged || agentsChanged) && state.schedules && state.view === 'schedules') renderSchedules();
  byId('agent-create').disabled = overview.inspection || !overview.projects.length;
  byId('agent-migrate').disabled = overview.inspection || !overview.projects.length;
  byId('topic-create').disabled = overview.inspection || !state.topicBindings || !overview.tasks.length;
  if (projectsChanged || runtimesChanged || JSON.stringify(overview.sessions) !== JSON.stringify(previous?.sessions)) renderSessions();
}
let stream;
let nextConnection = 0;
function openEvents() {
  if (stream || Date.now() < nextConnection || !Number.isSafeInteger(state.overview?.cursor)) return;
  const socket = new WebSocket('ws://' + location.host + '/api/v1/ws');
  stream = socket;
  let latestEvent = 0;
  let eventRefresh;
  socket.addEventListener('open', () => socket.send(JSON.stringify({ op: 'subscribe', after: state.overview.cursor })));
  socket.addEventListener('message', (event) => {
    if (stream !== socket) return;
    const update = JSON.parse(event.data);
    if (update.type === 'resync_required') {
      latestEvent = 0;
      clearTimeout(eventRefresh);
      eventRefresh = undefined;
      void refresh(true);
      return;
    }
    if (update.type !== 'events' && update.type !== 'snapshot') return;
    latestEvent = Math.max(latestEvent, update.cursor);
    if (state.overview.cursor >= latestEvent) return;
    if (!eventRefresh) eventRefresh = setTimeout(async () => {
      eventRefresh = undefined;
      await refresh();
      if (stream === socket && state.connected && state.overview.cursor < latestEvent) await refresh(true);
    }, 80);
  });
  socket.addEventListener('close', () => {
    clearTimeout(eventRefresh);
    if (stream !== socket) return;
    stream = undefined;
    nextConnection = Date.now() + 3000;
  });
}
let refreshJob;
let refreshRequested = false;
function refresh(force = false) {
  if (refreshJob) {
    if (force) refreshRequested = true;
    return refreshJob;
  }
  refreshJob = (async () => {
    do {
      refreshRequested = false;
      await fetchOverview();
    } while (refreshRequested);
  })().finally(() => { refreshJob = null; });
  return refreshJob;
}
async function fetchOverview() {
  try {
    const overview = await api('/overview');
    const previous = state.overview;
    const changed = JSON.stringify(overview) !== JSON.stringify(previous);
    const taskId = state.id;
    state.overview = overview;
    state.connected = true;
    state.lastSyncedAt = Date.now();
    state.offlineSnapshot = null;
    saveOfflineSnapshot(overview);
    if (previous && overview.cursor < previous.cursor && stream) {
      stream.close();
      stream = undefined;
    }
    openEvents();
    byId('signin').hidden = true;
    byId('workspace').hidden = false;
    byId('connection').textContent = '本机已连接';
    updateOfflineBanner();
    if (changed) renderOverview(previous);
    if (state.view === 'settings') await refreshSettings();
    if (state.view === 'decisions') await refreshDecisions();
    if (state.view === 'outcomes') await refreshOutcomes();
    if (state.view === 'schedules') {
      const schedules = await api('/schedules');
      if (JSON.stringify(schedules) !== JSON.stringify(state.schedules)) { state.schedules = schedules; renderSchedules(); }
    }
    if (state.view === 'memories') await loadMemories();
    if (state.view === 'workflows') await refreshWorkflows();
    if (state.view === 'office') await refreshOffice();
    if (state.view === 'ideas') await refreshIdeas();
    if (state.view === 'devices') await refreshDevices();
    if (taskId) {
      try {
        const latest = await api('/tasks/' + taskId);
        if (state.id === taskId && (JSON.stringify(latest) !== JSON.stringify(state.detail) ||
          JSON.stringify(overview.agents) !== JSON.stringify(previous?.agents))) {
          state.detail = latest;
          renderDetail();
        }
      } catch (error) {
        if (error.status !== 404) throw error;
        if (state.id === taskId) {
          state.id = state.detail = null;
          renderFirstRun();
          renderQueue();
          renderDetail();
          notice('上次打开的任务在当前数据中不存在。');
        }
      }
    }
  } catch (error) {
    state.connected = false;
    if (error.status === 401) {
      byId('signin').hidden = false;
      byId('workspace').hidden = true;
      state.offlineSnapshot = null;
    } else {
      byId('connection').textContent = '未连接 · 保留上次同步';
      if (!state.overview) {
        const snapshot = readOfflineSnapshot();
        if (snapshot) {
          state.overview = snapshot.overview;
          state.lastSyncedAt = snapshot.savedAt;
          state.offlineSnapshot = snapshot.savedAt;
          byId('signin').hidden = true;
          byId('workspace').hidden = false;
          renderOverview(undefined);
        } else {
          byId('signin').hidden = false;
          byId('login-error').textContent = '无法连接本机 Agent OS Core，请确认 Core 已启动后重试。';
        }
      }
    }
    updateOfflineBanner();
  }
}
async function login(token) {
  try {
    await api('/login', { token });
    byId('login-error').textContent = '';
    await refresh(true);
  } catch (error) { byId('signin').hidden = false; byId('login-error').textContent = error.message; }
}
async function runAction(command, extras, trigger, errorNode) {
  const current = state.detail?.task;
  if (!current || !state.connected) {
    if (!state.connected) notice('当前为离线只读快照，重新连接后才能操作。');
    return false;
  }
  trigger.disabled = true;
  try {
    await api('/tasks/' + current.id, { command, version: current.version, ...extras });
    notice();
    await refresh(true);
    return true;
  } catch (error) {
    if (errorNode) errorNode.textContent = error.message;
    else notice(error.message);
    await refresh(true);
    return false;
  } finally { trigger.disabled = false; }
}
function openRework() {
  byId('rework-error').textContent = '';
  const form = byId('rework-form');
  form.reset();
  if (state.detail.runs[0].error?.includes('续接失败')) form.elements.fresh.checked = true;
  byId('rework-dialog').showModal();
  form.elements.feedback.focus();
}
function openPlan() {
  const { task, plans } = state.detail;
  state.planDraft = { id: task.id, version: task.version };
  const form = byId('plan-form');
  for (const key of ['questions','spec','tickets']) form.elements[key].value = plans[0]?.[key] ?? '';
  byId('plan-error').textContent = '';
  byId('plan-dialog').showModal();
  form.elements.spec.focus();
}
function downloadText(name, content) {
  const objectUrl = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  const link = el('a');
  link.href = objectUrl;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}
async function mutate(path, fields, trigger, errorNode, key) {
  if (!state.connected) {
    notice('当前为离线只读快照，重新连接后才能操作。');
    return false;
  }
  trigger.disabled = true;
  try {
    const result = await api(path, fields, key);
    notice(result.reason || '');
    await refresh(true);
    return true;
  } catch (error) {
    if (errorNode) errorNode.textContent = error.message;
    else notice(error.message);
    await refresh(true);
    return false;
  } finally { trigger.disabled = false; }
}

function renderSchedules() {
  const root = byId('schedule-list');
  root.replaceChildren();
  const schedules = state.schedules ?? [];
  if (!schedules.length) root.append(el('p', '还没有计划。', 'empty'));
  const names = { active: '已启用', paused: '已暂停', completed: '已结束' };
  for (const plan of schedules) {
    const group = el('section', undefined, 'project-entry');
    group.append(el('h3', plan.title));
    const rule = plan.rule.kind === 'cron' ? 'Cron ' + plan.rule.expression + ' · ' + plan.rule.timezone
      : plan.rule.kind === 'interval' ? '每 ' + (plan.rule.everyMs / 60_000) + ' 分钟' : '执行一次';
    group.append(el('p', [names[plan.state], plan.agent && agentVersion(plan.agent),
      runtimeOptions().find(({id}) => id === plan.runtime_id)?.label ?? plan.runtime_id,
      rule, plan.next_at ? '下次 ' + new Date(plan.next_at).toLocaleString() : null]
      .filter(Boolean).join(' · '), 'field-note'));
    if (plan.agent?.enabled === false) group.append(el('p', 'Agent 已停用，触发时会记录跳过。', 'field-note'));
    if (plan.agent?.requireApproval) group.append(el('p', 'Agent 要求每次写入前审批。', 'field-note'));
    const actions = el('div', undefined, 'actions');
    const commands = state.overview.inspection ? [] : [['立即运行','run']];
    if (!state.overview.inspection && plan.state === 'active') commands.push(['暂停','pause']);
    if (!state.overview.inspection && plan.state === 'paused') commands.push(['恢复','resume']);
    for (const [title, command] of commands) {
      actions.append(button(title, async (event) => {
        state.scheduleActions ??= new Map();
        const intent = plan.id + ':' + command;
        const key = state.scheduleActions.get(intent) ?? crypto.randomUUID();
        state.scheduleActions.set(intent, key);
        if (await mutate('/schedules/' + plan.id, { command }, event.currentTarget, null, key)) {
          state.scheduleActions.delete(intent);
        }
      }, 'quiet'));
    }
    const current = plan.agent && state.overview.agents.find((agent) => agent.id === plan.agent.id);
    const currentRuntime = current && runtimeOptions().find(({ id }) => id === current.runtimeId);
    if (!state.overview.inspection && current?.enabled && current.version > plan.agent.version && currentRuntime?.available) {
      group.append(el('p', ['可更新为 ' + agentVersion(current), currentRuntime.label,
        current.requireApproval ? 'Agent 强制写入审批' : null].filter(Boolean).join(' · '), 'field-note'));
      actions.append(button('更新到 v' + current.version, (event) => mutate('/schedules/' + plan.id,
        { command: 'updateAgent', expectedVersion: plan.agent.version, version: current.version }, event.currentTarget), 'quiet'));
    }
    group.append(actions);
    for (const fire of plan.history) {
      const at = new Date(fire.due_at).toLocaleString();
      if (fire.task_id) group.append(button(at + ' · ' + (labels[fire.task_state] ?? fire.task_state), () => selectTask(fire.task_id), 'row'));
      else group.append(el('p', at + ' · 跳过：' + fire.reason, 'field-note'));
    }
    root.append(group);
  }
}
function updateScheduleAgentOptions(keepSelection = true) {
  const { projectId, agentChoice } = byId('schedule-form').elements;
  const selected = keepSelection && agentChoice.value ? agentChoice.selectedOptions[0] : null;
  agentChoice.replaceChildren(...projectAgentOptions(projectId.value));
  if (selected) {
    if (![...agentChoice.options].some((option) => option.value === selected.value)) agentChoice.add(selected);
    agentChoice.value = selected.value;
  }
  agentChoice.hidden = byId('schedule-agent-label').hidden = agentChoice.options.length < 2;
  renderScheduleAgentPolicy();
}
function renderScheduleAgentPolicy() {
  const { agentChoice, runtimeId } = byId('schedule-form').elements;
  const selected = state.overview.agents.find((agent) => agentOptionValue(agent) === agentChoice.value && agent.enabled);
  const runtime = selected && runtimeOptions().find((runtime) => runtime.id === selected.runtimeId && runtime.available);
  const usesAgent = Boolean(agentChoice.value);
  runtimeId.disabled = runtimeId.hidden = byId('schedule-runtime-label').hidden = usesAgent;
  const policy = byId('schedule-agent-policy');
  policy.hidden = !usesAgent;
  policy.textContent = selected && runtime
    ? [runtime.label, '固定 ' + agentVersion(selected), selected.requireApproval ? '写入必须审批' : null].filter(Boolean).join(' · ')
    : '所选 Agent 已更新或不可用，请重新选择。';
}
function scheduleFields() {
  const form = byId('schedule-form');
  for (const kind of ['once','interval','cron']) {
    const group = byId('schedule-' + kind);
    group.hidden = form.elements.kind.value !== kind;
    for (const item of group.querySelectorAll('input')) item.disabled = group.hidden;
  }
}
function renderTaskChoices() {
  const form = byId('task-form');
  const projectId = form.elements.projectId.value;
  const available = new Set(runtimeOptions().filter((runtime) => runtime.available).map((runtime) => runtime.id));
  const sessions = state.overview.sessions.filter((entry) => entry.project_id === projectId &&
    available.has(entry.runtime_id) && entry.local_workspace !== false && entry.agent?.enabled !== false);
  form.elements.sessionId.replaceChildren(new Option('新建会话', ''),
    ...sessions.map((entry) => new Option(entry.title, entry.id)));
  form.elements.agentChoice.replaceChildren(...projectAgentOptions(projectId));
  const candidates = state.overview.tasks.filter((task) => task.project_id === projectId &&
    !task.child_task && task.state !== 'completed');
  form.elements.dependsOn.replaceChildren(...candidates.map((task) =>
    new Option(task.title + ' · ' + (labels[task.state] ?? task.state), task.id)));
}
function renderTaskPolicy() {
  const { sessionId, agentChoice, runtimeId } = byId('task-form').elements;
  const session = state.overview.sessions.find((item) => item.id === sessionId.value);
  const selected = state.overview.agents.find((agent) => agentOptionValue(agent) === agentChoice.value);
  const agent = session ? session.agent : selected;
  agentChoice.disabled = Boolean(session);
  agentChoice.hidden = byId('task-agent-field').hidden = Boolean(session) || agentChoice.options.length < 2;
  runtimeId.disabled = Boolean(session || selected);
  if (session || selected) runtimeId.value = session?.runtime_id ?? selected.runtimeId;
  const policy = byId('task-agent-policy');
  policy.hidden = !agent;
  policy.textContent = agent ? agentVersion(agent) + (agent.requireApproval ? ' · 写入必须审批' : '') : '';
}
function parseTaskPaths(value) {
  return [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}
function syncTaskFiles() {
  const paths = parseTaskPaths(byId('task-form').elements.paths.value);
  const selected = new Set(paths.map((path) => path.toLowerCase()));
  for (const item of byId('task-file-options').querySelectorAll('input[type=checkbox]')) {
    item.checked = paths.includes(item.value);
    item.disabled = !item.checked && (paths.length >= 12 || selected.has(item.value.toLowerCase()));
  }
  const page = state.taskFilePage?.page;
  if (page) {
    byId('task-file-status').textContent = '已选 ' + paths.length + ' / 12 项。' +
      (page.entries.length ? '' : ' 本层没有可选文件。');
  }
}
async function loadTaskFiles(directory = '', offset = 0, moveFocus = false) {
  const form = byId('task-form');
  const projectId = form.elements.projectId.value;
  const request = { projectId };
  state.taskFilePage = request;
  const options = byId('task-file-options');
  const navigation = byId('task-file-navigation');
  const status = byId('task-file-status');
  const up = directory.split('/').slice(0, -1).join('/');
  options.replaceChildren();
  navigation.replaceChildren();
  if (directory) navigation.append(button('上一级', () => loadTaskFiles(up, 0, true), 'quiet'));
  if (offset) navigation.append(button('上一页', () => loadTaskFiles(directory, Math.max(0, offset - 100), true), 'quiet'));
  byId('task-file-path').textContent = directory || '仓库根目录';
  status.textContent = '正在读取当前提交…';
  try {
    const params = new URLSearchParams({ directory, offset });
    const page = await api('/projects/' + projectId + '/files?' + params);
    if (state.taskFilePage !== request || !byId('task-dialog').open) return;
    request.page = page;
    if (page.nextOffset !== null) navigation.append(button('下一页', () => loadTaskFiles(directory, page.nextOffset, true), 'quiet'));
    for (const entry of page.entries) {
      if (entry.directory) {
        options.append(button('打开 ' + entry.name, () => loadTaskFiles(entry.path, 0, true), 'quiet'));
        continue;
      }
      const label = el('label', undefined, 'checkbox');
      const checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.value = entry.path;
      checkbox.addEventListener('change', () => {
        const paths = parseTaskPaths(form.elements.paths.value).filter((path) => path !== entry.path);
        if (checkbox.checked) {
          paths.push(entry.path);
          state.pickedTaskPaths.add(entry.path);
        } else state.pickedTaskPaths.delete(entry.path);
        form.elements.paths.value = paths.join('\n');
        syncTaskFiles();
      });
      label.append(checkbox, document.createTextNode(entry.name));
      options.append(label);
    }
    syncTaskFiles();
  } catch (error) {
    if (state.taskFilePage === request) status.textContent = error.message;
  }
  if (moveFocus && state.taskFilePage === request && byId('task-file-picker').open) {
    (options.querySelector('button,input:not(:disabled)') ?? navigation.querySelector('button') ??
      byId('task-file-picker').querySelector('summary')).focus();
  }
}
byId('team-nav').addEventListener('click', () => show('teams'));
byId('team-create').addEventListener('click', () => openTeam());
byId('team-run-create').addEventListener('click', () => openTeamRun());
byId('team-form').elements.projectId.addEventListener('change', (event) => {
  teamMemberOptions(event.currentTarget.value);
  teamLeaderOptions(event.currentTarget.value);
});
byId('team-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const current = state.teamEdit;
  const error = byId('team-error');
  error.textContent = '';
  const picks = (role) => [...form.elements[role].selectedOptions].map((option) => option.value);
  const members = { product: picks('product'), developer: picks('developer'), reviewer: picks('reviewer') };
  if (!members.product.length || !members.developer.length || !members.reviewer.length) {
    error.textContent = '请先为项目创建并选择产品、开发、审查 Agent。';
    return;
  }
  const input = { name: form.elements.name.value, maxReviewRounds: Number(form.elements.maxReviewRounds.value),
    autoRework: form.elements.autoRework.checked, requirePlanConfirmation: form.elements.requirePlanConfirmation.checked,
    leaderAgentId: form.elements.leaderAgentId.value || null, enabled: form.elements.enabled.checked, members };
  if (current) input.version = current.version;
  else input.projectId = form.elements.projectId.value;
  const path = current ? '/teams/' + current.id : '/teams';
  if (await mutate(path, input, form.querySelector('[type=submit]'), error)) {
    byId('team-dialog').close();
    byId('team-status').textContent = '团队已保存。';
  }
});
byId('team-run-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  const input = { title: values.title, description: values.description, paths: parseTaskPaths(values.paths),
    acceptance: values.acceptance, requireApproval: Boolean(values.requireApproval) };
  const fingerprint = JSON.stringify([values.teamId, input]);
  if (state.teamRunSubmission?.fingerprint !== fingerprint) {
    state.teamRunSubmission = { fingerprint, key: crypto.randomUUID() };
  }
  const submit = form.querySelector('[type=submit]');
  const error = byId('team-run-error');
  error.textContent = '';
  submit.disabled = true;
  try {
    const result = await api('/teams/' + values.teamId + '/runs', input, state.teamRunSubmission.key);
    state.teamRunSubmission = null;
    byId('team-run-dialog').close();
    await refresh(true);
    await selectTask(result.rootTaskId);
  } catch (failure) {
    error.textContent = failure.message;
  } finally {
    submit.disabled = false;
  }
});
byId('work-nav').addEventListener('click', () => show('work'));
byId('office-nav').addEventListener('click', () => show('office'));
byId('idea-nav').addEventListener('click', () => show('ideas'));
byId('device-nav').addEventListener('click', () => show('devices'));
byId('decision-nav').addEventListener('click', () => show('decisions'));
byId('outcome-nav').addEventListener('click', () => show('outcomes'));
byId('workflow-nav').addEventListener('click', () => show('workflows'));
byId('outcome-project').addEventListener('change', resetOutcomePage);
byId('outcome-state').addEventListener('change', resetOutcomePage);
byId('office-static').addEventListener('change', (event) => {
  state.officeStatic = event.currentTarget.checked;
  try { localStorage.setItem('agentos.office.static', state.officeStatic ? '1' : '0'); } catch { /* Storage may be unavailable. */ }
  updateOfficeMotion();
});
byId('device-code-create').addEventListener('click', (event) => createDeviceCode(event.currentTarget));
byId('idea-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const errorNode = byId('idea-error');
  errorNode.textContent = '';
  const projectId = byId('idea-project').value;
  const submit = byId('idea-save');
  submit.disabled = true;
  try {
    await api('/ideas', { body: form.elements.body.value.trim(), ...(projectId ? { projectId } : {}) });
    form.reset();
    notice('创意草稿已保存。');
    await refreshIdeas();
  } catch (error) {
    errorNode.textContent = error.message;
  } finally {
    submit.disabled = Boolean(state.overview?.inspection);
  }
});
byId('briefing-refresh').addEventListener('click', () => {
  state.savedBriefing = null;
  state.briefingSavedDate = null;
  if (state.view === 'ideas') void refreshIdeas();
});
byId('briefing-copy').addEventListener('click', async () => {
  const data = displayedBriefing();
  if (!data) return;
  try {
    await navigator.clipboard.writeText(data.markdown);
    notice('简报 Markdown 已复制。');
  } catch {
    notice('浏览器不允许访问剪贴板，可改为下载 Markdown。');
  }
});
byId('briefing-download').addEventListener('click', () => {
  const data = displayedBriefing();
  if (data) downloadText('agentos-briefing-' + data.date + '.md', data.markdown);
});
byId('briefing-save').addEventListener('click', async (event) => {
  const trigger = event.currentTarget;
  trigger.disabled = true;
  try {
    const saved = await api('/briefings', {});
    notice('已保存 ' + saved.date + ' 的简报。');
    await refreshIdeas();
  } catch (error) {
    notice(error.message);
  } finally {
    trigger.disabled = Boolean(state.overview?.inspection) || !state.briefing;
  }
});
byId('briefing-schedule-save').addEventListener('click', async (event) => {
  const trigger = event.currentTarget;
  const enabled = byId('briefing-schedule-enabled').checked;
  const timeOfDay = byId('briefing-schedule-time').value;
  trigger.disabled = true;
  try {
    state.briefingSchedule = await api('/briefing/schedule', { enabled, timeOfDay });
    applyBriefingScheduleControls(state.briefingSchedule);
    notice(enabled ? '已保存每日简报计划。' : '已停用每日简报。');
    await refreshIdeas();
  } catch (error) {
    notice(error.message);
  } finally {
    trigger.disabled = false;
  }
});
byId('workflow-create').addEventListener('click', () => openWorkflowEditor(null));
byId('workflow-add-node').addEventListener('click', () => addWorkflowNodeEditor({
  key: 'node' + (byId('workflow-nodes').querySelectorAll('[data-workflow-node]').length + 1), type: 'agent',
}));
byId('workflow-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const errorNode = byId('workflow-error');
  errorNode.textContent = '';
  const fieldsets = [...byId('workflow-nodes').querySelectorAll('[data-workflow-node]')];
  if (!fieldsets.length) {
    errorNode.textContent = '至少需要一个节点。';
    return;
  }
  const nodes = [];
  for (const fieldset of fieldsets) {
    const value = (field) => (fieldset.querySelector('[data-field="' + field + '"]')?.value ?? '').trim();
    const type = value('type') || 'agent';
    const node = { key: value('key'), type, title: value('title'), description: value('description'),
      dependsOn: value('dependsOn').split(',').map((item) => item.trim()).filter(Boolean),
      onError: value('onError') || 'fail' };
    if (type === 'agent') {
      node.paths = value('paths').split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
      node.acceptance = value('acceptance');
      const agent = value('agent');
      if (agent) {
        const separator = agent.lastIndexOf(':');
        node.agent = { id: agent.slice(0, separator), version: Number(agent.slice(separator + 1)) };
      }
      if (fieldset.querySelector('[data-field="requireApproval"]')?.checked) node.requireApproval = true;
    }
    nodes.push(node);
  }
  const edit = state.workflowEdit;
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    if (edit?.id) {
      await api('/workflows/' + edit.id + '/versions', { graph: { nodes } });
      state.workflowId = edit.id;
      notice('已保存新版本草稿，发布后可运行。');
    } else {
      const created = await api('/workflows', {
        projectId: byId('workflow-project').value,
        name: form.elements.name.value.trim(),
        graph: { nodes },
      });
      state.workflowId = created.id;
      notice('已保存工作流草稿，发布后可运行。');
    }
    byId('workflow-dialog').close();
    await refresh(true);
  } catch (error) {
    errorNode.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
for (const key of ['project','kind']) byId('decision-' + key).addEventListener('change', () => {
  state.decisionOffset = 0;
  state.decisionPrevious = [];
  loadDecisionPage();
});
byId('project-nav').addEventListener('click', () => show('projects'));
byId('session-nav').addEventListener('click', () => show('sessions'));
byId('memory-nav').addEventListener('click', () => show('memories'));
byId('settings-nav').addEventListener('click', () => show('settings'));
byId('agent-create').addEventListener('click', () => openAgent());
byId('agent-migrate').addEventListener('click', () => openAgent(undefined, true));
byId('agent-legacy-bot').addEventListener('change', (event) => void previewLegacyBot(event.currentTarget.value));
byId('agent-form').elements.role.addEventListener('change', renderAgentPolicy);
byId('agent-form').elements.projectId.addEventListener('change', (event) => {
  void loadAgentSkills(event.currentTarget.value);
  renderLegacyBotNote();
});
byId('agent-skill-choice').addEventListener('change', () => {
  resetSkillPreview();
  byId('agent-skill-status').textContent = '';
});
byId('agent-skill-preview').addEventListener('click', previewAgentSkill);
byId('agent-skill-refresh').addEventListener('click', () => {
  const { projectId, selected } = state.agentSkills;
  void loadAgentSkills(projectId, selected);
});
byId('agent-skill-attach').addEventListener('click', () => {
  const { selected, preview } = state.agentSkills;
  if (!preview) return;
  const index = selected.findIndex((skill) => skill.name === preview.name);
  if (index < 0 && selected.length >= 6) {
    byId('agent-skill-status').textContent = '每个 Agent 最多选择 6 个 Skill。';
    return;
  }
  selected[index < 0 ? selected.length : index] = preview;
  renderBoundSkills();
  resetSkillPreview();
  byId('agent-skill-status').textContent = '已选择 ' + skillLabel(preview);
  byId('agent-skill-choice').focus();
});
byId('agent-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const current = state.agentEdit;
  const migration = state.agentMigration;
  const error = byId('agent-error');
  error.textContent = '';
  if (migration && !migration.bot) {
    error.textContent = '请先选择并读取已导入的旧 Bot。';
    return;
  }
  const input = { ...Object.fromEntries(new FormData(form)),
    requireApproval: !form.elements.requireApproval.disabled && form.elements.requireApproval.checked,
    enabled: form.elements.enabled.checked, version: current?.version, skills: state.agentSkills.selected,
    legacyRecordId: migration?.bot.recordId };
  const path = current ? '/agents/' + current.id : migration ? '/agents/legacy-bots' : '/agents';
  if (await mutate(path, input, form.querySelector('[type=submit]'), error)) {
    byId('agent-dialog').close();
    const target = current && byId('agent-list').querySelector('[data-agent-id="' + CSS.escape(current.id) + '"]');
    (target || byId(migration ? 'agent-migrate' : 'agent-create')).focus();
    byId('agent-status').textContent = 'Agent 已保存。';
  }
});
byId('feishu-create').addEventListener('click', () => editFeishu());
byId('feishu-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const current = state.feishuEdit;
  const values = Object.fromEntries(new FormData(form));
  const input = { ...values, botOpenId: values.botOpenId?.trim() || undefined,
    enabled: form.elements.enabled.checked, version: current?.version };
  const error = byId('feishu-error');
  error.textContent = '';
  const path = '/channels/feishu' + (current ? '/' + current.id : '');
  if (await mutate(path, input, form.querySelector('[type=submit]'), error)) {
    byId('feishu-dialog').close();
    const edit = current && byId('channel-list').querySelector('[data-feishu-action="' + CSS.escape(current.id + ':edit') + '"]');
    (edit || byId('feishu-create')).focus();
    byId('feishu-status').textContent = '飞书实例已保存。';
  }
});
byId('topic-create').addEventListener('click', () => openTopic());
byId('backup-create').addEventListener('click', () => backupOperation());
byId('topic-form').elements.notify.addEventListener('change', topicNotificationFields);
byId('topic-candidate').addEventListener('change', (event) => {
  const choice = state.topicEdit.candidates.find((item) => item.id === event.currentTarget.value);
  if (!choice) return;
  const { channel, chatId, threadId } = byId('topic-form').elements;
  channel.value = choice.botId;
  chatId.value = choice.chatId;
  threadId.value = choice.threadId;
});
byId('topic-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = Object.fromEntries(new FormData(form));
  const { current } = state.topicEdit;
  const { candidate, notify, anchorMessageId, ...data } = fields;
  const input = { ...data, notify: Boolean(notify), anchorMessageId: anchorMessageId || undefined,
    legacyRecordId: current?.legacy_record_id ?? (candidate || undefined), expectedRevision: current ? current.revision : null };
  const error = byId('topic-error');
  error.textContent = '';
  if (await mutate('/topics', input, form.querySelector('[type=submit]'), error)) {
    byId('topic-dialog').close();
    if (!byId('topic-create').disabled) byId('topic-create').focus();
    byId('topic-status').textContent = '绑定已保存。';
  }
});
byId('session-project').addEventListener('change', renderSessions);
byId('memory-project').addEventListener('change', () => {
  state.memories = [];
  byId('memory-status').textContent = '';
  renderMemories();
  void loadMemories(true);
});
byId('memory-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const projectId = byId('memory-project').value;
  if (!projectId) { byId('memory-error').textContent = '请先选择项目。'; return; }
  const data = Object.fromEntries(new FormData(form));
  const submit = byId('memory-save');
  submit.disabled = true;
  try {
    await api('/memories', { projectId, title: data.title, content: data.content });
    form.reset();
    byId('memory-error').textContent = '';
    notice('记忆已保存。');
    await loadMemories(true);
  } catch (error) { byId('memory-error').textContent = error.message; }
  finally { submit.disabled = !projectId || Boolean(state.overview?.inspection); }
});
byId('schedule-nav').addEventListener('click', () => show('schedules'));
byId('schedule-project').addEventListener('change', () => updateScheduleAgentOptions(false));
byId('schedule-agent').addEventListener('change', renderScheduleAgentPolicy);
byId('schedule-kind').addEventListener('change', scheduleFields);
byId('task-project').addEventListener('change', () => {
  const paths = byId('task-form').elements.paths;
  if (state.pickedTaskPaths.size) {
    paths.value = parseTaskPaths(paths.value).filter((path) => !state.pickedTaskPaths.has(path)).join('\n');
    state.pickedTaskPaths.clear();
  }
  renderTaskChoices();
  renderTaskPolicy();
  state.taskFilePage = undefined;
  if (byId('task-file-picker').open) void loadTaskFiles();
});
byId('task-file-picker').addEventListener('toggle', (event) => {
  if (event.currentTarget.open && !state.taskFilePage) void loadTaskFiles();
});
byId('task-form').elements.paths.addEventListener('input', syncTaskFiles);
byId('task-session').addEventListener('change', renderTaskPolicy);
byId('task-agent').addEventListener('change', renderTaskPolicy);
function openTaskForm(session, idea = null) {
  const projects = taskProjects();
  if (!projects.length || !state.overview.runtime.available) {
    notice(!projects.length ? '请先注册并授权一个项目。' : '当前没有可用执行器，请先在设置中检查。');
    return;
  }
  const form = byId('task-form');
  form.reset();
  state.ideaConvertId = idea?.id ?? null;
  byId('compose-title').textContent = idea ? '将创意转为任务' : '新建任务';
  state.pickedTaskPaths = new Set();
  state.taskFilePage = undefined;
  byId('task-file-picker').open = false;
  form.elements.projectId.replaceChildren(...projects.map((project) => new Option(project.name, project.id)));
  form.elements.runtimeId.replaceChildren(...runtimeOptions()
    .filter((runtime) => runtime.available).map((runtime) => new Option(runtime.label, runtime.id)));
  if (session) form.elements.projectId.value = session.project_id;
  else if (idea?.projectId && projects.some((project) => project.id === idea.projectId)) {
    form.elements.projectId.value = idea.projectId;
  }
  if (idea) {
    form.elements.title.value = idea.body.trim().split(/\r?\n/)[0].slice(0, 120);
    form.elements.description.value = idea.body;
  }
  if (!session && !state.overview.tasks.length) form.elements.requireApproval.checked = true;
  renderTaskChoices();
  if (session) form.elements.sessionId.value = session.id;
  renderTaskPolicy();
  state.submission = null;
  byId('task-error').textContent = '';
  byId('task-dialog').showModal();
  form.elements.title.focus();
}
byId('new-task').addEventListener('click', () => openTaskForm());
byId('first-run-action').addEventListener('click', () => {
  const step = onboardingStep()?.key;
  if (step === 'task') openTaskForm();
  else if (step === 'runtime') {
    show('settings');
    byId('main').focus();
  } else if (step === 'accept') {
    const pending = workFocusGroups().review[0];
    if (pending) void selectTask(pending.id);
    else {
      show('outcomes');
      byId('main').focus();
    }
  } else {
    show('projects');
    (step === 'project' ? byId('project-form').elements.path : byId('main')).focus();
  }
});
byId('first-run-dismiss').addEventListener('click', () => {
  try { localStorage.setItem(onboardingDismissKey, '1'); } catch { /* Storage may be unavailable. */ }
  renderFirstRun();
  byId('main').focus();
});
byId('guide-open').addEventListener('click', () => byId('guide-dialog').showModal());
byId('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void login(event.currentTarget.elements.token.value.trim());
});
byId('task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const { agentChoice, ...data } = Object.fromEntries(formData);
  const dependsOn = formData.getAll('dependsOn').map(String).filter(Boolean);
  delete data.dependsOn;
  const input = { ...data, paths: parseTaskPaths(data.paths),
    ...(dependsOn.length ? { dependsOn } : {}),
    agent: selectedAgentRef(agentChoice),
    sessionId: data.sessionId || undefined, requirePlan: data.requirePlan ? true : undefined,
    requireApproval: data.requireApproval ? true : undefined };
  const serialized = JSON.stringify(input);
  if (state.submission?.serialized !== serialized) state.submission = { serialized, key: crypto.randomUUID() };
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const converting = state.ideaConvertId;
    const { id } = await api(converting ? '/ideas/' + converting + '/convert' : '/tasks', input, state.submission.key);
    state.ideaConvertId = null;
    byId('compose-title').textContent = '新建任务';
    notice(converting ? '创意已转为任务。' : '');
    byId('task-dialog').close();
    await refresh(true);
    await selectTask(id);
  } catch (error) { byId('task-error').textContent = error.message; }
  finally { submit.disabled = false; }
});
byId('project-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type=submit]');
  const firstProject = !taskProjects().length && !state.overview.tasks.length;
  const errorNode = byId('project-error');
  errorNode.textContent = '';
  submit.disabled = true;
  try {
    await api('/projects', Object.fromEntries(new FormData(form)));
    form.reset();
    await refresh(true);
    if (firstProject && state.view === 'projects' && state.connected) {
      show('work');
      byId('first-run-action').focus();
    }
    notice('项目已注册。');
  } catch (error) {
    errorNode.textContent = error.message;
    form.elements.path.focus();
  } finally { submit.disabled = !state.overview.roots.length; }
});
byId('project-edit-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const { id, version } = state.projectEdit;
  if (await mutate('/projects/' + id, { name: form.elements.name.value, version },
    form.querySelector('[type=submit]'), byId('project-edit-error'))) {
    byId('project-dialog').close();
    byId('project-list').querySelector('[data-project-id="' + CSS.escape(id) + '"]')?.focus();
    notice('项目已重命名。');
  }
});
byId('rework-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const ok = await runAction('rework', { feedback: form.elements.feedback.value, fresh: form.elements.fresh.checked },
    form.querySelector('[type=submit]'), byId('rework-error'));
  if (ok) byId('rework-dialog').close();
});
byId('plan-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const { id, version } = state.planDraft;
  if (await mutate('/tasks/' + id + '/plan', { command: 'save', version, ...Object.fromEntries(new FormData(form)) },
    form.querySelector('[type=submit]'), byId('plan-error'))) byId('plan-dialog').close();
});
byId('schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const error = byId('schedule-error');
  error.textContent = '';
  const values = Object.fromEntries(new FormData(form));
  let rule;
  if (values.kind === 'once') {
    const time = new Date(values.runAt);
    if (!Number.isFinite(time.getTime())) { error.textContent = '请选择有效的执行时间'; return; }
    rule = { kind: 'once', runAt: time.toISOString() };
  } else if (values.kind === 'interval') rule = { kind: 'interval', everyMs: Number(values.minutes) * 60_000 };
  else rule = { kind: 'cron', expression: values.expression, timezone: values.timezone };
  const input = { rule, task: { projectId: values.projectId, title: values.title, description: values.description, runtimeId: values.runtimeId || undefined,
    agent: selectedAgentRef(values.agentChoice),
    paths: values.paths.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), requireApproval: Boolean(values.requireApproval) } };
  const fingerprint = JSON.stringify(input);
  if (state.scheduleSubmission?.fingerprint !== fingerprint) state.scheduleSubmission = { fingerprint, key: crypto.randomUUID() };
  if (await mutate('/schedules', input, form.querySelector('[type=submit]'), error, state.scheduleSubmission.key)) {
    form.reset();
    state.scheduleSubmission = null;
    updateScheduleAgentOptions(false);
    scheduleFields();
  }
});
for (const close of document.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => byId(close.dataset.close).close());
}
let pwaInstallPrompt = null;
function renderPwaPanel() {
  const button = byId('pwa-install');
  const status = byId('pwa-status');
  if (!button || !status) return;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  button.hidden = !pwaInstallPrompt || standalone;
  if (standalone) status.textContent = '当前已在独立应用窗口中运行。';
  else if (pwaInstallPrompt) status.textContent = '浏览器支持直接安装。';
  else if (!window.isSecureContext) status.textContent = '安装与离线缓存需要安全上下文：请使用 127.0.0.1 / localhost 的本机地址，或 HTTPS 远程入口。';
  else if (/iphone|ipad|ipod/i.test(navigator.userAgent)) status.textContent = '在 Safari 的「分享」菜单中选择「添加到主屏幕」。';
  else if (/firefox/i.test(navigator.userAgent)) status.textContent = 'Firefox 桌面版暂不支持安装提示；可在 Chrome / Edge 打开此本机地址后安装。';
  else status.textContent = '如果浏览器没有显示安装提示，请使用地址栏或浏览器菜单中的「安装应用」/「添加到主屏幕」。';
}
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  pwaInstallPrompt = event;
  renderPwaPanel();
});
window.addEventListener('appinstalled', () => {
  pwaInstallPrompt = null;
  renderPwaPanel();
});
byId('pwa-install').addEventListener('click', async () => {
  if (!pwaInstallPrompt) return;
  const prompt = pwaInstallPrompt;
  pwaInstallPrompt = null;
  prompt.prompt();
  try { await prompt.userChoice; } catch { /* The browser may cancel the prompt. */ }
  renderPwaPanel();
});
renderPwaPanel();
try { state.officeStatic = localStorage.getItem('agentos.office.static') === '1'; } catch { /* Default to animated. */ }
byId('office-static').checked = state.officeStatic;
updateOfficeMotion();
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
window.addEventListener('online', () => { void refresh(true); });
decorateNav();
renderDetail();
const access = new URLSearchParams(location.hash.slice(1)).get('access');
if (access) history.replaceState(null, '', location.pathname);
void (access ? login(access) : refresh());
// Events drive live updates; polling reconciles changes without business events.
// Keep reconnect attempts frequent, but avoid full snapshots on every idle tick.
let lastReconcile = Date.now();
setInterval(() => {
  const interval = document.hidden ? 60_000
    : stream?.readyState === WebSocket.OPEN && state.connected ? 30_000 : 3_200;
  if (Date.now() - lastReconcile < interval) return;
  lastReconcile = Date.now();
  void refresh();
}, 1600);
document.addEventListener('visibilitychange', () => {
  if (typeof updateOfficeMotion === 'function') updateOfficeMotion();
  if (!document.hidden) {
    lastReconcile = Date.now();
    void refresh(true);
  }
});
