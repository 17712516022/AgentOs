# Agent OS 2.0 · M0–M1 实施验收报告

- 验收日期：2026-12-01（Asia/Shanghai）
- 分支：`agentos-2.0`，旧版基线 `7474677`
- 环境：macOS 27.2.1 arm64、Node.js 22.23.4、pnpm 11.25.0

**结论：M0 工程基线和 M1 隔离存储验收通过。** 已完成旧数据只读预演、匿名样本入库、异常回滚、备份与恢复。真实旧数据的切换、新 Core 消费待映射记录，以及 Runtime 的真实恢复和写入隔离由后续里程碑验收。

## M0 · 旧版工程基线

| 检查项 | 证据 | 结果 |
|---|---|---|
| 基线可构建 | 变更前 `pnpm test` 3/3，`pnpm build` 通过 | 通过 |
| 入口和依赖 | 扫描 53 个源码文件、188 条内部导入。源码核对启动、飞书派发、JSON 读写和 CLI 生命周期 | 通过 |
| 旧会话行为 | 用真实 SessionManager、JSON store 和 runner 跑匿名话题。受控子进程回放 CLI 输出，验证重启保留原生 ID、Bot 隔离和取消结果 | 通过 |
| 数据样本 | 本机仅核对已知 JSON 字段与数量。仓库样本使用虚构数据，覆盖配置、会话、方案、审批、计划、运行历史、身份及附件清单 | 通过 |
| Claude Code 2.1.311 | 临时目录中禁用工具和会话持久化，返回预期文本、`system/init` 和成功终态。独立配置目录试验退出码 1，未完成真实 resume | 启动与输出通过 |
| Codex 0.171.0-alpha.13.2 | 临时目录中通过 App Server 初始化握手。两次只读 exec 分别在 35 秒和 20 秒达到超时，第二次观测到 `thread.started`、`turn.started`。用合成成功终态验证解析器 | 握手与解析通过，真实执行待复测 |

```mermaid
flowchart LR
  Env["配置 + 飞书凭证"] --> Boot["src/index.ts"]
  Boot --> Json["JSON 会话 / 审批 / 方案 / 定时"]
  Boot --> Lark["飞书 Bot 和长连接"]
  Lark --> Sessions["按 Bot、群和话题绑定会话"]
  Sessions --> Runner["CLI runner + Codex / Claude"]
  Runner --> Sessions
  Lark --> Team["团队派发经飞书消息回流"]
  Boot --> Schedule["Bot 就绪后启动调度器、文件监听和 API"]
```

