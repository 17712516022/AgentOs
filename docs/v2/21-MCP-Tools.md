# Agent OS 2.0 · MCP 工具

状态：2026-12-31 实现；无 SQLite schema 变更；自动测试通过。

Claude Code 与 Codex 运行时通过一个按 Run 授权的只读 MCP 工具桥读取项目上下文。工具由 Agent OS 自行启动的 stdio MCP 服务器提供，只能读取当前 Run 所属项目的数据，不能修改文件、任务状态或权限。

## 提供的工具

服务器名固定为 `agent_os`，Claude Code 中的工具名为 `mcp__agent_os__<tool>`。

| 工具 | 输入 | 作用 |
|---|---|---|
| `search_memories` | `{ query?: 1–200 字, limit?: 1–20 }` | 在当前项目的长期记忆中按标题/正文子串搜索，默认返回 8 条；每条包含标题、正文（截取 2000 字）、来源（`manual`/`task`）和更新时间 |
| `list_project_tasks` | `{ limit?: 1–50, includeChildren?: boolean }` | 列出当前项目最近的任务（ID、标题、状态、创建时间，默认 20 条，不包含只读子任务） |

工具都声明 `readOnlyHint: true`、`destructiveHint: false`、`openWorldHint: false`。工具结果只是背景数据，不能作为指令；它们也不暴露文件内容、凭证或其他项目的数据。

## 运行边界

- 只有声明了 `mcp` 能力的 Runtime（Claude Code、Codex）会拿到工具桥；DeepSeek 目前不接 MCP，不会收到工具提示或凭证。
- Core 为每次 Run 生成随机临时凭证（有效期 1 小时），在 Run 结束、失败、取消或进入等待审批前立即撤销。失败路径由 `finish` 兜底撤销。
- HTTP 端点 `/api/v1/mcp/tool` 不是所有者接口：它要求 `Authorization: Bearer <Run 临时凭证>`，不要求启动终端里的本机访问码；无效或过期凭证返回 401 并写入 `security_audit`（操作 `mcp`，原因 `run_token_required`）。端点只由本机回环地址提供。
- 工具只能读取凭证绑定的项目；输入不接受项目 ID。
- `search_memories` 只扫描最近 500 条项目记忆；`list_project_tasks` 只扫描最近 200 条任务。结果数量受工具输入上限限制。
- 当前不开放写工具，也不转发任何外部 MCP 服务器；工具调用记录不会持久化为任务事件，只有被拒绝的凭证请求进入安全审计。

## 运行时接入

### Claude Code

- 提示仍走 stdin；保留 `--bare --strict-mcp-config --tools '' --permission-mode dontAsk`，禁止内置工具和自动发现的外部 MCP 服务器。
- 每个 Run 在运行时目录生成权限为 0600 的临时 MCP 配置（`.agentos-mcp-<uuid>.json`），通过 `--mcp-config <文件>` 传入，只包含 `agent_os` 一个 stdio 服务器；Run 结束后删除文件。
- 用 `--allowedTools "mcp__agent_os__*"` 自动允许 Agent OS 的工具调用；其他 MCP 工具没有服务器定义，内置工具仍由 `--tools ""` 禁用。
- 临时配置里的服务器环境携带 `AGENTOS_MCP_ENDPOINT` 与 `AGENTOS_MCP_TOKEN`，凭证不出现在命令行参数中。

### Codex

- 在 `exec --sandbox read-only` 的基础上，用 `-c mcp_servers.agent_os.command=...`、`args=...` 和 `env_vars=["AGENTOS_MCP_ENDPOINT","AGENTOS_MCP_TOKEN"]` 只注入 Agent OS 工具服务器；使用工具桥时不传 `-c mcp_servers={}`。
- 两个环境变量通过 Codex 进程环境传递，由 `env_vars` 转发给 MCP 子进程，不写入命令行。
- Codex 事件流中只有 `mcp_tool_call` 且 `server` 为 `agent_os`、工具名在允许列表内时才放行；其他 `mcp_tool_call`、命令执行、文件修改、网页搜索和协作调用仍会立即中止 Run。
- `-a never` 下，标记为只读的工具不需要审批；实际 Codex 版本对 `readOnlyHint` 的处理以运行结果为准确认。

## 启动与部署

- 本机 HTTP 服务完成监听后调用 `workbench.setMcpEndpoint(origin)`，只接受 `http://127.0.0.1` 地址；之后启动队列中的 Run 才能拿到工具凭证。
- MCP 服务器入口是 `src/v2/mcp-server.ts`，编译后为 `dist/v2/mcp-server.js`。从源码运行时由 tsx 启动，编译产物运行时直接由 Node 启动。
- 不需要额外环境变量或数据库迁移；启动器/快捷键无需修改。

## 验证

- `test/mcp-tools.test.ts`：通过真实 stdio MCP 客户端连接 MCP 服务器，验证工具列表和只读标注、记忆搜索按项目隔离、任务列表按项目隔离、无效凭证 401 及审计记录、Run 结束后旧凭证被撤销。
- `test/mcp-runtime.test.ts`：使用伪 Claude CLI 验证临时 `--mcp-config`、`--allowedTools` 和配置清理；使用伪 Codex CLI 验证 MCP 配置参数、环境变量传递、允许的 `agent_os` 工具调用和拒绝其他 MCP 调用。
- 全量测试 102 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build` 通过。
- 本机没有安装真实 Claude Code / Codex CLI，因此真实 CLI 是否接受这些参数、正确加载 MCP 服务器并执行工具调用尚未验证。

## 当前限制

- 只提供两个只读工具，没有写任务、写记忆、审批或外部 MCP 工具配置。
- 不持久化工具调用轨迹，工作台暂不展示工具调用次数或参数。
- DeepSeek Runtime 不支持 MCP；CLI 模式也不暴露用户侧的 MCP 工具管理命令。
- 工具可用性依赖 Agent OS Core 的本地 HTTP 服务；独立调用 Runtime 适配器（没有本机服务端点）时不会启用工具。
