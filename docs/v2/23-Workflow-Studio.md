# Agent OS 2.0 · 工作流（Workflow Studio 第一版）

状态：2026-12-31 实现；SQLite schema 18；自动测试通过；工作流页通过无头 Chrome 冒烟。

工作流把多个 Agent 任务和人工审批组织成可复用、带版本的 DAG。每次运行固定到发布时的版本，节点任务仍是普通任务，因此在「我的工作」或「成果」页接受成果、写入审批和归档流程全部沿用现有语义。

## 第一版范围

| 节点类型 | 行为 | 主要字段 |
|---|---|---|
| `agent` | 前置节点成功后创建一项普通任务；任务被验收后节点完成 | `key`、`title`、`description`、`paths`、`acceptance`、`agent`（可选的项目开发 Agent 版本）、`runtimeId`（可选）、`requireApproval`、`dependsOn`、`onError` |
| `approval` | 前置节点成功后进入等待人工审批；通过则成功，拒绝按失败策略处理 | `key`、`title`、`description`、`dependsOn`、`onError` |

- 节点通过 `dependsOn` 指定前置节点；允许 1–20 个节点，每个节点最多 12 个前置。
- 同一层的多个独立节点会并行创建任务；一个节点可以依赖多个前置，形成自动汇合。汇合只在前置全部 `succeeded` 或 `skipped` 后才推进。
- 节点 `onError` 默认 `fail`：任何节点失败会令工作流进入 `failed`，尚未开始的节点标记 `cancelled`，已启动的任务继续运行但不能推进下游。设置为 `skip` 时该节点记为 `skipped`，下游可继续。
- 不包含条件表达式、循环、通知节点、子工作流、定时触发、显式取消工作流或自动重试。

## 版本

- 工作流归属于一个项目，拥有名称、`active_version_no` 和只增不减的版本号。
- 新建工作流创建 **草稿 v1**；`POST /api/v1/workflows` 后需要发布才能运行。
- 「编辑为新版本」会基于最新图谱创建下一版草稿；已保存的版本不会被修改。每次保存最多 20 个节点，超出、重复 key、依赖不存在或形成环都会被拒绝（422）。
- 发布指定版本后它成为当前活动版本；历史版本仍可查看和重新发布。运行创建时绑定活动版本，之后发布新版本不影响已开始的运行。
- Agent 节点若绑定 Agent，会固定 `{ id, version }`；任务启动时使用该版本。Agent 必须属于同一项目、角色为开发且当前启用；被停用或缺少版本时节点启动失败并按 `onError` 处理。
- 工作流目前不支持改名、删除或强制取消某次运行。

