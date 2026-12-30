# Agent OS 2.0 数据库与持久化设计

状态：待评审 | SQLite + WAL + Drizzle（拟）

## 1. 数据边界

DB 保存动态业务配置、关系、状态和可审计事实；YAML 只保存启动端口、DB 路径、存储目录、安全默认值等。源码、原生 CLI 会话、Skills、日志大文件和交付附件仍保存在文件系统。凭证由 Keychain / secret provider 保存，DB 仅引用。原生 CLI 登录与模型配置保留原有方式，不迁移模型密钥。导入导出文件不与 DB 双向同步。

项目 Skill 的源文件随 Git 管理。Agent 版本在 DB 保存用户选定的 Markdown 正文、Git blob 与顺序，供已绑定的 Run 追溯及备份恢复。

```mermaid
erDiagram
  PROJECT ||--o{ PROJECT_AGENT : assigns
  AGENT ||--o{ PROJECT_AGENT : joins
  RUNTIME ||--o{ AGENT : powers
  PROJECT ||--o{ SESSION : contains
  AGENT ||--o{ SESSION : owns
  SESSION ||--o{ SESSION_BINDING : maps
  CHANNEL ||--o{ SESSION_BINDING : connects
  PROJECT ||--o{ TASK : contains
  SESSION ||--o{ TASK : contextualizes
  TASK ||--o{ TASK_RUN : attempts
  TASK_RUN ||--o{ APPROVAL : requests
  TASK_RUN ||--o{ ARTIFACT : produces
  TASK ||--o{ TASK_DEPENDENCY : depends
  SCHEDULE ||--o{ SCHEDULE_RUN : triggers
  EVENT ||--o{ OUTBOX : dispatches
  EVENT ||--o{ NOTIFICATION_DELIVERY : notifies
```

## 2. 统一字段约定

业务 ID 使用 UUIDv7 或等价不可预测的时间有序 ID（选型验证后冻结）；外部 ID 始终 text，不做数值转换。时间 UTC epoch milliseconds，展示时按用户时区；cron 额外保存 IANA 时区。`created_at`, `updated_at`, `version` 用于审计及 CAS；配置实体软归档，历史执行不可直接删除。JSON 字段有 schema version，通过应用校验；避免用 JSON 存放需要查询、约束和关联的核心关系。每次连接启用 foreign_keys、busy_timeout，WAL；默认 durable 同步策略优先保证已提交状态，性能测试后调整。所有 schema 由版本化 migration 管理。

## 3. 表结构（逻辑字段；实现时生成 Drizzle schema 与迁移 SQL）

下表 `id` 为主键，除明确可空/默认外关键业务字段 NOT NULL；FK 使用 RESTRICT，历史记录不得级联删除；关联表可用复合主键。P0 表不等于必须在第一个 PR 一次性创建。

