# Agent OS 2.0 总体技术架构

状态：待评审 | 目标架构；不代表当前实现

## 1. 架构原则

Local First、Agent/Channel Agnostic、Event Driven、Human in the Loop。采用模块化单体 + 进程隔离的 CLI 执行 + 可插拔适配器。核心领域代码不导入飞书 SDK、设备驱动、Web 框架或具体 ORM。每个模块有明确输入端口、输出端口；应用服务编排领域对象，适配器处理外部 I/O，Repository 负责数据访问。

```mermaid
flowchart TB
  subgraph Clients[交互终端]
    Web[Web / macOS / PWA]
    CLI[Agent OS CLI]
    IM[飞书 / 其他 IM]
    HW[StackChan / Remote]
    Office[3D Office]
  end
  Web --> API[认证 REST / WS]
  CLI --> API
  Office --> API
  IM --> CH[Channel Adapter]
  HW --> DV[Device Gateway]
  API --> APP[Application Services]
  CH --> APP
  DV --> APP
  APP --> POLICY[Identity / Policy / Approval]
  APP --> DOM[Projects / Agents / Sessions / Tasks]
  APP --> SCH[Scheduler / Dispatch / Workflow]
  SCH --> RUN[Runtime Manager]
  RUN --> CA[Codex Adapter]
  RUN --> CC[Claude Code Adapter]
  DOM --> DB[(SQLite WAL)]
  SCH --> DB
  RUN --> APP
  APP --> DB
  DB --> BUS[Outbox / Event Hub]
  BUS --> API
  BUS --> NOTIF[Notification Router]
  NOTIF --> CH
  NOTIF --> DV
  NOTIF --> OTHER[Webhook / Local notification]
```

数据的权威来源是 Core 数据库；外部终端和 UI 订阅状态而不直接访问数据库。事件与状态变化同事务提交。所有任务发起路径（IM、API、MCP、定时、硬件）进入相同 Command Handler，不允许渠道绕过授权和调度。

## 2. 现有基线和演进策略

README 显示 Node.js 22+、pnpm 11.25.0，`src/app` 承载流程/审批/协作/调度，`src/cli` 负责执行器，`src/core` 负责领域和本地存储，`src/im` 负责飞书，`src/mcp` 提供工具。2.0 初期保留原目录，先抽象接口和基线测试；成熟后按需拆包。

| 当前职责 | 目标职责 | 重构策略 |
|---|---|---|
| src/index.ts 主编排 | bootstrap / composition root | DB 初始化 → policy → services → runtime → API → 可选插件 |
| src/im | 飞书 Channel/Notification/文档交付适配器 | 保留卡片渲染与事件入口，移除业务决策 |
| src/cli | Runtime adapters + process supervisor | 保留现有命令兼容；扩展能力声明、标准事件、执行隔离 |
| src/core | domain + ports + repositories | 用 SQLite Repository 逐步替代 JSON |
| src/app | application services | 抽象 Session、Task、Approval、Dispatch、Schedule |
| src/mcp | 认证的工具适配器 | 保留现有工具名，改为调用 Core；作用域和权限服务端校验 |

目录目标（非首阶段强制迁移）：

```
apps/{server,cli,web,desktop}/
packages/{domain,application,storage,runtime,protocol,plugin-sdk,ui}/
plugins/{runtimes,channels,notifications,devices}/
firmware/{stackchan,remote}/
docs/v2/   test/   config/
```

依赖方向：domain 无外部基础设施依赖；application → domain/ports；storage/runtime/plugins 实现 ports；server 组装；web/desktop 依赖协议及 UI，不依赖后端 DB。`office` 先作为 Web 页面，避免重复应用维护。

## 3. 领域服务与职责

