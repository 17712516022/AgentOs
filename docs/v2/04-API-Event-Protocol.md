# Agent OS 2.0 API、事件与通知协议

状态：拟定契约 | API v1；JSON UTF-8；HTTP REST + WebSocket

## 1. 公共约定

所有写操作经过 Command Service。默认 `http://127.0.0.1:8765/api/v1`；局域网/远程入口另行认证和 TLS。使用短期用户会话或有 scope 的 Bearer token，服务端从凭证取得 actor，不采信请求自带 owner/userId。浏览器采用安全会话和 CSRF 防护；设备使用配对凭证换短期 token。写操作支持 `Idempotency-Key`，按 actor+route+key 去重；同 key 不同请求体返回 409。更新采用 `If-Match` 或请求 version；缺失时返回 428（要求版本的接口）。

返回 `{"data": ...,"requestId":"..."}`，列表 `{"data":[],"nextCursor":null,"requestId":"..."}`。错误结构 `{"error":{"code":"WORKSPACE_DENIED","message":"...","retryable":false},"requestId":"..."}`。HTTP：400 非法格式，401 未认证，403 未授权，404 不存在/不可见，409 状态冲突，422 业务校验，429 限流，503 依赖不可用。敏感错误不返回原始环境或文件内容。

## 2. REST 接口清单

| 方法 | 路径（/api/v1 下） | 说明 |
|---|---|---|
| GET | /health | 本机健康、版本；未认证仅最小状态 |
| GET | /overview | 各项目状态、活跃 Run、待审批、事件游标 |
| GET/POST | /projects | 列表/注册授权工作区 |
| GET/PATCH | /projects/:id | 详情/修改 |
| POST | /projects/:id/archive | 归档，不删除源码 |
| GET/PUT | /projects/:id/agents | 项目团队配置 |
| GET/POST | /agents | 角色列表/创建 |
| GET/PATCH | /agents/:id | 详情/配置修改 |
| POST | /agents/:id/disable | 禁用未来调度 |
| GET/POST | /runtimes | 已注册执行器/配置 |
| POST | /runtimes/:id/probe | 版本、健康和能力探测 |
| GET/POST | /sessions | 列表/创建 |
| GET | /sessions/:id/messages | 会话时间线 |
| POST | /sessions/:id/resume | 恢复原生会话，能力检查 |
| POST | /sessions/:id/compact | 原生上下文压缩，若支持 |
| POST | /sessions/:id/close | 关闭会话，不删原生历史 |
| GET/POST | /sessions/:id/bindings | 查询/新增已认证渠道绑定 |
| DELETE | /sessions/:id/bindings/:bindingId | 解除绑定 |
| GET/POST | /tasks | 筛选/创建任务（可 draft 或 enqueue） |
| GET/PATCH | /tasks/:id | 状态/草稿修改，运行配置不原地修改 |
| POST | /tasks/:id/enqueue | 草稿或阻塞任务入队（满足依赖） |
| POST | /tasks/:id/cancel | 请求取消，返回 202 |
| POST | /tasks/:id/retry | 新 Run，保留历史 |
| POST | /tasks/:id/accept | 验收并标记 completed |
| POST | /tasks/:id/reject | 验收拒绝，反馈并阻塞/返工 |
| GET | /tasks/:id/runs | 尝试历史 |
| GET | /runs/:id/logs | 分块/游标日志（脱敏） |
| GET | /runs/:id/artifacts | 成果引用 |
| GET | /artifacts/:id/content | 授权下载/预览，限制大小 |
| GET | /approvals | 待审批与历史 |
| POST | /approvals/:id/resolve | 通过/拒绝，绑定 version+operationHash |
| GET/POST | /tasks/:id/specs | 澄清、方案版本与回复 |
| POST | /tasks/:id/specs/:version/confirm | 确认指定版本 |
| GET/POST | /schedules | 计划列表/创建 |
| PATCH/DELETE | /schedules/:id | 更新/归档 |
| POST | /schedules/:id/run | 立即运行 |
| GET | /schedules/:id/runs | 历史 |
| GET/POST/PATCH | /channels[/ :id] | 渠道配置（实现为标准列表/详情路径） |
| GET/POST/PATCH | /notification-rules[/ :id] | 通知策略 |
| GET | /notifications | 投递状态 |
| POST | /notifications/:id/retry | 人工重新投递，遵守 TTL |
| GET | /events?after=... | 按序补取已授权事件 |
| GET | /plugins | 扩展、健康和能力 |
| POST | /plugins/:id/enable | 启用/校验配置 |
| POST | /plugins/:id/disable | 停止接收新请求；核心任务不受影响 |
| GET/POST | /devices | P1 设备列表/配对 |
| POST | /devices/:id/revoke | P1 撤销设备凭证 |
| GET/POST | /workflows | P1 工作流定义 |
| POST | /workflows/:id/publish | P1 发布不可变版本 |
| POST | /workflows/:id/run | P1 触发工作流 |

其中 `[/ :id]` 是表格简写，不是实际 URL；GET/POST 集合，GET/PATCH 单条。详细 OpenAPI 由实现阶段生成并做契约测试。

### 创建任务示例