| 表 / 阶段 | 核心字段 | 约束与索引 |
|---|---|---|
| users P0 | id, display_name, role, status, created_at | owner 唯一（单机模式）；身份禁用不删历史 |
| external_identities P0 | id, user_id, channel_id, external_subject, verified_at, revoked_at? | UNIQUE(channel_id, external_subject)；渠道身份绑定需用户确认 |
| projects P0 | id, slug, name, description, workspace_root, status, settings_json, version | UNIQUE(slug)，workspace_root canonical；索引 status |
| project_members P0 | project_id, user_id, permission | PK(project_id,user_id)，owner 隐含访问 |
| project_repositories P0 | id, project_id, canonical_path, default_branch?, remote_ref? | UNIQUE(project_id,canonical_path)；共享仓库写锁按路径 |
| runtime_configs P0 | id, type, label, executable_ref, config_json, enabled, version | secret 引用非明文；健康检查状态另计算 |
| agents P0 | id, slug, name, role, runtime_id, prompt, policy_json, max_concurrency, enabled, version | UNIQUE(slug)；max_concurrency > 0 |
| project_agents P0 | project_id, agent_id, assignment_role, settings_json | PK(project_id,agent_id)；项目 leader 规则单独校验 |
| agent_skills P0 | agent_id, skill_name, source_ref?, ordinal | PK(agent_id,skill_name)，保留既有查找顺序 |
| sessions P0 | id, project_id, agent_id, runtime_id, native_session_id?, execution_env, workspace, title, status, version | native ID 非空时 UNIQUE(runtime_id,execution_env,workspace,native_session_id)；索引 project/status |
| session_bindings P0 | id, session_id, channel_id, external_conversation, external_thread?, external_agent?, binding_key | UNIQUE(channel_id,binding_key)；key 规范化包含账号、群、话题、Bot 等必要维度 |
| messages P0 | id, session_id, author_type, author_id?, source_channel_id?, external_message_id?, content_ref, summary, created_at | INDEX(session_id,created_at)；外部去重由 inbox；不要求镜像全部原生 token |
| tasks P0 | id, project_id, session_id?, assigned_agent_id?, parent_task_id?, requester_id, title, description, acceptance_json, priority, state, version, created_at | INDEX(project_id,state,priority,created_at)，parent 不可成环 |
| task_dependencies P0 | task_id, depends_on_task_id, condition | PK(task_id,depends_on_task_id)，应用校验 DAG 与同项目授权 |
| task_runs P0 | id, task_id, session_id, attempt_no, state, config_snapshot_json, workspace, native_session_id?, lease_owner?, lease_until?, fencing_token, started_at?, ended_at?, exit_code?, error_code?, summary?, verification_json?, log_ref? | UNIQUE(task_id,attempt_no)；INDEX(state,lease_until)；每 task 仅一活跃 Run，应用与部分唯一索引双重保护 |
| resource_locks P0 | resource_key, run_id, fencing_token, lease_until | PK(resource_key)；覆盖 session、workspace 写锁；过期不直接抢占未知进程 |
| approvals P0 | id, task_id, run_id, requester_id, operation_hash, operation_json, required_scope, state, expires_at, resolved_by?, resolved_at?, consumed_at?, version | INDEX(state,expires_at)；绑定授权主体/操作；原子一次性消费 |
| spec_flows P0 | id, task_id, version_no, spec_ref, questions_json, answers_json, state, confirmed_by?, confirmed_at? | UNIQUE(task_id,version_no)；已确认版本不可覆盖 |
| schedules P0 | id, project_id, agent_id, session_id?, kind, expression, timezone, payload_json, enabled, next_fire_at?, overlap_policy, misfire_policy, version | INDEX(enabled,next_fire_at)；支持 once/interval/cron |
| schedule_runs P0 | id, schedule_id, scheduled_at, trigger_key, task_id?, state, reason?, snapshot_json | UNIQUE(schedule_id,trigger_key)；scheduled trigger 规范化时间 |
| channels P0 | id, plugin_id, type, name, config_json, secret_ref?, enabled, version | secret 不写 config_json；飞书可多实例 |
| inbox P0 | id, channel_id?, dedupe_key, command_type, payload_ref?, state, result_ref?, received_at | UNIQUE(dedupe_key)，内部 dispatch 同样持久化 |
| events P0 | seq INTEGER PK, event_id, type, schema_version, aggregate_type, aggregate_id, project_id?, task_id?, run_id?, correlation_id, causation_id?, actor_id?, payload_json, occurred_at | UNIQUE(event_id)；INDEX(project_id,seq)，seq 全局单调不保证连续 |
| outbox P0 | id, event_id, destination, state, attempts, next_attempt_at, lease_until?, published_at? | UNIQUE(event_id,destination)，INDEX(state,next_attempt_at) |
| notification_rules P0 | id, owner_id, channel_id, event_filter_json, priority, quiet_hours_json, enabled | 多规则合并去重；默认仅本地通知，外发需启用 |
| notification_deliveries P0 | id, event_id, channel_id, recipient_ref, state, attempts, expires_at?, next_attempt_at?, remote_id?, error_code? | UNIQUE(event_id,channel_id,recipient_ref)，INDEX(state,next_attempt_at) |
| artifacts P0 基础/P1 增强 | id, task_id, run_id, kind, ref, title, sha256?, size_bytes?, metadata_json, created_at | INDEX(task_id,created_at)；ref 授权读取，外链需确认 |
| audit_logs P0 | id, actor_id?, action, resource_type, resource_id?, decision, reason?, correlation_id, created_at | INDEX(created_at)，追加写；与事件用途不同 |
| devices P1 | id, type, plugin_id, owner_id, name, capabilities_json, firmware_version, secret_ref, status, last_seen_at?, version | 凭证可撤销，在线状态按 last_seen 计算 |
| device_commands P1 | id, device_id, event_id?, command_type, payload_ref, state, expires_at, ack_at? | 命令 ID 去重；过期不可重放 |
| workflows P1 | id, project_id?, name, enabled, active_version_id? | 删除归档 |
| workflow_versions P1 | id, workflow_id, version_no, graph_json, created_at | UNIQUE(workflow_id,version_no)，发布后不可变 |
| workflow_runs P1 | id, workflow_version_id, trigger_key, project_id, state, requester_id, created_at | UNIQUE(workflow_version_id,trigger_key) |
| workflow_node_runs P1 | id, workflow_run_id, node_key, attempt, task_id?, state, input_json, output_ref? | UNIQUE(workflow_run_id,node_key,attempt) |
| creative_inbox P1 | id, owner_id, project_id?, body, source, state, converted_task_id? | 转任务事务幂等 |
| plugins P0 | id, type, version, enabled, manifest_json, config_json | 插件 ID 唯一；启用失败不影响核心 |
| settings P0 | key, value_json, version | key PK；静态启动项仍在 YAML |

