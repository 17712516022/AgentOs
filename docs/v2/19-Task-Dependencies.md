# Agent OS 2.0 · 任务依赖

状态：2026-12-30 实现；SQLite schema 15；自动测试通过。

新建任务时可以声明前置任务。所有前置任务被用户验收（`completed`）后，等待中的任务自动入队执行；在此之前它保持 `blocked`，不会创建 Run。

## 语义

- `dependsOn` 接受 0–12 个任务 ID；重复 ID 会去重，前置任务必须属于同一项目。
- 不能依赖只读子任务（产品拟方案、审查子任务），否则等待任务永远不会满足。
- 依赖在任务创建时固定；当前版本不能在创建后修改依赖。新任务的依赖只能指向已存在任务，因此不会形成环；数据库 CHECK 同时阻止任务依赖自身。
- 判断前置任务完成的标准是任务状态为 `completed`（用户已验收）。前置任务停留在 `review_required`、`failed`、`cancelled`、`blocked` 等状态时都不算完成。
- 依赖未满足时，任务状态为 `blocked`，不创建 `task_run`。`GET /api/v1/tasks/<任务ID>` 返回 `dependencies`（id、title、state）、`dependencyBlocked`，此时 `capabilities.cancel` 为 `true`、`rework` 为 `false`。
- 等待中的任务可以在 Web 或 API 使用 `POST /api/v1/tasks/<任务ID>` 的 `{"command":"stop","version":...}` 取消；它不会启动执行。对应的 `taskActions` 能力字段为 `cancel`。
- 前置任务失败、取消或被阻塞时，依赖任务不会自动失败或重试；它保持 `blocked` 并显示各前置任务状态，用户可以继续处理前置任务或取消等待。
- 带方案的任务（`requirePlan`）创建时仍是 `draft`。确认方案时若依赖未满足，任务转为 `blocked`，方案已记录确认版本；前置任务全部完成后自动入队，按“实施已确认的方案 vN”执行该已确认版本。
- 依赖任务的创建不改变已有任务的指纹。任务提交幂等键的指纹会在排序去重后纳入 `dependsOn`；无依赖任务与升级前保持一致。
- 团队任务创建目前不能指定依赖；定时任务 API 的 `task` 字段沿用同一套 `TaskInput`，可携带 `dependsOn`，但 Web 定时任务表单没有提供该字段。
- 等待任务的前置任务完成后会发出 `task.dependencies_ready` 事件并进入队列（`run.queued`）；创建或确认方案时依赖未满足会发出 `task.dependency_blocked`；取消等待会发出 `task.cancelled`。

## API

创建任务或计划时在任务字段中加入 `dependsOn`：

```json
{
  "projectId": "项目 ID",
  "title": "实现接口",
  "description": "在已完成的认证模块上实现接口",
  "paths": ["src/api.ts"],
  "acceptance": "接口测试通过",
  "dependsOn": ["前置任务 ID"]
}
```

- `GET /api/v1/tasks/<任务ID>`：详情新增 `dependencies`、`dependencyBlocked`；`capabilities.cancel` 表示能否取消依赖等待。
- `GET /api/v1/overview`：任务列表新增 `dependency_blocked` 与 `child_task` 标志。`dependency_blocked` 只在任务因依赖未满足而阻塞时为真。
- `POST /api/v1/tasks/<任务ID>`：`command: "stop"` 可取消没有 Run 的依赖等待任务；已有 Run 的任务继续走原来的停止流程。

CLI：

```sh
pnpm --silent agentos:v2 run --project PROJECT_ID --title "实现接口" \
  --prompt "在已完成的认证模块上实现接口" --file src/api.ts \
  --depends-on TASK_ID
```

`--depends-on` 可以重复。`task show` 的返回详情包含依赖列表。

## Web 工作台

- 新建任务表单增加「前置任务」多选列表，列出同项目、非子任务、尚未验收的任务；也可以不选。
- 「我的工作」把依赖等待任务单独归入「等待前置任务」，徽标显示“等待前置任务”，并提示等待原因。
- 任务详情显示「前置任务」列表，可直接跳转到前置任务；等待中的任务提供「取消等待」按钮。
- 前置任务验收后，任务自动开始，页面通过事件流刷新。

## 数据

Schema 15 新增：

```sql
CREATE TABLE m2_task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id),
  FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
  FOREIGN KEY (depends_on_task_id, project_id) REFERENCES tasks(id, project_id)
) STRICT;
CREATE INDEX m2_task_dependencies_by_dependency
  ON m2_task_dependencies(depends_on_task_id, task_id);
```

复合外键保证任务和前置任务属于同一项目；`m2_task_dependencies` 表随 schema 14 的数据库自动升级创建。

## 验证

`test/task-dependencies.test.ts` 覆盖：

- 前置任务未验收时依赖任务阻塞且无 Run；验收后自动入队、完成并验收；
- 等待中取消不会启动执行；
- 重复依赖去重、不存在的依赖、跨项目依赖（并写入权限拒绝审计）、同幂等键重试；
- 带方案任务的方案确认在依赖未满足时阻塞，前置完成后按已确认方案入队。

全量测试 100 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build` 通过。浏览器自动化未在本次验证中对新增的前置任务多选、取消等待和详情列表做端到端复跑，仅完成了脚本语法检查。

## 当前限制

- 只支持“全部前置任务完成后才执行”，没有条件分支、审批节点或按结果分流。
- 依赖只能在创建任务时设置，不能修改、增删；没有依赖图可视化或环检测编辑界面（创建方式天然不成环）。
- 任务依赖不主动触发前置任务，也不会因为前置任务失败自动取消/失败；需要用户处理前置任务或取消等待。
- 团队任务、飞书话题续接和 Web 定时任务表单暂不暴露依赖字段。