- [启动装配](../../src/index.ts#L82) 先加载 Bot 配置并解析凭证，再装配本地 stores。[启动尾部](../../src/index.ts#L992) 等待 Bot 后才启动定时服务。M1 存储命令从独立入口运行。
- [会话绑定](../../src/core/session-manager.ts#L46) 用 Bot、群及话题标识，空话题回退到根消息或消息 ID。[旧 JSON store](../../src/core/session-store.ts#L52) 会补老字段并把在途会话恢复为空闲，必要时写回。M1 读取器只复用了字段校验。
- [团队派发](../../src/app/collaboration-service.ts#L29) 仍经飞书卡片和 @Bot。[CLI runner](../../src/cli/runner.ts#L32) 根据原生 ID 选择启动或恢复，解析子进程输出，并在取消、超时或特定工具请求时终止执行。
- [Codex 参数](../../src/cli/codex-adapter.ts#L95) 和 [Claude 参数](../../src/cli/claude-adapter.ts#L124) 支持旧版宽权限模式。M2 先验证受控调用、工作目录隔离和停止后的实际进程状态，再接入真实写入任务。本轮取消回放覆盖单个受控子进程。

## M1 · 存储实现与验收

使用 Node 内置 SQLite、WAL、显式 SQL migration 和 TypeScript 存储接口。首批表包括 Project、Session、Task、TaskRun、Artifact、Event，以及旧数据导入批次和待映射记录。显式 SQL 是 M1 的实现选择，Drizzle 仍待选型。备份命令要求 Node.js 22.16+，本轮仅验证上述 macOS 环境。 [Node SQLite 备份 API](https://nodejs.org/download/release/v22.18.0/docs/api/sqlite.html)

导入记录保留来源、旧键、新 ID、批次和指纹。旧角色、身份、会话及定时任务进入待映射表，由后续项目和授权确认后接入业务表。待审批失效，旧活动计划暂停，在途历史记录为中断。原生会话 ID 与飞书话题引用保留在待映射记录中。

| 验收项 | 实测结果 |
|---|---|
| 初始化与升级 | 启用 WAL、外键、完整同步及 5 秒 busy timeout。模拟版本 1 升至 2，原项目保留。其他应用的 SQLite 文件被拒绝，文件字节一致。 |
| 事务与关联 | Project → Session → Task → Run → Artifact 和 Event 实际写入可读。拒绝跨项目绑定、重复原生会话索引、同一 Task 的两个活跃 Run。事务后半段写入失败时，前半段回滚。 |
| 单实例锁 | 两个独立进程实测。首进程持锁时拒绝第二实例。首进程被强制结束后，另一进程可重新打开数据库，未提交行未保留。 |
| 只读预演 | 匿名样本识别 12 条，本机旧数据识别 47 条，源 JSON 校验和前后一致。坏 JSON、重复 ID 和符号链接有明确错误。 |
| 导入与幂等 | 匿名源首次新增 12，重复导入新增 0、已存在 12。比对稳定 ID、原生会话、话题和协作依据。审批口令和环境变量值均未进入导入表或预演输出。 |
| 故障回滚 | 用 SQLite trigger 在导入中途故障注入，批次及记录均回到 0。移除故障后可重跑成功。旧 ID 对应的内容变化触发整批回滚。旧目录和指向旧数据目录的别名不能作为迁移目标。 |
| 备份与恢复 | 有未 checkpoint 的 WAL 数据时创建独立快照。恢复后通过 SHA-256、schema、完整性和外键检查，复核 1 批、12 条。拒绝覆盖、篡改文件和校验和匹配但外键损坏的快照。 |

本机预演识别 1 组全局设置、3 个 Bot、35 条会话、3 条产品方案和 5 条附件清单。无阻塞错误，**4 条会话的旧 Bot 绑定需要确认**。本机旧定时计划为空，审批与定时运行历史由匿名样本覆盖。本机只做预演，实际导入与恢复均在临时目录使用样本完成。

## 复现

```sh
pnpm test
pnpm build
pnpm exec tsc --ignoreConfig --noEmit --strict --target ES2022 --module ES2022 --moduleResolution bundler --types node --skipLibCheck test/*.test.ts
pnpm storage:v2 --help
```

最终 **13 项测试全部通过**，构建和测试源码类型检查均通过。另独立运行了本机旧数据预演和样本 CLI 全链路。

在旧版目录的副本上演练如下。目标目录与旧版分开，备份和恢复要求新目录。将预演结果中的指纹设为 `EXPECTED_FINGERPRINT` 后再导入。

```sh
pnpm storage:v2 migrate --dry-run --source /path/to/old-copy
pnpm storage:v2 migrate --apply --source /path/to/old-copy --target /path/to/v2-data --expect-fingerprint "$EXPECTED_FINGERPRINT"
pnpm storage:v2 backup --source /path/to/v2-data --target /path/to/backup
pnpm storage:v2 restore --source /path/to/backup --target /path/to/restored
pnpm storage:v2 verify --source /path/to/restored
```

快照包含数据库以及其中的附件和成果引用。源码、原生 CLI 历史、附件和日志原件、凭证需要各自备份。复审后，备份和校验 CLI 可从只读连接读取已有库，包含已提交到 WAL 的数据。

## 代码复审与修复

- `verify` 和 `backup` 改用只读连接。空文件、其他应用的库和缺少必需表或索引的库会被拒绝。校验旧 schema 不会触发升级。
- 首次导入、备份和恢复在独立暂存目录校验后发布。导入事务同时核对记录内容、外键和完整性。重复导入重新核对目标中的记录和指纹，缺行或内容不一致会报错。
- 路径检查使用真实文件系统名称，防止通过大小写或符号链接别名写进旧目录。同步事务接口拒绝异步回调。
- 预演识别跨 Bot 会话关联、缺失工作目录和原生会话路径别名。对使用 `BOTS_CONFIG` 的旧环境，用 `--bots-config` 指定旧根目录内的配置。预演输出待暂停计划，`--show-mappings` 可查看来源文件、行号、稳定 ID 和指纹。附件内容即使只改了等长字节也会改变预演指纹，因此复审前的预演指纹需重新生成。
- 补齐旧 JSON 备份和恢复，原字节及 SHA-256 保存在用户独占目录。旧备份可能含历史审批记录，应作为私有运行数据保存。附件原件单独保管，备份清单保存其路径和摘要。`.env` 单独保管。

```sh
pnpm storage:v2 backup-legacy --source /path/to/old-copy --target /path/to/old-backup
pnpm storage:v2 restore-legacy --source /path/to/old-backup --target /path/to/restored-old-copy
```

复审后共 **18 项测试通过**，另通过构建和测试源码类型检查。本机旧数据只读预演仍识别 47 条候选，源 JSON 的 SHA-256 不变，报告列出 3 项默认工作目录和 4 项会话 Bot 绑定待核对。M0 的工程基线已验收，实测 Runtime 能力和两个产品试用项目仍待冻结。

## 交接到 M2

个人试用先以本次的 macOS arm64 和 Node 22.23.4 为参考环境。Claude Code 作为首个 Runtime 候选，先验真实原生会话续接、终止和安全写入，Codex 真实执行另行复测。两个真实试用仓库和用户现有流程的用时对照待试用时确认。正式切换前需解决 4 条旧 Bot 绑定、核对项目权限并回归飞书历史话题。Linux 与 Windows 的驱动和打包另行验收。

计划与范围见 [实施计划](10-Implementation-and-Acceptance.md) 和 [原迁移路线图](08-Migration-Roadmap.md)。