```http
POST /api/v1/tasks
Authorization: Bearer <token>
Idempotency-Key: remote-001:cmd-123
Content-Type: application/json

{"projectId":"p_wondera","agentId":"a_forge","sessionId":"s_home","title":"优化首页","description":"优化探索模块的首页和移动端适配","acceptance":["构建通过","提交 diff 与测试结果"],"priority":50,"start":true}
```

`202 {"data":{"id":"t_123","state":"queued","runId":"r_123","version":1},"requestId":"req_123"}`。ID 均为示例。无 sessionId 时按规则新建，不能从项目中猜测正在编辑的会话。运行中补充需求仅在 Runtime 声明 steer 支持时通过专用 command（P1 `POST /runs/:id/steer`）；否则排队下一条任务。取消返回 accepted 而非已取消。

### 审批示例

`POST /approvals/ap_1/resolve`，body `{"decision":"approve","operationHash":"sha256:...","version":3}`。服务端校验发起人/被授权人、期限、Run 状态、操作摘要与凭证 scope；CAS 原子写入，重复操作返回既有结果或冲突；审批成功不等于命令执行成功。

## 3. 事件信封

```json
{
  "eventId": "evt_123",
  "seq": 1821,
  "schemaVersion": 1,
  "type": "run.succeeded",
  "occurredAt": "2026-12-01T01:30:00Z",
  "aggregate": {"type":"run","id":"r_123"},
  "projectId": "p_wondera",
  "taskId": "t_123",
  "runId": "r_123",
  "correlationId": "t_123",
  "causationId": "evt_122",
  "payload": {"summary":"已修改首页","exitCode":0,"verification":"pending"}
}
```

| 事件 | 最小业务载荷 | 典型消费者 |
|---|---|---|
| project.created/updated/archived | id/version | 工作台 |
| agent.updated | id/configVersion | 工作台、调度器 |
| session.created/bound/closed | sessionId | 各渠道 |
| task.created/queued/blocked | state/priority/reason? | 看板、调度 |
| run.started | agentId/runtimeId | 工作台、Office |
| run.tool.started/completed | toolCategory, safeSummary | 执行详情、Office |
| run.waiting_approval | approvalId | 决策中心 |
| run.succeeded/failed/cancelled/interrupted | summary, exitCode?, errorCode?, verification | 任务服务、通知 |
| task.review_required | artifactIds, verification | 验收中心、机器人 |
| task.completed/failed/cancelled | summary, outcome | 通知、成果、Office |
| approval.requested/resolved/expired | id, scope, expiresAt, state | 决策中心、通知 |
| dispatch.created/returned | parentTaskId, childTaskId, dispatchKey | 团队协作 |
| schedule.triggered/skipped | scheduleId, scheduledAt, reason? | 历史、调度 |
| artifact.created | artifactId, kind | 成果中心 |
| notification.sent/failed | deliveryId, channelId, code? | 设置、审计 |
| device.online/offline | deviceId, lastSeen | 设备页 |

不要在事件中包含完整提示词、凭证、未脱敏工具参数或任意文件内容。新字段保持向后兼容；破坏性变更递增 schemaVersion。未知事件客户端忽略并继续推进游标。`run.succeeded` 和 `task.completed` 明确分离。

## 4. WebSocket 同步

`/api/v1/ws` 握手认证；客户端 `{"op":"subscribe","after":1820,"projects":["p_wondera"]}`。服务端先提供一致快照/水位，再补发其后授权事件；客户端按 eventId 去重、按 seq 更新，发现连接断开重连并传最后已应用游标。由于权限过滤，seq 跳号不代表丢包。游标超过保留范围发 `resync_required`，重新 GET /overview 和任务详情。心跳与背压：慢客户端断开并重放，不无限缓存。日志高频流可走独立订阅，节流，不影响关键事件。所有订阅按项目权限实时校验；权限撤销立即停止推送。

## 5. 通知路由

先根据事件、项目、用户、优先级、时间、设备在线状态匹配规则；按 recipient+channel+event 去重，生成独立 delivery。默认：审批/严重异常立即发本地工作台，用户启用后发机器人/IM；待验收和完成可聚合；普通工具事件只在 UI。静音不改变审批过期时间。主动播报区分执行结束待验收与已验收，避免误报“全部完成”。重试建议 5s/30s/2min/10min 加 jitter，最大次数/TTL 可配置；已过期审批不再播报。通知失败事件不得再触发无限通知循环。

## 6. CLI 与兼容

目标命令（尚未实现）：`agentos start`、`agentos status`、`agentos project list/add`、`agentos agent list`、`agentos run --project <id> --agent <id> <prompt>`、`agentos task list/show/retry/cancel`、`agentos approval list/resolve`、`agentos events --follow`、`agentos migrate --dry-run`、`agentos backup`。CLI 调 API 而非直写 SQLite；迁移/备份离线命令除外。

保留现有 `/api/schedules` 路径和 `x-api-token` 兼容认证（限原有权限，明确弃用计划），请求转换为 v1 服务；不继续监听外部 JSON 修改。保留飞书 `/status`、`/team`、`/codex`、`/claude`、`/new`、`/resume`、`/compact`、`/cd`、`/close`、定时命令，均通过同一授权逻辑；`/cd` 限注册项目。对接 05 的适配器而不是在 API 中编码飞书卡片。
