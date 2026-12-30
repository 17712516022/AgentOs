# M4 渠道、API 和兼容验收

截至 2026-12-02，本机接口、两种 Runtime 的真实执行、SQLite 升级与回滚已验证。**M4 发布门槛待通过**，剩余项为真实飞书测试群验收。

Windows 10/11 上的本机启动与自动测试见 [18-Windows-Support.md](18-Windows-Support.md)。

## 本机启动

```sh
pnpm start:v2 --allow /path/to/repos --data-dir /path/to/data
pnpm --silent agentos:v2 --help
pnpm --silent agentos:v2 status
```

默认监听 `127.0.0.1:8765`。浏览器使用启动终端给出的访问链接。CLI 可从 `AGENTOS_TOKEN` 或 `--token-file` 读取同一访问码。启动会检查 Claude Code 与 Codex 的本地能力。新任务默认选择首个可用执行器，优先 Claude Code。可在 Web 新任务表单或通过 `--runtime claude|codex` 指定。会话绑定一个 Runtime，切换执行器需要开启新会话。可通过 `--model` 和 `--codex-model` 覆盖各自的模型配置。通过 `--env-file /path/to/.env` 可加载飞书、旧调度接口和运行时所需的环境变量。

本机 Codex 默认模型请求在 WebSocket 连接阶段超时重连。采用 ChatGPT 登录的环境可为本次 Core 启动选择 HTTPS。启动探测会检查 CLI 的登录类型，传给 Codex 的子进程环境会去除 API Key 变量。该模式通过自定义 Provider 配置发往 ChatGPT 的 Codex 端点。[Codex Provider 配置定义](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/lib.rs)

```sh
pnpm start:v2 --allow /path/to/repos --data-dir /path/to/data --codex-transport chatgpt-http
```

```sh
pnpm --silent agentos:v2 project add /path/to/repo
pnpm --silent agentos:v2 run --project PROJECT_ID --runtime claude \
  --title '更新说明' --prompt '在 README.md 描述新的入口' --file README.md
pnpm --silent agentos:v2 task show TASK_ID
pnpm --silent agentos:v2 events --after 0 --project PROJECT_ID --follow
```

Core 给 Runtime 提供指定文本。Runtime 在独立目录以只读模式运行，Core 校验结构化输出后才将变更写入隔离 Git 副本。返回的 `available` 来自本机启动能力探测，模型可用性以真实 Run 的结果为准。

## REST 和 WebSocket

- `GET /api/v1/health` 提供无凭据探活。其余 JSON 接口和 WebSocket 需要本机 Bearer 访问码或登录 Cookie。WebSocket 校验浏览器 Origin。
- `GET /api/v1/overview` 包含当前快照水位 `cursor`。运行时在 `/api/v1/runtimes`，渠道状态在 `/api/v1/channels`。任务、审批、计划沿用 M2–M3 的接口。
- `GET /api/v1/events?after=0&limit=100&project=PROJECT_ID` 读取持久化事件，`project` 可重复。响应包含 `events`、`cursor`、`latest`、`resyncRequired`。事件包含类型、时间和记录 ID。任务内容与交付详情通过对应 REST 查询。
- WebSocket 路径为 `/api/v1/ws`。连接后发送一次 `{"op":"subscribe","after":0,"projects":[]}`。服务端先发 `snapshot` 水位，再发带 `events` 和下一个 `cursor` 的批次。省略 `after` 从订阅时的水位开始。空项目列表订阅全部项目。处理完一批后记录游标，断开后带上该游标续订。收到 `resync_required` 时重取 `/overview`，再使用快照游标订阅。

## 飞书话题

Core 在省略 `--feishu-config` 时独立运行。启用前，从独立测试群使用自建应用配置长连接，订阅消息接收和卡片回调。配置文件只存环境变量名，可配多个实例。例如：

```json
[
  {
    "id": "demo-dev",
    "appIdEnv": "DEMO_APP_ID",
    "appSecretEnv": "DEMO_APP_SECRET",
    "botOpenId": "ou_bot"
  }
]
```

