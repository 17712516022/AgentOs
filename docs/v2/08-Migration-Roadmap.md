# Agent OS 2.0 重构、迁移与测试计划

状态：实施提案 | 先兼容，再替换，再扩展

## 1. 当前基线

来源：2026-12-01 查阅的 [main README](https://cnb.cool/jaguarliu.cool/agent-os)，可见提交 `7474677b`。以下为项目自述能力，不代表已通过本次测试。现有实现具有飞书多 Bot、Claude/Codex、原生会话、结构化澄清、产品方案确认、内部派发、审批和定时任务；本地 JSON 及飞书身份/话题关联是主要迁移对象。现有 README 披露的安全、并发、恢复限制是明确的重构输入。

## 2. 迁移原则

先写 characterization tests 固定现有行为。不要在一个 PR 同时重写 CLI adapter、数据库和 UI。使用接口隔离存储和渠道，逐步引入新实现；在开发/测试环境用双读对照（不双写生产数据），迁移切换时停写、校验、备份、原子切换。不可直接覆盖原生 CLI 文件或用户项目。任何旧记录解析异常均进入报告而非静默丢弃。

### 2.1 旧数据映射

| 来源 | 目标 | 核心转换与验证 |
|---|---|---|
| config/bots.json | agents, runtime_configs, agent_skills, projects, project_agents, channels | 保留旧 Bot id 作为稳定迁移键；角色、prompt、workspace、defaultCli、skills、enabled、轮数；凭据环境变量保留引用，飞书实例与 Agent 解耦；teamLeader 映射默认团队 leader |
| config/bots.example.json | 导入模板 | 不是生产数据，不自动生成真实 Agent |
| .env | 启动配置 + secret refs | 不输出值；保留 CLI 原生认证；重新配置 owner，OWNER_OPEN_ID 不视为全局授权 |
| data/sessions.json | sessions, session_bindings | 保留原生 CLI ID、原 workspace、runtime、话题/群/Bot 维度；原生会话去重与合法工作区检查；不明映射隔离 |
| data/product-spec-flows.json | spec_flows, tasks, artifact refs | 保留澄清、确认版本、原发起人、交付模式与文档引用；无证据不标已验收 |
| data/approval-flows.json | approvals, audit_logs | 导入历史；迁移时旧 pending 失效并要求重新申请，禁止重放旧授权 |
| data/schedules.json | schedules | 保留 once/interval/cron、时区、启用状态、目标角色和 prompt；未绑定项目要求人工确认，默认暂停不安全计划 |
| data/schedule-runs.json | schedule_runs, task/task_run refs | 保留触发时间/历史结果，历史缺少关联时显式标记 legacy；在途记录 interrupted，不伪造成功 |
| data/bot-identities.json | channels / external_identities（候选） | 仅缓存身份引用，不自动将 Bot 或外部用户提升为授权 owner；重新核验 |
| data/downloads/ | artifact/attachment refs | 清点大小、校验路径及配额；不执行、不上传；超限报告 |
| 原生 CLI 历史 | 不迁移 | 仅保留索引，按 runtime adapter 验证是否可恢复 |

字段映射必须在读取真实 JSON 样本后冻结，不能根据文件名假设结构。旧数据没有 TaskRun、审计或成果证据时，生成带 `legacy_import` 来源的最小记录或保留未关联历史，不补造不存在的时间、测试和执行结果。相同 workspace 的不同项目不得随意合并；默认生成可审核的项目候选。

### 2.2 迁移执行过程

1. `agentos migrate --dry-run --source <old-dir>`：检测版本、数据文件、路径与凭证引用；解析/标准化；输出各表计划数量、缺失字段、重复 ID、冲突、待用户绑定、暂停计划列表。不得写旧源或启动任何 Agent。
2. 解决阻塞项，冻结 owner 与项目权限；暂停旧 scheduler、等待任务自然结束或显式终止，记录未决 Run/Approval；停止旧进程并取得独占锁。
3. 对 JSON、配置、附件清单做受限权限备份并生成校验和；生成稳定迁移映射表（源路径/旧 ID/新 ID/指纹）。
4. 在临时 DB 中事务导入，运行 schema migration、FK check、integrity check、记录数/哈希核对。迁移标记和源指纹用于幂等；重复导入同批次不增加记录。
5. 启动新 Core（先 headless、飞书禁用、定时计划暂停），验证项目、Agent、Session 与权限；选择少量原生会话只读验证，必要时在隔离仓库执行恢复测试。
6. 经确认后启用飞书/计划，完成消息与任务回归。旧配置保留只读备份，不再 watch 或双向同步；兼容 `/api/schedules` 走新 DB。
7. 若失败，在没有新业务写入前停止新 Core、恢复备份并启动旧版；已产生新任务/文件变更后不得简单回滚覆盖，需导出差异和人工对账。回滚期间同一计划不得被两个版本同时执行。

旧 Bot 暂存导入后，可在工作台「设置 → 项目 Agent → 迁移旧 Bot」确认项目和新角色。工作台预填执行器和可容纳的旧提示词。Skills 按目标项目当前提交预览并绑定。保存后，以旧 Bot 记录和目标项目为键保留来源映射。操作步骤和验收见 [M5 旧 Bot 映射](16-M5-Core-Release-Progress.md#旧-bot-映射)。

迁移后的开发 Agent 产出成果时，工作台从同一导入源和同一项目解析 `reviewBy`，推荐可用的只读审查 Agent。所有者确认派发。迁移预览同时列出旧团队负责人和协作轮数供核对。

## 3. 分阶段交付与依赖

| 里程碑 | 内容 | 必须通过 | 不包含 |
|---|---|---|---|
| M0 基线 | 固定 commit、跑现有测试、源码依赖图、匿名 JSON fixture、CLI 录制样本 | pnpm test/build；已知失败记录 | 功能重写 |
| M1 持久化 | Repository ports、SQLite migrations、迁移 dry-run、备份 | 旧记录可核对、事务故障注入、幂等 | UI 美化 |
| M2 独立 Core | Project/Agent/Session/Task/Run、headless bootstrap、运行时、身份/策略 | 无飞书启动；任务闭环；无默认 bypass | 硬件 |
| M3 可靠协作 | 内部 dispatch、spec、审批、schedule、inbox/outbox、恢复 | 子任务无需 IM；崩溃不重复；旧计划语义 | 通用 DAG 编辑器 |
| M4 渠道与 API | 飞书适配、REST/WS/CLI、通知路由、旧 API 兼容 | 任意渠道关闭不阻塞；跨渠道绑定 | 全部 IM 平台 |
| M5 工作台 | P0 Web 页面、动态配置、决策/任务/会话/备份 | 真实数据、无配置文件手工编辑闭环 | 原生桌面/3D |
| M6 设备 | StackChan-R 配对、查询、草稿、主动播报、遥控器 | H0–H6 实机验证；故障隔离 | 额外硬件 |
| M7 体验 | macOS、Office、Workflow Studio、成果中心、PWA | 真事件驱动、权限、无障碍、性能 | 公网多租户 |

M0–M5 为 2.0 Core，M6–M7 为 2.0 Experience。可在 M2 完成后并行进行硬件协议实验与 UI 设计，硬件正式集成依赖稳定的事件和授权契约。工期不在未阅读源码前承诺；每个里程碑结束重新估算。

## 4. 可拆分的首批开发 Issue

| Issue | 验收产物 |
|---|---|
| CORE-01 | 现有 `src/index.ts` 启动依赖图和飞书耦合清单，记录真实函数/模块位置 |
| CORE-02 | Fake Runtime/Channel，现有核心流程回归 fixture |
| DATA-01 | Repository 接口、DB bootstrap、schema migration、单机锁 |
| DATA-02 | JSON dry-run、稳定 ID 映射、备份/回滚脚本和匿名测试样本 |
| CORE-03 | 用户与项目授权、路径安全、去除默认绕过参数、运行时沙箱探测 |
| CORE-04 | Project/Agent/Session CRUD、配置快照、原生会话映射 |
| CORE-05 | Task/Run 状态机、队列、互斥、终态与验收区分 |
| CORE-06 | 统一 Command、inbox/outbox、事件持久化、重连游标 |
| CORE-07 | 审批原子消费/过期恢复、审计、兼容 request_approval |
| CORE-08 | 内部 dispatch、产品方案确认、协作轮次、结果回传 |
| CORE-09 | Scheduler 持久化、去重、missed/overlap 行为及旧 API |
| CH-01 | 飞书作为可选插件、话题绑定、命令/卡片回归 |
| API-01 | Fastify API、WS 订阅、鉴权、契约测试及 CLI |
| UI-01 | 项目、任务、会话、Agent、决策中心和设置页 |
| HW-01 | 原厂/社区固件能力探测、最小主动语音实验和遥控器按钮实验 |

## 5. 测试策略

单元：状态转换、审批 CAS、身份授权、调度时间、路径规范化、事件契约、去重、规则匹配。集成：真实 SQLite 临时库 + fake runtime/channel + 可控时钟；通过子进程杀死、重复事件、磁盘写失败、断网注入故障。契约：每种 Runtime 的输出录制、每个插件能力、REST/WS 版本兼容。E2E：真实 CLI 在临时隔离 Git 仓库执行无害任务，使用实际登录环境，飞书测试群和实物设备单独验证；CI 默认不需要真实密钥。

| 测试 ID | 场景 | 通过条件 |
|---|---|---|
| T01 | 关闭所有 IM | Core 启动，注册项目、创建任务、验收 |
| T02 | 同一 Session 并发两个写任务 | 第二个排队；两个原生执行不冲突 |
| T03 | 不同项目并行 / 同 repo 多任务 | 不覆盖代码；隔离 worktree 或写锁 |
| T04 | 任务提交、事件发布前崩溃 | 状态与 outbox 持久化，重启后补发 |
| T05 | Run 启动后 Core 崩溃 | 对账后恢复或 interrupted；不盲目重跑 |
| T06 | 重复派发/消息/按键/定时触发 | 同幂等键只创建一个业务目标 |
| T07 | 审批重复点击、过期、重启 | 仅合法一次授权可消费，过期拒绝 |
| T08 | 非 owner、未知 IM/设备、越权目录 | 拒绝并审计；不泄露项目内容 |
| T09 | 文件路径穿越、恶意附件、命令参数注入 | 拒绝；Runtime 沙箱覆盖真实副作用 |
| T10 | 飞书断开/通知失败 | 任务正常运行，通知独立重试 |
| T11 | WS 断线/游标过期 | 补发或重取快照，状态一致 |
| T12 | 迁移两次/损坏 JSON/中途失败 | 不重复记录；原始文件完整；错误报告 |
| T13 | CLI exit 0 但无验证证据 | 待验收，不误报 completed |
| T14 | Scheduler 跨时区/夏令时/重叠/停机 | 固定语义、无重复执行、可解释跳过 |
| T15 | 插件版本不兼容、初始化失败 | 核心仍 ready，插件显式 degraded/offline |
| T16 | 机器人离线/重复播报/过期审批 | 不阻塞任务，去重，过期消息不播放 |
| T17 | Mac 锁屏/睡眠/唤醒 | 明确在线状态，唤醒后对账；不承诺睡眠执行 |
| T18 | 5 并发、慢订阅者、日志压力 | P95 事件延迟目标、背压、配额，核心不 OOM |
| T19 | 飞书历史话题恢复与方案确认 | 原生会话引用保持；新旧命令/确认流程兼容 |
| T20 | 备份与恢复 | schema/FK 校验通过；凭证、在途任务和审批重新确认 |

## 6. 发布检查

P0 任何绕过默认权限、数据丢失、重复执行高危操作、旧会话映射错误均为阻塞。必须提供迁移指南、备份与回滚说明、平台/CLI 版本矩阵、测试报告、已知限制、第三方许可清单。README 更新安装步骤：不再要求至少一个飞书应用；默认本地交付。维护现有命令兼容期与弃用说明，不默默改变行为。

## 7. 给开发 Agent 的执行要求

先阅读仓库 README、CLAUDE.md、package.json、现有测试、配置和 `docs/v2/`；输出真实代码耦合点、风险及最小改造计划。按 M0→M1→M2 逐步提交，每次运行测试；未经确认不删除旧数据、不推送远端、不启用绕过沙箱、不修改真实项目仓库。以设计文档为目标约束，发现实际源码不一致时记录 ADR，不能凭文档假装接口存在。硬件、3D 与 UI 只能消费稳定的 Core 契约，不反向侵入领域代码。