| 服务 | 职责 | 关键不变量 |
|---|---|---|
| Identity & Policy | 身份映射、授权、权限快照、审计 | 不信任外部传入 userId；拒绝默认越权 |
| Project Service | 工作区授权、项目归档、团队关联 | 真实路径校验，项目删除不删除文件 |
| Agent Registry | 配置、能力、角色、Skills | 配置版本固定于 Run；禁用不再领任务 |
| Session Service | 上下文、原生 ID、渠道绑定 | 原生 ID 按 runtime+环境+workspace 隔离；单会话串行 |
| Task Service | 工作目标、依赖、验收、状态机 | 仅允许合法转换，版本乐观锁 |
| Dispatch Service | 子任务、回传、协作轮次 | 一次性派发键、预算、发起人继承不可伪造 |
| Runtime Supervisor | CLI 生命周期、输出解析、取消、恢复 | 只由 Core 分配 Run；禁止裸 shell 拼接 |
| Approval Service | 审批对象、状态、过期、授权令牌 | 单次授权原子消费、操作摘要匹配 |
| Schedule Service | 时区、触发、重叠策略 | 同计划同触发时刻唯一；停机不盲目补跑 |
| Workflow Engine | 版本化 DAG、节点推进 | P1；执行固定版本，节点重试不重复副作用 |
| Event Hub | 事件存储、发布、重放、订阅 | 至少一次，消费幂等，敏感载荷最小化 |
| Notification Router | 策略、通知队列、失败重试 | 投递失败不回滚任务；离线按 TTL 处理 |
| Artifact Service | 文件引用、测试、diff、Spec、验收证据 | 产物归属 Run，可追溯，不自动发布/合并 |

## 4. 运行时与调度

保留现有 CLI 原生认证和上下文能力，不自行训练模型，不代理模型 Key。优先使用现有 CLI adapter；Codex App Server 可作为增强实现，不能假定与桌面应用的在途会话可无冲突接管。Claude Code、Codex 分别通过版本探测决定 resume、compact、stream、native approvals 等能力；若不支持某操作，应返回明确错误。

执行请求包括 task/run/session/agent/project IDs、标准化 prompt、固定配置版本、授权工作区、环境引用、超时和权限。以 spawn + 参数数组启动子进程，限定环境变量；标准输出与错误输出分开处理，解析结构化事件，未知事件保存经过脱敏的摘要。日志设置大小和保留期限。停止使用默认绕过 approvals/sandbox 的参数；没有可靠沙箱能力的适配器不得接受不受信任任务。

调度器：从 queued Run 中按优先级、创建时间、依赖就绪状态领取；事务内 CAS 更新状态并写入 lease/fencing token；先提交领用后启动进程。限制全局/Agent/Runtime 并发及 workspace 写互斥；同 Session 串行。建议初始全局并发 3，可配置。Git 仓库默认可选择独立 worktree，读任务不自动获得写权限；非 Git 工作区默认写串行。不同仓库同一路径经 realpath 后仍需冲突检测。

```mermaid
sequenceDiagram
  participant U as 用户/渠道
  participant C as Core
  participant D as SQLite
  participant R as Runtime
  participant E as Event Hub
  U->>C: 创建任务 (idempotency key)
  C->>C: 身份/项目授权/配置校验
  C->>D: Task + Run + Event 同事务
  C-->>U: 202 + task/run ID
  C->>D: 领取 Run / lease
  C->>R: spawn / resume
  R-->>C: 结构化执行事件
  C->>D: 状态 + Event
  D-->>E: outbox
  E-->>U: 实时状态
  R-->>C: 终态 + 成果/证据
  C->>D: Run 终态 / Task 待验收
  U->>C: 验收
  C->>D: Task completed + Event
```

进程停止先 cooperative interrupt，超时再终止进程组；记录实际退出，不将发出信号等同取消成功。Core 崩溃后，先核对 lease、进程身份（防 PID 重用）、日志/原生会话；不能确认终态时标记 interrupted/unknown，禁止自动重跑具有副作用的任务。对明确无副作用的阶段可由策略允许重试。Mac 睡眠后恢复需重新对账。

## 5. 工作流、定时和审批

P0 将现有派发改为持久化内部命令，队列消费不依赖 IM；子任务记录 parentTaskId、dispatchKey、返回目标及原始授权主体。保留现有 leader 和协作轮次的默认限制，并增加全局子任务数/深度上限。P1 DAG 节点类型：agent、condition、approval、parallel/join、notify；表达式使用白名单解释器，不 eval 任意脚本。默认依赖全部成功后推进，异常停在可检查状态。循环不纳入第一版 DAG。