旧文件通过 `--feishu-config /path/to/channels.json` 在启动时导入。实例也可在工作台直接配置，见 [M5 飞书实例](16-M5-Core-Release-Progress.md#飞书实例)。启用通知需要机器人有权限查询绑定消息并回复。群内普通工作要求需明确 @ 对应机器人。绑定以实例、群、话题和操作者为范围。工作台「设置 → 飞书话题绑定」可新建、修改或解除绑定，也可选择已导入的历史话题。

```sh
pnpm --silent agentos:v2 topic candidates
pnpm --silent agentos:v2 topic bind --channel demo-dev --chat CHAT_ID \
  --thread THREAD_ID --actor OPEN_ID --task TASK_ID
pnpm --silent agentos:v2 topic list
```

- `/status` 查看绑定任务，可点击卡片刷新状态。普通文本和 `/resume <要求>` 提交同一会话中的下一项任务，继承项目、指定文件和写入审批策略。消息响应明确标示已排队。当前 Run 继续执行，可在 Web 或 CLI 停止。状态和回执包含任务 ID，可用 `agentos:v2 task show TASK_ID` 查找。若有前序执行或审批挡住队列，状态会给出对应任务 ID。
- `/new` 为下一条工作要求开启新会话。也可直接使用 `/new <要求>`、`/codex <要求>` 或 `/claude <要求>`。`/close` 解除话题绑定，已有任务继续运行。`/team` 显示角色入口，`/schedules` 显示当前项目的计划状态。
- 方案确认、写入审批和成果验收在本机办理。历史卡片的写入操作已失效。`/cd`、`/compact` 以及飞书内创建和修改定时计划的命令会引导回本机。历史候选可以附加 `--legacy-record RECORD_ID` 建立显式绑定。旧 Runtime、原生会话 ID 和工作目录保留为只读历史，续接使用绑定任务所属的受管会话。
- 绑定时附加 `--anchor MESSAGE_ID --notify` 开启通知。发送前核对飞书消息所在的群和话题。通知只包含状态提示，失败后独立退避并去重。已过期的审批和已解绑的话题会跳过。顺序续接保留话题既有任务的审批和交付通知。显式重绑会重新确定通知范围。

## 旧定时 API 和回滚

用环境变量 `AGENTOS_LEGACY_SCHEDULE_TOKEN` 启用兼容接口。旧调用方配置 `SCHEDULE_API_PORT` 以及同值的 `SCHEDULE_API_TOKEN`，以 `X-API-Token` 访问 `/api/schedules`、`/api/schedules/manage`、`/api/schedules/:id`、`/api/schedules/:id/run`、`/api/schedules/:id/runs`。旧访问码只适用于此接口。创建计划必须先有唯一的 Bot、群和操作者绑定。触发使用同一个 SQLite 调度器，新产生的写入提案须审批。删除会归档计划并保留执行历史。历史记录关联每次定时触发的初始 Run。调用方可以用 `Idempotency-Key` 重试创建和立即执行。修改已完成计划的规则会保留完成状态。

切换前停止旧实例接收新任务并备份。用独立目录完成备份验收，再决定正式切换。历史导入记录保持归档状态，重新启用每条旧计划前需核对项目、文件范围和触发时区。

```sh
pnpm storage:v2 backup --source /path/to/v4 --target /path/to/v4-backup
pnpm storage:v2 restore --source /path/to/v4-backup --target /path/to/v5-rehearsal
pnpm storage:v2 init --target /path/to/v5-rehearsal
pnpm storage:v2 verify --source /path/to/v5-rehearsal
pnpm storage:v2 restore --source /path/to/v4-backup --target /path/to/v4-rollback
pnpm storage:v2 verify --source /path/to/v4-rollback
```

通过本版本恢复的数据目录默认以检查模式打开。完成切换核对并停止原实例后，使用 `--activate-restored` 启动接管。回滚时先停止新 Core，再用 M3 提交 `4ae99b4` 和已恢复的 schema 4 数据目录启动。备份点之后的新任务需要单独核对和迁移。

## 验收结果

构建、TypeScript 检查、浏览器脚本语法检查及 30 项自动化测试通过。

| 验收项 | 结果 |
|---|---|
| REST、WebSocket 与 CLI | 在独立 Core 通过 CLI 注册仓库、提交和验收任务，WebSocket 收到相同任务事件。契约测试覆盖 Cookie、Bearer、外站拒绝、游标重放、项目过滤和快照重取。 |
| Claude Code 2.1.311 | 实际改动指定文件，续接沿用第一次运行的原生 ID，第二次追加新内容。证据两次都来自隔离副本，源仓库文件保持原样。 |
| Codex CLI 0.171.0-alpha.13.2 | ChatGPT HTTPS 实测通过。隔离仓库完成两次真实改动，续接使用同一原生 ID。停止测试确认真实子进程退出，任务记录为已停止，源文件保持原样。受控子进程覆盖非 ChatGPT 登录拒绝、只读参数、结构化输出和工具拒绝。 |
| 飞书适配、卡片、通知 | SDK 事件样本通过身份范围、只读状态卡片、重复输入、续接排队、断线通知重试与失效卡片验证。尚未连接真实测试群。 |
| 旧定时 API | 契约测试通过创建、更新、暂停、恢复、重复触发去重、执行历史和归档。 |
| 旧话题及升级回滚 | 匿名旧版样本验证原生会话引用、显式话题绑定、旧审批失效与重复导入。真实 M3 数据的备份副本升级到 schema 5，再从备份恢复 schema 4。逐行核对 1 个项目、2 个会话、2 个任务、2 次运行、2 份证据和 13 条事件。当前 8765 实例仍使用 M3。 |
