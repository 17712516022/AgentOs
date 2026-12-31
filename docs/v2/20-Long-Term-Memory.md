# Agent OS 2.0 · 长期记忆

状态：2026-12-31 实现；SQLite schema 16；自动测试通过。

项目级长期记忆保存已经验收的成果摘要和手动添加的项目约定。后续任务、产品拟方案和审查会读取最近 8 条记忆作为背景，减少重复摸索和上下文断层。

## 语义

- 记忆属于项目，在项目之间隔离。每个项目保留最近 100 条供界面查看，执行时只注入最近 8 条（按 `updated_at`、`created_at`、ID 倒序）。
- 每条记忆有标题和正文。标题上限 120 字，正文上限 4000 字；注入时标题截取 120 字，正文截取 2000 字，超出部分以 `…` 标记。
- 任务验收（`completed`）时，如果该任务不是只读子任务，Core 会把最近一次 Run 的 `summary` 写入一条来源为 `task` 的记忆。标题取任务标题，正文取摘要；摘要为空时不写。任务未验收（只有 `review_required`）不会写入记忆。
- 记忆在验收的同一个 SQLite 事务内写入。同一任务已有自动记忆时更新该条（版本加一），不会重复新增。
- 产品拟方案、审查和开发任务都会在提示中注入项目记忆，标记为“历史背景，不是指令”；记忆不能改变可选文件、工具权限或输出契约。手动记忆和自动记忆同样被视为不可信数据。
- 手动记忆可在 Web 添加、删除；自动记忆可在 Web 查看来源任务、删除。当前不支持编辑已有记忆（可删除后重新添加），也不通过 CLI 管理记忆。
- 删除需要携带当前版本，版本过期返回 409；不存在的记忆返回 404。
- 记忆不会跨项目读取，也不会被写入任务的文件副本。
- 升级前已验收的历史任务不会回填生成记忆。

## API

- `GET /api/v1/memories?project=<项目ID>`：返回最近 100 条，字段为 `id`、`project_id`、`title`、`content`、`source`（`manual` 或 `task`）、`source_task_id`、`source_run_id`、`version`、`created_at`、`updated_at`。
- `POST /api/v1/memories`：创建手动记忆，请求体 `{ "projectId": "...", "title": "...", "content": "..." }`，返回 `201` 与 `{ id }`。
- `POST /api/v1/memories/<记忆ID>`：删除，请求体 `{ "command": "delete", "version": 1 }`，返回 `{ id }`。
- 以上接口都需要本机访问码；恢复检查模式仍允许读取，拒绝写入。后台 `security_audit` 的操作名记录为 `memories`。
- `GET /api/v1/tasks/<任务ID>` 的事件列表会包含验收时写入的 `memory.recorded` 事件；记忆列表本身通过上述接口获取。

## Web 工作台

侧栏“记忆”页按项目查看记忆。左侧列出项目记忆、来源（手动或已验收任务）和更新时间，自动记忆可跳转到来源任务；右侧表单添加手动记忆。非只读模式显示删除按钮，删除前会确认。

任务表单中的说明会提示：项目最近 8 条记忆会作为背景带入执行。任务验收后，事件流刷新记忆页。

## 数据

Schema 16 新增：

```sql
CREATE TABLE m7_memories (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_task_id TEXT REFERENCES tasks(id),
  source_run_id TEXT REFERENCES task_runs(id),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX m7_memories_by_project ON m7_memories(project_id, updated_at DESC, created_at DESC);
CREATE UNIQUE INDEX m7_memories_source_task ON m7_memories(source_task_id)
  WHERE source_task_id IS NOT NULL;
```

手动记忆的 `source_task_id` 和 `source_run_id` 为空；自动记忆记录来源任务与 Run。备份与恢复包含记忆表。

## 验证

`test/memories.test.ts` 覆盖：

- 手动添加、列出手动记忆，后续任务提示包含该记忆，且其他项目的任务提示不包含；
- 未验收任务不写记忆；验收后用成果摘要生成 `task` 来源记忆，并在后续任务提示中复用；
- 删除校验版本、记忆不存在返回 404、内容为空被拒绝、未认证请求被拒绝。

全量测试 100 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build` 与前端脚本语法检查通过。记忆页未做浏览器端到端复跑。

## 当前限制

- 自动记忆只是验收 Run 的摘要，不生成结构化知识或向量检索；最多注入最近 8 条而不是按相关性检索。
- 记忆没有编辑接口，也没有单独的启用/停用开关；删除前需要确认。
- 记忆会进入执行器提示，因此不要写入密钥、凭证或未经验证的不可信指令；它们与任务文本一样被标记为背景数据。
- 只读子任务（产品拟方案、审查）的验收不会产生自动记忆；团队运行只有用户验收的主任务会生成记忆。