## 4. 状态机与一致性

| 实体 | 状态 |
|---|---|
| Task | draft / queued / running / waiting_approval / blocked / review_required / completed / failed / cancelled |
| Run | queued / starting / running / waiting_approval / succeeded / failed / cancelled / interrupted |
| Approval | pending / approved / rejected / expired / consumed / invalidated |
| Delivery | pending / sending / sent / retry / failed / expired |

禁止从 completed/failed 原地重写历史 Run；重试创建新 Run 并关联同 Task，Task 已验收时需新任务或显式重新打开并留下审计。`task.completed` 仅在验收事务提交；`run.succeeded` 可早于它。审批通过后恢复运行必须重新检查授权范围、版本和期限。状态变更使用 `WHERE id=? AND version=?`；并发冲突返回 409。

典型事务：创建 Task + Run + inbox 结果 + event/outbox；领取 Run + resource_locks + event；运行终态 + artifacts + task 状态 + event；审批决定 + audit + event；定时触发 + schedule_run + task/run + event。外部网络/CLI 在事务提交后进行，幂等键贯穿全链路。Outbox 与 notification worker 至少一次；外部渠道无幂等接口时不能承诺 exactly-once，保留 remote_id 和人工重试能力。

## 5. 查询与保留

全局 Overview 查询项目/任务状态聚合、pending approvals、活跃 Runs；Session 时间线按 created_at + ID 游标；事件按 seq 游标；默认 API 分页 50，最大 200。大日志写分块文件，DB 保存 offset/ref/size；附件限大小与总配额，禁止任意路径下载。建议调试日志 14 天、细粒度事件 30 天、审计和成果元数据长期保留（用户可配置，清理前备份）；保留关键终态事件用于追溯。定期 checkpoint、空间监控与归档，事件裁剪后客户端强制快照。不要依赖删除 WAL 文件释放空间。

## 6. JSON 迁移

现有文档列出 `config/bots.json` 与 `data/sessions.json`、`product-spec-flows.json`、`approval-flows.json`、`schedules.json`、`schedule-runs.json`、`bot-identities.json`、`downloads/`。具体字段以实际文件样本为准；迁移映射和回滚见 08。现有 `data/schedules.json` 热同步改为一次性导入/显式导出，不在运行时双写。保留 `.env` 环境变量引用，按用户确认后迁入凭证库。

## 7. 数据安全与备份

DB 文件权限仅当前系统用户；SQLite 本身不是加密库，敏感凭证不入库，系统磁盘加密由部署者配置。备份使用 online backup API，包含 schema version、校验和、文件资产清单；原生会话与项目仓库单独提示。恢复到临时目录验证完整性和 FK 后再切换；恢复后重新校验设备凭证、运行中任务与待审批。禁止将未经脱敏的备份提交 Git。
