<div align="center">

# Agent OS

### 本地优先的 Agent 工作台 · 也可用飞书远程指挥

[![Agent OS 2.0](https://img.shields.io/badge/Agent%20OS-2.0%20Core-16a34a)](#agent-os-20)
[![Node.js](https://img.shields.io/badge/Node.js-22.16%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![pnpm](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Windows](https://img.shields.io/badge/Windows-supported-0078D4?logo=windows&logoColor=white)](#windows-run)
[![License](https://img.shields.io/badge/License-ISC-4B5563)](#license)

**项目与任务 · 多 Agent 团队 · 审批与证据 · 长期记忆 · 只读 MCP 工具 · 定时执行**

[2.0 工作台](#agent-os-20) · [快速开始](#quick-start) · [飞书 1.x](#feishu-mode) · [文档](#docs) · [开发命令](#development) · [安全](#安全边界)

</div>

---

Agent OS 把 Claude Code、Codex、DeepSeek 组织成一个可审计的 Agent 工作台：项目、会话、任务和 Run 有持久状态，团队协作、审批、执行证据、长期记忆和定时任务在同一套 Core 中管理。也可以通过飞书远程驱动本地 Agent。

仓库有两种入口：

- **Agent OS 2.0 本机工作台（主要开发线，发布准备中）**：浏览器工作台 + SQLite + 本机执行器，围绕项目、会话、任务和 Run 组织工作。见 [2.0 工作台](#agent-os-20) 和 [2.0 设计文档](docs/v2/README.md)。
- **1.x 飞书远程模式（兼容保留）**：一个飞书话题映射为一个 Agent 会话，多个 Bot 可通过话题协作。见 [飞书入口](#feishu-mode)。

> [!WARNING]
> 1.x 飞书模式会让 CLI 直接访问本机工作目录；Codex 在 macOS/Linux 使用 `--yolo`，Windows 使用 `--dangerously-bypass-approvals-and-sandbox`，只应在可信群聊和隔离开发机中使用。2.0 默认让执行器只读选定文件并返回结构化编辑提案，但本机访问码、MCP 工具凭证和数据目录仍需按[安全边界](#安全边界)保护。

<a id="agent-os-20"></a>

## Agent OS 2.0 本机工作台

2.0 的 Core 只监听本机回环地址，提供 Web 工作台、REST/WebSocket API 和 CLI；数据保存在 SQLite。它不要求飞书凭证，适合在本机管理多个仓库和多个 Agent。

```bash
pnpm start:v2 --allow /path/to/repos
```

Windows 使用 `pnpm start:v2 --allow D:\repos`，或使用[免终端启动](#windows-run)。需要 Node.js 22.16+、Git，以及至少一个可用执行器：已安装并登录的 Claude Code 或 Codex CLI，或设置 `DEEPSEEK_API_KEY` 使用 DeepSeek 执行器。默认地址为 `127.0.0.1:8765`。

| 能力 | 说明 |
|---|---|
| 项目、会话、任务和 Run | 在 `--allow` 目录内注册 Git 仓库；每个会话从已提交的 HEAD 创建隔离副本；任务由 Run 执行，保存差异、SHA-256、Git 格式检查和证据，支持验收、返工、停止和补丁下载 |
| 本机执行器 | Claude Code、Codex、DeepSeek；可用 `AGENTOS_RUNTIME_ROUTING=priority|load` 和 `AGENTOS_RUNTIME_PRIORITY` 选择执行器；显式指定或绑定 Agent、继续已有会话时不切换执行器 |
| 项目 Agent 与 Skills | 开发、产品、审查三种角色；配置版本随会话和 Run 固定；Skill 正文从项目 Git 提交中的 `.agents/skills/` 或 `.claude/skills/` 读取，每个 Agent 最多绑定 6 个 |
| 项目团队 | 产品拟方案 → 可选人工确认 → 开发实现 → 审查 → 自动返工；支持 Team Leader、多成员、审查轮次上限、暂停、继续、停止、阻塞原因和团队事件通知 |
| 任务依赖 | 新建任务可用 `dependsOn` 指定前置任务；前置任务全部验收前任务处于 `blocked` 且不创建 Run；等待中的任务可取消。Web、HTTP API 和 CLI 均支持。见 [任务依赖](docs/v2/19-Task-Dependencies.md) |
| 长期记忆 | 任务验收时自动记录成果摘要；可手动添加和删除；后续开发任务、方案和审查会带入最近 8 条项目记忆，按项目隔离。见 [长期记忆](docs/v2/20-Long-Term-Memory.md) |
| MCP 工具 | Claude Code 与 Codex 可通过按 Run 授权的只读 MCP 服务使用 `search_memories` 和 `list_project_tasks`；凭证随 Run 结束失效。见 [MCP 工具](docs/v2/21-MCP-Tools.md) |
| 成果中心 | 集中查看待验收和已验收成果：项目、执行器、摘要、改动文件、检查证据；打开详情查看差异和补丁并验收，已验收成果可归档或取消归档；归档后从「我的工作」历史隐藏。见 [成果中心](docs/v2/22-Outcome-Center.md) |
| 工作流 | 版本化 DAG 编排 Agent 任务与人工审批节点：并行分支、依赖汇合、失败或跳过策略、触发幂等和运行记录；工作流页提供分层流程图和节点表单编辑器。见 [工作流](docs/v2/23-Workflow-Studio.md) |
| 桌面与移动端（PWA） | 可安装为独立窗口应用；设置页安装入口；Service Worker 外壳缓存和离线页；离线只读概览快照与自动重连。见 [PWA](docs/v2/24-PWA-Desktop-Mobile.md) |
| 数字办公室 | 真实 Agent 固定工位、当前任务计数、交付台、决策区和最近事件；支持静态模式、页面隐藏暂停和 reduced-motion。见 [数字办公室](docs/v2/25-Digital-Office.md) |
| 创意与简报 | 灵感先存为草稿，手动确认后转为普通任务；每日简报按真实任务、验收、失败和待决策记录生成，支持每日定时保存、历史快照、复制/下载 Markdown。见 [创意与简报](docs/v2/26-Creative-Inbox-and-Briefing.md) |
| 设备网关 | 第一版支持配对码、所有者确认、一次性设备凭证和真实状态快照；设备接口仅回环地址，尚无真实硬件固件、语音、动作和局域网接入。见 [设备网关](docs/v2/27-Device-Gateway.md) |
| 决策与审批 | 决策页汇总待确认方案、写入审批和待验收成果；写入前可要求审批，支持摘要校验、过期和权限拒绝审计 |
| 定时任务 | 一次性、固定间隔和 Cron；可绑定项目 Agent 或执行器并固定配置版本；记录跳过原因和执行历史 |
| 数据与恢复 | SQLite WAL、显式迁移、在线备份、独立目录恢复和检查模式；后台清理旧会话副本、历史和旧备份 |
| 飞书入口 | 设置页管理飞书实例和话题绑定；私聊 `/bind <任务ID>`、话题内 `/status`、`/accept`、`/rework`；可发送审批和验收通知 |
| Web 工作台 | 我的工作、团队、决策、项目、会话、定时任务、记忆和设置；本机认证、实时事件、键盘和窄屏布局 |
| 工作台界面 | 「我的工作」顶部展示下一步重点与待验收/待决策/需介入/进行中计数，一键进入对应任务或决策；侧栏按「今天 / 协作 / 资产 / 系统」分组并标出待办数量；五步上手清单与「怎么用」概念指南帮助新人快速上手；任务详情用阶段进度条和「下一步」行动卡突出当前该做什么；深绿图标侧栏、任务卡片、空状态、暗色模式与窄屏横向导航。见 [工作台视觉刷新](docs/v2/28-Command-Center-UI.md) |

2.0 当前处于发布准备阶段，真实飞书测试群验收和真实 Claude Code / Codex CLI 的 MCP 加载仍待实机验证。能力、验收状态和已知限制见 [M5 发布进度](docs/v2/16-M5-Core-Release-Progress.md)。

<a id="windows-run"></a>

### Windows 与免终端启动

Windows 10/11 已适配，要求 Node.js 22.16+、Git for Windows，以及已安装并登录的 Claude Code / Codex CLI（原生 `.exe` 或 npm 生成的 `.cmd`）或 `DEEPSEEK_API_KEY`。

```powershell
pnpm start:v2 --allow D:\repos
```

默认数据目录为 `%LOCALAPPDATA%\agentos-v2`（其他平台为 `~/.local/share/agentos-v2`）。不想开终端时：

- 双击仓库根目录的 `启动工作台.cmd` 启动，`停止工作台.cmd` 停止；启动器会隐藏运行 Core、等待就绪并用默认浏览器打开工作台。
- 或运行一次 `powershell -ExecutionPolicy Bypass -File scripts\install-workbench-shortcuts.ps1` 创建桌面快捷方式；加 `-Startup` 会同时加入启动文件夹。
- 首次启动会弹出目录选择框，选择允许注册仓库的目录；`allow`、`port`、`dataDir`、`node` 保存在 `config/workbench.json`（示例见 `config/workbench.example.json`）。
- 服务运行期间访问链接写入数据目录的 `access-url.txt`，日志写入 `workbench.log` / `workbench.err.log`。停止快捷方式通过已认证的本机接口关闭 Core。

系统权限位、执行器启动、Git 补丁和快捷键实现的说明见 [Windows 运行说明](docs/v2/18-Windows-Support.md)。

<a id="docs"></a>

## 文档

- [2.0 设计文档集](docs/v2/README.md)：PRD、架构、数据设计、API/事件协议、Plugin SDK、UX、硬件、迁移路线和 ADR
- [M2 本机工作台](docs/v2/13-M2-Workbench.md) · [M3 本机协作](docs/v2/14-M3-Collaboration.md) · [M4 渠道与 API 验收](docs/v2/15-M4-Channels-and-API.md)
- [M5 发布准备进度](docs/v2/16-M5-Core-Release-Progress.md)
- [Windows 运行说明](docs/v2/18-Windows-Support.md)
- [任务依赖](docs/v2/19-Task-Dependencies.md) · [长期记忆](docs/v2/20-Long-Term-Memory.md) · [MCP 工具](docs/v2/21-MCP-Tools.md)
- [成果中心](docs/v2/22-Outcome-Center.md)
- [工作流](docs/v2/23-Workflow-Studio.md)
- [桌面与移动端（PWA）](docs/v2/24-PWA-Desktop-Mobile.md)
- [数字办公室](docs/v2/25-Digital-Office.md)
- [创意与简报](docs/v2/26-Creative-Inbox-and-Briefing.md)
- [设备网关](docs/v2/27-Device-Gateway.md)
- [工作台界面：重点与视觉刷新](docs/v2/28-Command-Center-UI.md)

<a id="quick-start"></a>

## 快速开始

### 环境要求

| 运行方式 | 需要 |
|---|---|
| 2.0 本机工作台 | Node.js 22.16+、pnpm 11.25、Git；至少一个可用执行器：Claude Code / Codex CLI（已登录）或 `DEEPSEEK_API_KEY`；飞书可选 |
| 1.x 飞书模式 | Node.js 22.16+、pnpm、至少一个已登录的 Claude Code / Codex CLI、至少一个已启用机器人能力的飞书自建应用 |

```bash
pnpm install
node --version
pnpm --version
```

### 启动 2.0 本机工作台

1. 准备至少一个 Git 仓库，并选中它的上级目录作为 `--allow` 授权目录。
2. 如需使用 DeepSeek，在项目根目录 `.env` 中设置 `DEEPSEEK_API_KEY`（可选 `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`）。
3. 启动并打开终端打印的本机链接：

```bash
pnpm start:v2 --allow /path/to/repos
# 可选：--data-dir /path/to/data --port 8765 --env-file /path/to/.env
```

4. 在工作台注册仓库，选择执行器或项目 Agent，创建任务并指定可读写文件；在「我的工作」或「决策」中审批、查看证据和验收。
5. Windows 可直接使用 `pnpm start:v2 --allow D:\repos`，或按 [免终端启动](#windows-run) 使用快捷方式。

`pnpm start:v2` 默认以源码模式运行；编译后也可用 `node dist/v2/start.js --allow /path/to/repos`。CLI 与 HTTP API 的完整说明见 [M4 渠道与 API](docs/v2/15-M4-Channels-and-API.md) 和 [M2 本机工作台](docs/v2/13-M2-Workbench.md)。

<a id="feishu-mode"></a>

## 飞书入口（1.x 兼容模式）

1.x 通过飞书长连接接收消息，把一个飞书话题映射为一个可持续的 Agent 会话，在指定工作目录中调用 Claude Code 或 Codex，并用飞书卡片展示工具轨迹、耗时、上下文和结果。该模式仍保留在仓库中，数据结构与部分安全边界与 2.0 不同。

### 飞书模式能力

- 使用飞书 WebSocket 长连接接收消息，无需部署公网事件回调地址
- 同时运行多个飞书 Bot，并为每个 Bot 配置角色、Skill、默认 CLI 和工作目录
- 支持 Claude Code 与 Codex；同一话题持续复用对应的原生 CLI 会话
- 通过卡片实时展示工具调用、耗时、token/上下文用量和长结果
- 支持结构化需求澄清，用户可在卡片中逐项回答或采用推荐项
- 支持本地 Spec/Tickets 或飞书云文档两种产品方案交付方式，并由发起人确认
- Team Leader 可使用 `dispatch_task` 把任务派发给团队成员，结果自动回传
- 高危操作可通过 `request_approval` 暂停，等待发起人批准、拒绝或超时自动拒绝
- 支持一次性、固定间隔和 Cron 定时任务，并保存执行记录
- 支持从飞书命令、Agent 工具、本地 JSON 文件和 HTTP API 管理定时任务
- 支持停止任务、切换工作目录、新建/恢复原生会话和原生上下文压缩
- 会话、产品确认、审批、定时计划与运行记录保存在本地 JSON 文件中

### 飞书模式工作流

单 Bot 任务：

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

产品到开发：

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

高危操作审批：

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

定时任务支持：

- `once`：指定 ISO 时间执行一次
- `interval`：按固定毫秒间隔执行，最短 1 分钟、最长 24 小时
- `cron`：Cron 表达式，可指定时区，默认 `Asia/Shanghai`

相同计划时间不会重复创建运行记录；上一轮仍在执行时，下一轮会标记为跳过。进程重启后，未结束的运行会标记为失败，已错过的一次性任务不会补跑。

### 配置飞书应用

建议为每个长期团队角色创建一个独立的飞书自建应用，然后：

1. 启用机器人能力。
2. 开通接收和回复消息、读取消息资源、发送卡片及处理卡片交互所需权限。
3. 在事件订阅中选择长连接。
4. 订阅 `im.message.receive_v1`；需要处理飞书文档评论时，同时配置对应云文档事件。
5. 发布应用版本，并把所有需要协作的 Bot 加入同一个可信群聊。

权限名称可能随飞书开放平台变化，请以开放平台控制台对具体 API 显示的要求为准。

<a id="bot-配置"></a>

### 配置 Bot（1.x）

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

### 配置环境变量（1.x）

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

Claude Code 与 Codex 的模型、服务商和认证继续使用各自的用户级配置；Agent OS 不保存模型 API Key。2.0 工作台另有 `DEEPSEEK_API_KEY` 等变量，见 `.env.example`。

### 启动与验证（1.x）

```bash
# 开发模式：监听源码、.env 和 config/*.json
pnpm dev

# 单次启动：适合进程管理器
pnpm start:once

# 运行自动测试与构建
pnpm test
pnpm build
```

启动日志会显示已注册 Bot、Team Leader、CLI、工作目录和恢复的会话数量。然后在飞书群中 `@` 任一 Bot，或发送 `/team` 检查团队是否全部就绪。

### 飞书命令

下表是 1.x 飞书模式的命令，可以直接发送给 Bot，也可以放在群聊 `@Bot` 后面。2.0 话题入口以本机办理为主，保留 `/bind`、`/status`、`/accept`、`/rework` 等命令。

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

### 1.x 定时任务管理 API

1.x 启动时同时启动本地 HTTP API，默认端口为 `3101`。如果设置了 `SCHEDULE_API_TOKEN`，请求需要携带 `x-api-token`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/schedules` | 列出计划 |
| `POST` | `/api/schedules` | 创建计划 |
| `POST` | `/api/schedules/manage` | 执行结构化批量管理动作 |
| `PATCH` | `/api/schedules/:id` | 暂停或恢复 |
| `DELETE` | `/api/schedules/:id` | 删除计划 |
| `POST` | `/api/schedules/:id/run` | 立即执行 |
| `GET` | `/api/schedules/:id/runs` | 查看运行记录 |

`data/schedules.json` 也会被监听；外部工具修改该文件后，运行中的 Scheduler 会自动对新增、更新和删除做热同步。2.0 的调度和 API 见 [M4 渠道与 API](docs/v2/15-M4-Channels-and-API.md)。

<a id="data"></a>

## 数据与目录

### 2.0 数据目录

默认位于 `~/.local/share/agentos-v2`（Windows 为 `%LOCALAPPDATA%\agentos-v2`），可用 `--data-dir` 修改：

```text
agentos-v2/
├── agentos.sqlite       # SQLite 数据库（WAL）
├── worktrees/           # 每个会话的隔离 Git 副本
├── deepseek-history/    # DeepSeek 对话历史
├── runtime/             # 执行器临时目录
├── backups/             # 数据库快照
├── restores/            # 恢复到独立目录的副本
├── access-url.txt       # 运行期间的本机访问链接，停止时删除
└── workbench*.log       # 隐藏启动器日志
```

`config/workbench.json` 是免终端启动器的本地配置，`config/workbench.example.json` 是模板；两个文件都不在数据库里。2.0 的备份只包含数据库中的任务、配置和证据，项目源码、原生会话和凭证需另行保管。

### 1.x 数据目录

```text
agent-os/
├── config/
│   ├── bots.example.json       # 可提交的 Bot 配置模板
│   └── bots.json               # 本地配置，已忽略
├── data/                       # 1.x 本地运行状态，已忽略
│   ├── sessions.json           # Agent OS 与原生 CLI 会话映射
│   ├── product-spec-flows.json # 产品方案确认状态
│   ├── approval-flows.json     # 高危操作审批状态
│   ├── schedules.json          # 定时计划
│   ├── schedule-runs.json      # 定时任务运行记录
│   ├── bot-identities.json     # 已启动 Bot 的身份缓存
│   └── downloads/              # 飞书消息附件
├── src/
│   ├── app/                    # 1.x 工作流、审批、协作与调度服务
│   ├── cli/                    # Claude Code / Codex 适配器与进程管理
│   ├── core/                   # 1.x 领域模型和本地状态存储
│   ├── im/                     # 飞书消息与卡片
│   ├── mcp/                    # 1.x 暴露给 CLI 的 Agent OS 工具
│   ├── storage/                # 2.0 SQLite 数据库、迁移与备份
│   ├── v2/                     # 2.0 工作台 Core、API 与 Web 资源
│   └── index.ts                # 1.x 应用入口与主编排
└── test/
```

`/resume` 会读取当前工作目录对应的原生 CLI 历史：Claude Code 从用户配置目录读取会话文件，Codex 通过 `app-server` 查询。

<a id="development"></a>

## 开发命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 1.x 飞书模式，watch 启动 |
| `pnpm start` | 与 `pnpm dev` 相同 |
| `pnpm start:once` | 1.x 飞书模式，单次启动 |
| `pnpm start:v2` | 2.0 本机工作台，源码模式启动 |
| `pnpm agentos:v2` | 2.0 本机 CLI（`--help` 查看命令） |
| `pnpm storage:v2` | 2.0 数据迁移、备份、恢复和清理 |
| `pnpm test` | 运行 Node.js 自动测试（当前 106 项） |
| `pnpm build` | 使用 TypeScript 编译到 `dist/` |
| `pnpm probe:cli` | 格式化标准输入中的 CLI JSONL 事件 |
| `pnpm probe:tool` | 验证 1.x Agent OS MCP 工具调用解析 |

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

### 2.0 本机工作台

- Core 只监听 `127.0.0.1`，使用启动时生成的本机访问码；API 和 WebSocket 需要 Bearer、登录 Cookie 或同源校验，状态写入校验请求来源。
- 只有 `--allow` 目录内的 Git 仓库可注册；项目路径做 canonical realpath 校验，路径穿越、符号链接和未选定文件会被拒绝。
- 执行器只接收选定的文本文件，运行在隔离副本；Claude Code 通过 `--tools ""` 禁用内置工具，只放行本次 Run 的 Agent OS 只读 MCP 工具；Codex 使用只读沙箱；Core 校验返回的结构化编辑后才写入隔离副本。
- 写入审批、决策和拒绝审计都有持久记录；MCP 工具使用 Run 级临时凭证，只读且按项目隔离，Run 结束立即撤销。
- 2.0 在 Windows 上不检查 POSIX 权限位（Windows 不维护这些权限位），数据目录保护依赖其继承的 NTFS ACL；请把 `--data-dir` 放在当前用户私有位置，不要使用共享或所有人可写的目录。
- 数据目录中的 `access-url.txt` 在运行期间包含访问链接；不要把它同步到其他机器或公开位置。
- 当前没有多用户权限模型；适合单机、单所有者、可信项目。

### 1.x 飞书远程模式

- `.env`、`config/bots.json`、`config/workbench.json`、`data/`、`example-project/` 和日志文件默认不会提交到 Git；凭证只放 `.env`。
- 当前没有完整的用户或群聊白名单。`OWNER_OPEN_ID` 是协作消息的发起人兜底值，不是全局访问控制。
- `/cd` 可以切换到 Agent OS 系统用户能够访问的目录。
- Codex 在 macOS/Linux 使用 `--yolo`，Windows 使用 `--dangerously-bypass-approvals-and-sandbox`，可以直接修改文件和执行命令。
- `request_approval` 依赖 Agent 主动识别高危操作并调用工具，不等价于操作系统沙箱，也不能覆盖绕过该工具的命令。
- 定时任务会在无人值守时执行 CLI。请限制目标工作目录、Bot 权限和任务内容。
- 务必设置 `SCHEDULE_API_TOKEN`，并通过防火墙或反向代理限制定时任务 API；不要直接暴露到公网。
- 飞书附件会写入本机，目前没有文件大小、数量、磁盘配额或自动清理限制。

建议在两种模式下都使用低权限专用系统用户，并通过容器、虚拟机或独立开发机隔离可信边界。

## 当前限制

### 2.0 本机工作台

- 真实飞书测试群验收仍是 M4 发布门槛的剩余项；已有 2.0 飞书话题测试使用 SDK 事件样本和本地测试连接器。
- 真实 Claude Code / Codex CLI 的 MCP 服务器加载和工具调用尚未实机验证；当前 MCP 只有 `search_memories` 与 `list_project_tasks` 两个只读工具，不开放写工具或外部 MCP 服务器，DeepSeek 不接 MCP。
- 任务依赖只支持“全部前置任务验收后执行”，依赖在创建时固定，不能修改、做条件分支或可视化 DAG；团队任务创建和 Web 定时任务表单暂不暴露依赖字段。
- 长期记忆按最近更新时间读取 8 条，不做向量检索或相关性排序；不支持编辑已有记忆，升级前的历史任务不回填。
- 成果中心聚合每个任务最近一次成功 Run 的差异和检查证据；暂不支持 PR 链接、附件、跨 Run 汇总或硬删除。归档只是软标记，不删除任务、证据或记忆。
- 工作流第一版只支持 Agent 与人工审批节点、并行分支、汇合、版本和失败/跳过策略；没有条件表达式、通知节点、循环、自动重试、运行取消或子工作流。原生桌面/移动封装尚未实现；团队流程是固定的产品→开发→审查流程。
- 桌面与移动端已有可安装 PWA、离线只读概览快照和离线说明页；没有推送通知、后台同步、离线提交或内置 HTTPS 远程接入。
- 数字办公室是二维 DOM/CSS 工作室，不是 3D 场景；没有角色皮肤、移动路径、会议室、低画质档位或独立 Office 事件订阅。
- 创意与简报支持 Web 草稿、手动转任务、每日定时生成和最多 30 条历史快照；仍不支持推送/邮件/飞书发送、已读状态、历史搜索、草稿编辑/删除/附件，日期使用 Core 本机时区。
- 设备网关只有设备配对、一次性设备凭证和状态计数快照；接口只接受本机回环地址，尚无真实 StackChan/遥控器固件、语音、动作、按键输入、WSS/局域网入口或设备命令队列。
- 数据库是单机单进程 SQLite；不提供多实例写入或分布式调度。当前没有生产级指标、告警和多用户权限模型。
- 任务依赖表单、记忆页和成果中心未重新做浏览器端到端复跑，只完成了脚本语法检查；工作流页、PWA 安装/离线/恢复网络、数字办公室、创意简报和设备管理页通过无头 Chrome 冒烟。

### 1.x 飞书模式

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
