# Agent OS 2.0 · 数字办公室（Agent Office 第一版）

状态：2027-01-01 实现；SQLite schema 仍为 18（无迁移）；自动测试与无头 Chrome 冒烟通过。

数字办公室把真实的项目 Agent、Run、待验收交付和待处理决策放进一个团队空间。第一版使用 DOM/CSS 的二维工作室视图，不依赖 Three.js；所有成员、状态、计数和事件都来自 Core，缺少数据时显示空态而不是生成假员工或假进度。

## 页面结构

侧栏新增「办公室」页：

- **工位区**：每个项目 Agent 只有一个固定工位，显示头像首字、名称、角色、项目、Runtime 和真实状态；同一 Agent 的多个活跃任务显示数量，而不是复制出多个假员工。
- **交付台**：显示 `review_required` 的任务；点击进入真实任务详情并验收。
- **决策区**：显示现有决策中心第一页的方案确认、写入审批、成果验收项；点击进入决策详情。
- **最近交付**：显示最近已验收且未归档的任务。
- **最近事件**：显示最近 8 条运行、任务、审批、团队或工作流事件（`run.*`、`task.*`、`approval.*`、`team.*`、`workflow.*`），点击带任务的事件进入任务。
- 顶部显示「最后同步」时间；右上角「静态模式」开关是可访问的复选框。

工位状态来自真实数据：

| 条件 | 状态 | 视觉 |
|---|---|---|
| Agent 已停用 | 已停用 | 降透明度，`is-off` |
| 有 `waiting_approval` 任务 | 等待审批 | `is-waiting` |
| 有 `running` 或 `starting` 任务 | 工作中 | `is-working`，头像柔和的真实状态脉冲 |
| 只有 `queued` 任务 | 排队中 | `is-queued` |
| 没有活跃任务 | 待命 | `is-idle` |
| 活跃任务不属于任何项目 Agent | 公共调度台 | 仅当确有这类任务时出现，标记为「未绑定 Agent 的任务」 |

## 数据接口

`GET /api/v1/office`（需要本机访问码或登录 Cookie；恢复检查模式可读取）返回：

```json
{
  "generatedAt": 0,
  "agents": [{ "id": "…", "projectId": "…", "projectName": "…", "name": "…", "role": "developer",
    "runtimeId": "claude", "version": 2, "enabled": true }],
  "tasks": [{ "id": "…", "projectId": "…", "projectName": "…", "title": "…", "state": "running",
    "version": 3, "createdAt": 0, "runId": "…", "runState": "running", "attemptNo": 1,
    "error": null, "stopRequested": false, "agentId": "…", "agentName": "…", "agentRole": "developer",
    "agentVersion": 2, "archived": false }],
  "decisions": [{ "kind": "review", "task_id": "…", "project_id": "…", "title": "…", "requested_at": 0 }],
  "recentEvents": [{ "seq": 1, "type": "run.started", "taskId": "…", "taskTitle": "…", "occurredAt": 0 }]
}
```

- `tasks` 最多返回最近 300 个非只读子任务（排除方案和审查子任务），字段与工作台视图一致，不改变任务本身的数据模型。
- `decisions` 复用现有决策查询的第一页结果；任务数据和 Agent 数据直接读取 SQLite，不查询 CLI 进程或仓库脚本。
- `recentEvents` 是最近 8 条与执行和协作相关的事件，按 `seq` 倒序返回；页面按时间顺序展示。
- 无新增数据表、迁移或写接口。归档的已完成任务不会出现在「最近交付」。

## 事件驱动与动效

- 工作台已订阅的 WebSocket 事件会触发统一刷新；当当前页是办公室时，`fetchOverview()` 随后调用 `refreshOffice()`，重新读取 `/api/v1/office` 并更新工位、交付台、决策区和最近事件。Office 不直接查询 CLI，也不从浏览器推测未上报的工具活动。
- 页面只对真实状态变化做 CSS 过渡；`run.started` 等事件经统一刷新后表现为工作中状态和最近事件更新，不播放虚假工作动画。
- 静态模式：勾选后给办公室移除过渡和头像脉冲，偏好写入本机 `localStorage` 键 `agentos.office.static`。
- 页面隐藏时添加 `office-paused`，暂停头像动画；`prefers-reduced-motion: reduce` 时 CSS 同时关闭过渡和脉冲。
- 设备离线时既有离线横幅和只读快照仍然生效；办公室数据不会在离线时伪造进度。

## 验证

- `test/office.test.ts`：创建一个开发 Agent 并提交真实任务，验证 `/api/v1/office` 返回 Agent 的名称、角色、项目和 Runtime，任务含 Agent 绑定、`running` 与 `runState`，最近事件包含 `run.started`；任务到待验收后决策包含 `review`，验收后状态为 `completed` 且事件包含 `task.completed`；无 Agent 的任务返回 `agentId: null`。
- 全量测试 106 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build`、`node --check app.js` 通过。
- 隔离无头 Chrome 冒烟通过：办公室页显示「开发甲 · 工作中」和「审查乙 · 待命」两个真实工位，交付台与决策区包含待验收任务，最近事件显示真实队列/开始/完成/验收事件；从工位任务进入真实任务详情后返回；静态模式开关生效并写入 localStorage；未捕获脚本异常。
- 未验证真实手机/桌面安装后的办公室，也未做完整键盘、屏幕阅读器、多浏览器和性能矩阵。

## 当前限制

- 第一版是二维 DOM/CSS 工作室（工位区、交付台、决策区、最近交付、最近事件），不是 Three.js 等距 3D 场景；没有角色皮肤、移动路径、会议室或环境音效。
- 每个 Agent 的稳定身份来自项目 Agent；同一会话多个 Run 或没有 Agent 的任务由公共调度台承载，不会伪造人员。Agent 头像仅为名称首字，不展示外部头像图片。
- 最近事件只保留最近 8 条，页面仅在既有的连接刷新机制下更新；没有独立的 Office 事件订阅或音响/设备播报。
- 无低画质档位、3D 帧率控制或动态壁纸；已有静态模式、页面隐藏暂停和 reduced-motion 支持。
- 没有点击工位后的独立角色面板；活跃任务和状态直接显示在工位卡片中。
