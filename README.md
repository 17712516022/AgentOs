<div align="center">

# Agent OS

### 把飞书变成 Claude Code / Codex 的远程 Agent 工作台

[![MVP](https://img.shields.io/badge/status-MVP-16a34a)](#mvp-能力)
[![Node.js](https://img.shields.io/badge/Node.js-22.16%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![pnpm](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![License](https://img.shields.io/badge/License-ISC-4B5563)](#license)

**飞书话题即任务 · 原生 CLI 会话 · 多 Bot 协作 · 人工审批 · 定时执行**

[能力](#mvp-能力) · [工作流](#工作流) · [快速开始](#快速开始) · [命令](#飞书命令) · [配置](#bot-配置) · [安全](#安全边界)

</div>

---

Agent OS 通过飞书长连接接收消息，把一个飞书话题映射为一个可持续的 Agent 会话，并在指定工作目录中调用 Claude Code 或 Codex。执行过程会持续更新飞书卡片，展示当前动作、工具轨迹、耗时、上下文与最终结果。

MVP 已经覆盖从需求澄清、产品方案确认、团队派发、开发执行、风险审批到定时任务的完整闭环。它适合个人或小团队在可信环境中远程驱动本地 Agent，不是面向公网的多租户平台。

> [!WARNING]
> 当前版本会让 CLI 直接访问本机工作目录，Codex 默认使用 `--yolo`。请只在可信群聊和隔离良好的开发机上运行。

## Agent OS 2.0 本机工作台

可通过 `pnpm start:v2 --allow /path/to/repos` 启动 2.0 本机试用工作台。它使用本机执行器与独立数据目录。参见 [启动说明](docs/v2/13-M2-Workbench.md)、[M3 本机协作](docs/v2/14-M3-Collaboration.md) 和 [M4 渠道、接口与验收状态](docs/v2/15-M4-Channels-and-API.md)。

Windows 10/11 同样支持：`pnpm start:v2 --allow D:\repos`。需要 Node.js 22.16+、Git for Windows，以及已安装并登录的 Claude Code 或 Codex CLI（原生 `.exe` 或 npm 生成的 `.cmd` 均可），也可以只用 `DEEPSEEK_API_KEY` 驱动 DeepSeek 执行器。数据目录默认为 `%LOCALAPPDATA%\agentos-v2`。详见 [Windows 运行说明](docs/v2/18-Windows-Support.md)。

不想开终端时，双击仓库根目录的 `启动工作台.cmd`，或用 `scripts\install-workbench-shortcuts.ps1` 在桌面生成「AgentOS 工作台」「停止 AgentOS 工作台」快捷方式。首次启动会弹出目录选择框，授权目录、端口和数据目录保存在 `config/workbench.json`；服务运行期间会把本机访问链接写入数据目录的 `access-url.txt`，再次双击直接打开浏览器。

飞书私聊中发送 `/bind <任务ID>` 可把该私聊绑定到任务；绑定后写入审批和待验收通知会回到同一个私聊。

### 项目团队（多 Agent 协作）

在「团队」页为项目创建团队，绑定产品、开发和审查 Agent。每个角色可以配置多个 Agent，提交团队任务时按执行器可用性和当前负载选择；可指定 Team Leader，其指引会随任务传给各角色；可配置审查轮次上限、是否自动返工、方案是否必须人工确认。

提交团队任务后，Core 自动推进：

```text
产品 Agent 拟方案 →（可选人工确认）→ 开发 Agent 实现 → 审查 Agent 审查
        ↑                                      ↓ 需要修改且在轮次上限内
        └────────────── 自动返工 ←────────────┘
审查通过 → 用户验收 → 团队任务完成
```

团队页直接提供待确认方案摘要、待审批写入文件列表、审查结论和验收/返工操作，也支持暂停、继续、停止团队运行；阻塞时记录原因，并可「继续返工并重置轮次」。团队阶段会发出 `team.plan_ready`、`team.review_passed`、`team.rework_requested`、`team.blocked`、`team.completed` 事件，绑定飞书话题后可收到通知。团队页还展示运行时间线、各 Agent 任务与耗时以及产物摘要。

相关 API：`GET/POST /api/v1/teams`、`POST /api/v1/teams/<团队ID>`、`POST /api/v1/teams/<团队ID>/runs`、`GET /api/v1/team-runs`、`POST /api/v1/team-runs/<运行ID>`（`pause/resume/stop/retry`）。


v2 飞书入口还支持 `/status` 查看当前阶段、`/accept` 验收成果、`/rework <意见>` 返工；都只在已绑定话题内、且只对绑定该话题的所有者生效。

新建任务没有显式指定执行器时，core 会按 `AGENTOS_RUNTIME_ROUTING` 选择：默认 `priority`，固定用 `AGENTOS_RUNTIME_PRIORITY` 里排在最前的可用执行器；设为 `load` 则在可用执行器里挑排队/运行任务最少的一个，负载相同再按优先级。显式选择、绑定 Agent 或继续已有会话时不受影响，也不会中途切换执行器。

新建任务时可以用 `dependsOn` 指定前置任务。前置任务全部验收完成后，等待中的任务才会自动入队；等待中的任务可以在工作台取消。Web 表单支持多选前置任务，CLI 使用 `--depends-on`。详见 [任务依赖](docs/v2/19-Task-Dependencies.md)。

任务验收后会自动把成果摘要写入项目长期记忆；后续任务、方案和审查会带入最近 8 条记忆。侧栏「记忆」页可以查看、手动添加和删除项目记忆。详见 [长期记忆](docs/v2/20-Long-Term-Memory.md)。

Claude Code 与 Codex 运行时还会接入按 Run 授权的只读 MCP 工具桥，可用 `search_memories` 和 `list_project_tasks` 读取当前项目的记忆与任务列表；凭证随 Run 结束失效，不开放写操作或外部 MCP 服务器。详见 [MCP 工具](docs/v2/21-MCP-Tools.md)。

## MVP 能力

- 使用飞书 WebSocket 长连接接收消息，无需部署公网事件回调地址
- 同时运行多个飞书 Bot，并为每个 Bot 配置角色、Skill、默认 CLI 和工作目录
- 支持 Claude Code 与 Codex；同一话题持续复用对应的原生 CLI 会话
- 通过卡片实时展示工具调用、耗时、token/上下文用量和长结果
- 支持结构化需求澄清，用户可在卡片中逐项回答或采用推荐项
- 支持本地 Spec/Tickets 或飞书云文档两种产品方案交付方式，并由发起人确认
- Team Leader 可使用 `dispatch_task` 把任务真正派发给团队成员，结果自动回传
- 高危操作可通过 `request_approval` 暂停，等待发起人批准、拒绝或超时自动拒绝
- 支持一次性、固定间隔和 Cron 定时任务，并保存执行记录
- 支持从飞书命令、Agent 工具、本地 JSON 文件和 HTTP API 管理定时任务
- 支持停止任务、切换工作目录、新建/恢复原生会话和原生上下文压缩
- 会话、产品确认、审批、定时计划与运行记录保存在本地 JSON 文件中

## 工作流

### 单 Bot 任务

```text
用户在飞书 @Bot
        ↓
Agent OS 解析消息与附件，恢复话题对应会话
        ↓
Claude Code / Codex 在 Bot 的工作目录执行
        ↓
实时进度卡片 + 最终结果
```

同一话题会沿用首次选定的 CLI、工作目录和原生会话。需要更换 CLI 时请新开话题；需要换一条原生历史会话时使用 `/resume`。

### 产品到开发

```text
用户 → CEO 助理
          ↓ dispatch_task
       产品经理
          ↓ 澄清卡片
       用户回答
          ↓ 产品方案确认卡
       用户确认
          ↓ 回到 CEO 助理 → dispatch_task
       开发工程师
          ↓
       实现、验证并回传结果
```

团队派发不是靠 Bot 自由拼接消息完成的。Team Leader 调用结构化 `dispatch_task` 后，Agent OS 创建带一次性派发编号的协作消息、真实 `@` 目标 Bot，并保留原始任务发起人、工作目录和回传目标。

### 高危操作审批

```text
Agent 准备执行高危操作
        ↓ request_approval
Agent OS 停止当前 CLI 进程并展示审批卡
        ↓
发起人批准 / 拒绝 / 超时自动拒绝
        ↓
恢复同一原生 CLI 会话继续或安全收束
```

默认审批等待时间为 5 分钟，Agent 可在 60–3600 秒范围内指定等待时间。只有原任务发起人可以操作审批卡。

### 定时任务

定时任务可以交给团队中的任意已启用 Bot 执行，支持：

- `once`：指定 ISO 时间执行一次
- `interval`：按固定毫秒间隔执行，最短 1 分钟、最长 24 小时
- `cron`：Cron 表达式，可指定时区，默认 `Asia/Shanghai`

相同计划时间不会重复创建运行记录；上一轮仍在执行时，下一轮会标记为跳过。进程重启后，未结束的运行会标记为失败，已错过的一次性任务不会补跑。

## 环境要求

- Node.js 22.16+
- pnpm 11.25.0
- Claude Code 和/或 Codex CLI，已安装、完成登录并可从 `PATH` 调用
- 至少一个已启用机器人能力的飞书自建应用

```bash
node --version
pnpm --version
claude --version
codex --version
```

只使用一种 CLI 时，另一种可以不安装，但不要把 Bot 的 `defaultCli` 配置为不可用的 CLI。

## 快速开始

### 1. 安装依赖

```bash
pnpm install
```

### 2. 配置飞书应用

建议为每个长期团队角色创建一个独立的飞书自建应用，然后：

1. 启用机器人能力。
2. 开通接收和回复消息、读取消息资源、发送卡片及处理卡片交互所需权限。
3. 在事件订阅中选择长连接。
4. 订阅 `im.message.receive_v1`；需要处理飞书文档评论时，同时配置对应云文档事件。
5. 发布应用版本，并把所有需要协作的 Bot 加入同一个可信群聊。

权限名称可能随飞书开放平台变化，请以开放平台控制台对具体 API 显示的要求为准。

<a id="bot-配置"></a>

### 3. 配置 Bot

```bash
cp config/bots.example.json config/bots.json
```

一个最小团队配置如下：

```json
{
  "teamLeader": "ceo-assistant",
  "defaultProductDeliveryMode": "lark-doc",
  "bots": [
    {
      "id": "ceo-assistant",
      "appIdEnv": "FEISHU_CEO_ASSISTANT_APP_ID",
      "appSecretEnv": "FEISHU_CEO_ASSISTANT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": ".",
      "role": "CEO 助理，负责理解目标、组织成员并汇总结论",
      "skills": [],
      "systemPrompt": "先明确目标和分工，再把任务交给合适的团队成员。"
    },
    {
      "id": "developer",
      "appIdEnv": "FEISHU_DEVELOPER_APP_ID",
      "appSecretEnv": "FEISHU_DEVELOPER_APP_SECRET",
      "defaultCli": "codex",
      "workspace": "./example-project",
      "role": "开发工程师，负责完成实现、验证和审查",
      "skills": ["implement-ticket"],
      "systemPrompt": "完成实现和验证后再返回最终结果。",
      "collaborationMaxRounds": 16
    }
  ]
}
```

| 字段 | 是否必填 | 说明 |
| --- | --- | --- |
| `teamLeader` | 是 | 唯一允许在运行时调用 `dispatch_task` 的 Bot ID |
| `defaultProductDeliveryMode` | 否 | `local` 或 `lark-doc`，默认 `lark-doc` |
| `id` | 是 | Bot 唯一 ID，只能包含小写字母、数字、`-` 和 `_` |
| `appIdEnv` / `appSecretEnv` | 是 | 保存该飞书应用凭据的环境变量名 |
| `defaultCli` | 是 | `claude` 或 `codex` |
| `workspace` | 否 | 默认工作目录；相对路径基于 Agent OS 启动目录 |
| `role` | 是 | 注入每次任务的角色描述 |
| `skills` | 否 | 本次任务必须加载的项目 Skill 名称 |
| `systemPrompt` | 否 | 追加到角色之后的行为约束 |
| `collaborationMaxRounds` | 否 | 团队协作最大轮数，默认 16，允许 1–32 |
| `enabled` | 否 | 是否启用，默认 `true` |

项目 Skill 按以下顺序查找：

1. `<workspace>/.agents/skills/<skill>/SKILL.md`
2. `<workspace>/.claude/skills/<skill>/SKILL.md`
3. 用户级 `.agents`、`.claude` 或 `.codex` Skills 目录

### 4. 配置环境变量

在项目根目录创建 `.env`：

```dotenv
FEISHU_CEO_ASSISTANT_APP_ID=cli_xxx
FEISHU_CEO_ASSISTANT_APP_SECRET=xxx
FEISHU_DEVELOPER_APP_ID=cli_xxx
FEISHU_DEVELOPER_APP_SECRET=xxx

# 可选：Bot 配置文件，默认 config/bots.json
BOTS_CONFIG=config/bots.json

# 可选：Bot 未配置 workspace 时使用
CLI_WORKDIR=/absolute/path/to/workspace

# 可选：Bot 消息无法继承真实发起人时使用的兜底用户 open_id
OWNER_OPEN_ID=ou_xxx

# 可选：普通 CLI 任务超时，单位毫秒；按 CLI 的配置优先
CLI_TIMEOUT_MS=7200000
CLAUDE_TIMEOUT_MS=7200000
CODEX_TIMEOUT_MS=7200000

# 可选：Claude Code 自定义配置目录
CLAUDE_CONFIG_DIR=/absolute/path/to/.claude

# 定时任务本地管理 API
SCHEDULE_API_PORT=3101
SCHEDULE_API_TOKEN=replace-with-a-long-random-token
```

Claude Code 与 Codex 的模型、服务商和认证继续使用各自的用户级配置；Agent OS 不保存模型 API Key。

### 5. 启动

```bash
# 开发模式：监听源码、.env 和 config/*.json
pnpm dev

# 单次启动：适合进程管理器
pnpm start:once
```

启动日志会显示已注册 Bot、Team Leader、CLI、工作目录和恢复的会话数量。

### 6. 验证

```bash
pnpm test
pnpm build
```

然后在飞书群中 `@` 任一 Bot，或发送 `/team` 检查团队是否全部就绪。

## 飞书命令

命令可以直接发送给 Bot，也可以放在群聊 `@Bot` 后面。

| 命令 | 作用 |
| --- | --- |
| `/help` | 查看命令帮助 |
| `/status` | 查看当前 Agent OS 会话、CLI、原生会话和工作目录 |
| `/team` | 查看团队成员、角色、CLI、Skills 和就绪状态 |
| `/claude <任务>` | 在新话题中指定使用 Claude Code |
| `/codex <任务>` | 在新话题中指定使用 Codex |
| `/new` | 解除当前原生会话，下一条任务创建新会话 |
| `/resume` | 从当前工作目录选择并恢复原生历史会话 |
| `/compact [要求]` | 调用当前 CLI 的原生上下文整理能力 |
| `/cd` | 查看当前工作目录 |
| `/cd <目录>` | 切换工作目录并解除当前原生会话 |
| `/close` | 停止当前任务并永久关闭当前话题会话 |
| `/schedule <自然语言需求>` | 让 Agent 创建定时任务 |
| `/schedules` | 用卡片查看全部定时任务 |
| `/schedule pause <id>` | 暂停定时任务 |
| `/schedule resume <id>` | 恢复定时任务 |
| `/schedule delete <id>` | 删除定时任务 |
| `/schedule run <id>` | 立即执行一次定时任务 |

## 定时任务管理 API

Agent OS 启动时同时启动本地 HTTP API，默认端口为 `3101`。如果设置了 `SCHEDULE_API_TOKEN`，请求需要携带 `x-api-token`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/schedules` | 列出计划 |
| `POST` | `/api/schedules` | 创建计划 |
| `POST` | `/api/schedules/manage` | 执行结构化批量管理动作 |
| `PATCH` | `/api/schedules/:id` | 暂停或恢复 |
| `DELETE` | `/api/schedules/:id` | 删除计划 |
| `POST` | `/api/schedules/:id/run` | 立即执行 |
| `GET` | `/api/schedules/:id/runs` | 查看运行记录 |

`data/schedules.json` 也会被监听；外部工具修改该文件后，运行中的 Scheduler 会自动对新增、更新和删除做热同步。

## 数据与目录

```text
agent-os/
├── config/
│   ├── bots.example.json       # 可提交的 Bot 配置模板
│   └── bots.json               # 本地配置，已忽略
├── data/                       # 本地运行状态，已忽略
│   ├── sessions.json           # Agent OS 与原生 CLI 会话映射
│   ├── product-spec-flows.json # 产品方案确认状态
│   ├── approval-flows.json     # 高危操作审批状态
│   ├── schedules.json          # 定时计划
│   ├── schedule-runs.json      # 定时任务运行记录
│   ├── bot-identities.json     # 已启动 Bot 的身份缓存
│   └── downloads/              # 飞书消息附件
├── src/
│   ├── app/                    # 工作流、审批、协作与调度服务
│   ├── cli/                    # Claude Code / Codex 适配器与进程管理
│   ├── core/                   # 领域模型和本地状态存储
│   ├── im/                     # 飞书消息与卡片
│   ├── mcp/                    # 暴露给 CLI 的 Agent OS 工具
│   └── index.ts                # 应用入口与主编排
└── test/
```

`/resume` 会读取当前工作目录对应的原生 CLI 历史：Claude Code 从用户配置目录读取会话文件，Codex 通过 `app-server` 查询。

## 开发命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | watch 模式启动 Agent OS |
| `pnpm start` | 与 `pnpm dev` 相同 |
| `pnpm start:once` | 启动一次，不监听源码变化 |
| `pnpm test` | 运行 Node.js 测试 |
| `pnpm build` | 使用 TypeScript 编译到 `dist/` |
| `pnpm probe:cli` | 格式化标准输入中的 CLI JSONL 事件 |
| `pnpm probe:tool` | 验证 Agent OS MCP 工具调用解析 |

### 存储占用与清理

```bash
pnpm storage:v2 usage --source ~/.local/share/agentos-v2
pnpm storage:v2 prune --source ~/.local/share/agentos-v2 \
  --older-than-days 30 --worktrees --history
```

`prune` 默认只预览，确认后加 `--apply`。它只清理超过指定天数、没有排队/运行/待审批/待验收任务的会话副本和旧记忆文件，不会删除数据库或备份。被清理的旧会话下次续接时会从源仓库重新创建副本，之前的副本改动不会保留。

启动 v2 工作台后会自动维护一次，并每 24 小时重复：

- 清理超过 `AGENTOS_PRUNE_DAYS`（默认 30）天的会话副本与 DeepSeek 历史，跳过仍有在途任务的会话；
- 数据库备份只保留最近 `AGENTOS_BACKUP_KEEP`（默认 10）份；
- 数据目录占用超过 `AGENTOS_STORAGE_WARN_GB`（默认 5 GB）时在终端提示。

三个变量都支持设为 0 关闭对应行为。自动清理只在后台进行，失败不会影响工作台启动。

## 安全边界

- `.env`、`config/bots.json`、`data/`、`example-project/` 和日志文件默认不会提交到 Git。
- 当前没有完整的用户或群聊白名单。`OWNER_OPEN_ID` 是协作消息的发起人兜底值，不是全局访问控制。
- `/cd` 可以切换到 Agent OS 系统用户能够访问的目录。
- Codex 在 macOS/Linux 使用 `--yolo`，Windows 使用 `--dangerously-bypass-approvals-and-sandbox`，可以直接修改文件和执行命令。
- `request_approval` 依赖 Agent 主动识别高危操作并调用工具，不等价于操作系统沙箱，也不能覆盖绕过该工具的命令。
- 定时任务会在无人值守时执行 CLI。请限制目标工作目录、Bot 权限和任务内容。
- 务必设置 `SCHEDULE_API_TOKEN`，并通过防火墙或反向代理限制定时任务 API；不要直接暴露到公网。
- 飞书附件会写入本机，目前没有文件大小、数量、磁盘配额或自动清理限制。
- 2.0 在 Windows 上不检查 POSIX 权限位（Windows 不维护这些权限位），数据目录保护依赖其继承的 NTFS ACL；请把 `--data-dir` 放在当前用户私有位置，不要使用共享或所有人可写的目录。
- 建议使用低权限专用系统用户，并通过容器、虚拟机或独立开发机隔离可信边界。

## 当前限制

- 没有完整的用户/群聊白名单、请求限流和生产级审计
- 本地 JSON 存储不支持多进程、多实例并发写入
- 协作 Inbox 和协作回合去重状态主要保存在内存中，进程重启可能中断未消费的派发
- 审批状态会持久化，但审批倒计时不会在进程重启后自动重建
- 定时任务使用单进程内存定时器，不提供分布式锁或高可用调度
- “CLI 成功退出”仍是普通任务完成态的重要依据，尚未对所有角色建立统一的结构化交付验证
- 自动化测试目前只覆盖部分基础逻辑，尚未形成完整端到端测试矩阵
- 尚无生产级指标、告警、附件配额和数据自动清理

## License

ISC