## API

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/workflows?project=<UUID>` | 工作流列表；可按项目过滤 |
| `POST /api/v1/workflows` | 创建草稿：`{ projectId, name, graph }` |
| `GET /api/v1/workflows/<UUID>` | 工作流、全部版本及其图谱 |
| `POST /api/v1/workflows/<UUID>/versions` | 基于 `{ graph }` 创建下一版草稿 |
| `POST /api/v1/workflows/<UUID>/publish` | `{ versionNo }` 发布并设为活动版本 |
| `POST /api/v1/workflows/<UUID>/run` | 从当前活动版本创建运行；可选 `Idempotency-Key`，重复键返回同一运行 |
| `GET /api/v1/workflow-runs?workflow=<UUID>&project=<UUID>` | 最近 40 次运行（含节点状态） |
| `GET /api/v1/workflow-runs/<UUID>` | 单次运行详情 |
| `POST /api/v1/workflow-runs/<UUID>` | 人工审批：`{ command: "approve" \| "reject", nodeKey }` |

所有接口都需要本机访问码或登录 Cookie；恢复检查模式允许读取，但不允许创建、发布、运行或审批。

### 图谱格式

```json
{
  "nodes": [
    { "key": "draft", "type": "approval", "title": "开始前确认", "description": "确认开始实现", "dependsOn": [], "onError": "fail" },
    { "key": "build", "type": "agent", "title": "实现功能", "description": "按需求修改 README。", "paths": ["README.md"], "acceptance": "说明已更新", "dependsOn": ["draft"], "onError": "fail" },
    { "key": "final", "type": "approval", "title": "交付确认", "dependsOn": ["build"], "onError": "skip" }
  ]
}
```

服务端会用 Zod 规范化默认值，再去重并排序 `dependsOn`，最后验证依赖存在与无环。`paths` 必须通过既有文本路径校验；文件内容仍会在执行时只从选定的已提交文本中读取。

## 运行与状态

`m9_workflow_runs` 状态：

| 状态 | 含义 |
|---|---|
| `running` | 还有可推进的节点、运行中任务或等待审批节点 |
| `completed` | 所有节点均为 `succeeded` 或 `skipped` |
| `failed` | 某个节点按 `fail` 策略失败；未开始节点被取消 |

`m9_workflow_node_runs` 状态：

| 状态 | 含义 |
|---|---|
| `pending` | 等待前置节点 |
| `running` | 已创建任务，等待任务验收或失败 |
| `waiting_approval` | 人工审批节点等待操作 |
| `succeeded` | 任务已验收或人工审批通过 |
| `skipped` | 节点失败但策略为跳过 |
| `failed` / `cancelled` | 失败或工作流失败时取消 |

推进方式：

- Workbench 每秒的维护 tick 会对 `running` 的工作流运行做对账；任务验收、停止、归档等任务动作及人工审批结束后也会立即对账。
- 节点任务状态变化：`completed` → 节点成功；`failed`、`cancelled`、`blocked`、`interrupted` → 触发失败策略；`review_required`、`waiting_approval`、`running`、`queued`、`draft` 等仍视为运行中。因此人工验收是工作流继续的必要条件。
- 创建节点任务使用幂等键 `workflow:<runId>:<nodeKey>`；任务写入和节点状态更新在同一事务内，使用 SAVEPOINT 保证节点启动失败时不会留下半写任务。
- 节点开始失败（例如 Runtime 不可用、Agent 被停用或路径校验失败）会记录错误并应用相同失败策略。
- Core 重启后，原有中断任务由既有对账标记为 `interrupted`；下一次 Workbench tick 会按失败策略推进对应节点。

事件流（`events` 表）：`workflow.created`、`workflow.version_created`、`workflow.published`、`workflow.started`、`workflow.node_started`、`workflow.approval_requested`、`workflow.node_rejected`、`workflow.node_completed`、`workflow.node_failed`、`workflow.node_skipped`、`workflow.completed`、`workflow.failed`。这些事件通过既有 WebSocket 刷新工作台，不会自动发送飞书通知。

## 工作台页面

- 侧栏新增「工作流」页，包含工作流列表、选中工作流的版本、分层流程图和最近运行记录。
- 流程图按依赖深度从左到右排列节点，箭头表示推进方向，节点卡片列出前置节点、文件范围或审批说明；这是只读的分层展示，不是拖拽画布。
- 新版本编辑器以结构化表单编辑节点：Key、类型、标题、前置节点、说明、失败策略；Agent 节点还可选择文件、验收标准和项目开发 Agent，并设置写入前需要审批。所有节点在一次提交中作为图谱校验。
- 版本列表显示当前发布版本、历史版本和草稿；可发布任意非活动版本；发布后「运行当前版本」才会启用。
- 运行记录展示节点状态与错误；等待人工审批的节点直接提供「批准」和「拒绝」，已创建任务的节点提供「查看任务」入口。

## 验证

- `test/workflows.test.ts`：3 项测试，覆盖草稿版本与环/未知依赖校验、发布活动版本、未发布不能运行、并行 DAG 的分支与汇合、人工审批通过/拒绝、触发幂等、任务验收驱动推进、`skip` 与 `fail` 策略、Agent 任务停止后工作流失败和下游取消。
- 全量测试 100 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build` 通过。
- 使用隔离无头 Chrome 对工作流页做冒烟：渲染 2 节点流程图与运行记录，点击「批准」后创建并启动下游任务，打开已有工作流的版本编辑器和新建工作流编辑器，未捕获脚本异常。未做完整键盘、窄屏和多浏览器端到端矩阵。

## 当前限制

- 首版只有 `agent` 和 `approval` 两种节点；没有条件分支、通知节点、循环、子工作流和参数输入。
- 不支持条件表达式或基于任务输出内容的自动路由；分支是 DAG 中预先定义的并行与汇合。
- 不自动重试失败节点；失败后只能重新触发一次运行（或新建版本调整策略），断点续跑和运行取消尚未实现。
- 工作流事件不映射到飞书通知；定时任务也不能直接触发工作流。
- 工作流调用要求项目仍有可用的 Runtime；节点任务和团队流程分别推进，不会把团队运行当作节点。
- 工作流页的图形是分层只读展示，不是自由拖拽/连线画布。