Scheduler 保留现有 once/interval/cron、时区及原有跳过重叠语义；以 `(schedule_id, scheduled_at)` 唯一键避免重复触发，记录 skipped/failed。立即运行使用独立触发键；修改计划影响未来运行，不改变历史快照。过期一次性任务默认不补跑，用户可手动触发。

审批：现有 `request_approval` 作为兼容输入，不能代替 Runtime/OS 强制约束。对支持原生阻塞审批的 Runtime 采用真实请求；否则在受控边界中中断后恢复或重新尝试，明确显示语义，不承诺透明续跑。审批绑定主体、任务、Run、操作规范化摘要、资源和过期时间，原子消费。拒绝、过期默认安全停止。授权不能通过简单自然语言文本注入。

## 6. 事件可靠性和一致性

业务状态 + event + outbox 写入同一 SQLite 事务。Dispatcher 轮询未发布 outbox，发布后标记；崩溃可能重发，消费者使用 event_id 去重。WebSocket 按项目授权过滤，重连用游标补发；历史已清理则请求快照。外部通知使用独立投递队列，指数退避和 jitter，投递终态不影响任务。禁止持有 DB 事务等待网络、CLI 或 TTS。

## 7. 安全模型

- 默认监听 127.0.0.1；局域网设备使用独立认证入口、设备配对和作用域 token；远程通过受控 VPN/TLS，不直接开放管理端口。
- 初次启动创建本机 owner；外部 IM 身份须显式绑定；拒绝未知群、用户、Bot、重复 webhook。API 登录会话/Token 分域，CSRF、Origin 检查、速率限制、附件配额。
- 项目路径做 canonical realpath 检查；拒绝路径穿越、未授权符号链接、未经授权的工作目录切换。防 TOCTOU 依赖运行环境隔离与文件系统权限，不能只靠字符串校验。
- CLI 使用最小权限专用用户/容器或 Runtime 沙箱，禁止默认 bypass；限制网络、敏感目录和凭证。审批授权特定操作而非给任意终端管理员权限。无法施加强制边界的功能需降级或拒绝。
- 系统凭证存 Keychain 或受限的本地 secret provider；DB 仅引用。日志、事件、附件、语音默认脱敏并限制保存；不要将项目源码直接发送通知。
- 内部 MCP 使用绑定 Run 的短期凭证，不能伪造 Team Leader/审批人身份。插件进程可访问宿主资源时属可信代码，接口能力声明不是安全沙箱。

## 8. 部署与运维

P0 Node.js 22+、pnpm、TypeScript、Fastify（拟）、SQLite WAL + Drizzle（拟，驱动选择需在目标 OS 验证）。本地单 Core 进程，进程锁防双实例打开同一工作数据目录；多个客户端通过 API 使用。macOS LaunchAgent 管理后台进程，Web 静态资源可由 Core 提供；Linux systemd 用户服务可后续支持。Tauri/Swift 为 P1 桌面壳候选，不要求一开始打包。

健康检查分 liveness/readiness 与各插件状态；记录结构化日志、队列积压、Run 时长、失败率、事件延迟、磁盘占用。备份用 SQLite online backup 或服务停止后安全复制；恢复需校验 schema 和凭证引用，重连原生 CLI 时可能需重新登录。默认备份不包含模型凭证、原始音频、源码；提示单独备份项目与原生会话。

## 9. 技术验证项

1. 当前 adapter 的实际输出事件、取消行为、原生恢复能力及 CLI 版本矩阵。
2. Node 22+ 在 macOS/Linux/Windows 的 SQLite 驱动打包可行性；Windows 作为兼容目标而非 P0 阻塞项，若现有用户需要须回归（2026-12-30 已在 Windows 11 + Node 24.22.3 回归，见 [Windows 运行说明](18-Windows-Support.md)）。
3. 飞书兼容 API、卡片交互、文档评论及原会话恢复行为。
4. StackChan 音频双向传输、原厂与社区固件兼容、遥控器麦克风、功耗和主动播报（见 07）。
