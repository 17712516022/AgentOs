# Agent OS 2.0 · 成果中心

状态：2026-12-31 实现；SQLite schema 17；自动测试通过。

成果中心把分散在各项目、各任务里的可交付结果集中起来。它不复制 Run 的差异数据，而是读取每个任务最近一次成功 Run 的现有证据，展示改了什么、检查结果如何，并让用户从同一页面进入差异、补丁、验收和归档流程。

## 收录范围与界面

- 收纳 `review_required`（待验收）和 `completed`（已验收）任务中，最近一次 Run 成功且存在证据的成果。
- 不收录产品方案、审查等只读子任务，也不收录排队、失败、无证据的 Run。
- 每页 40 条；默认筛选为“全部未归档”，可以按项目，或按待验收、已验收、已归档筛选。
- 每个条目显示标题、状态、项目、执行器、结束时间、成果摘要、改动文件数，以及检查通过/失败/未验证数量。
- 点击成果后，右侧任务详情展示完整差异、文件明细、检查证据、审批和事件，并保留“下载补丁”“接受成果”“退回并继续”等原有操作。
- 已验收成果的详情显示“归档成果”或“取消归档”按钮；待验收成果在验收前不能归档。

## API

### `GET /api/v1/outcomes`

需要本机访问码或登录 Cookie；恢复副本检查模式可以读取。

| 参数 | 说明 |
|---|---|
| `project` | 可选项目 UUID |
| `state` | 可选 `review_required` 或 `completed` |
| `archived` | 可选 `true` / `false`，分别只看已归档或只看未归档 |
| `offset` | 可选非负整数，默认 0；每页 40 条 |

返回 `{ items, nextOffset }`，`nextOffset` 在没有下一页时为 `null`。所有查询参数都会校验，未知参数返回 422。

每个条目包含：

```json
{
  "id": "任务 ID",
  "projectId": "项目 ID",
  "projectName": "项目名称",
  "title": "任务标题",
  "state": "review_required | completed",
  "version": 3,
  "createdAt": 0,
  "runId": "最近一次成功 Run 的 ID",
  "attemptNo": 1,
  "endedAt": 0,
  "archivedAt": null,
  "summary": "Run 的成果摘要",
  "files": ["src/example.ts"],
  "checks": [{ "name": "Git 差异格式检查", "status": "passed", "detail": "…" }],
  "runtime": { "id": "claude", "label": "Claude Code", "model": "…" }
}
```

`version` 是任务版本，归档或取消归档后会递增；它与任务详情、接受和返工使用同一个乐观并发校验。

### 归档与取消归档

复用 `POST /api/v1/tasks/<任务ID>`：

```json
{ "command": "archive", "version": 3 }
```

```json
{ "command": "unarchive", "version": 4 }
```

- 只有已经验收且不是只读子任务的成果可以归档；待验收任务返回 409。
- 归档或取消归档成功会递增任务版本并分别写入 `task.archived` / `task.unarchived` 事件；版本过期返回 409。
- 归档是软标记，不删除任务、Run、差异、补丁、记忆或依赖关系。归档任务不再出现在 `/api/v1/overview` 的任务历史的默认列表中；任务详情、`/api/v1/outcomes?archived=true` 仍可读取。
- 归档不改变 `completed` 状态，因此前置任务的功能语义不受影响。取消归档后任务重新出现在“我的工作”历史中。
- 恢复副本检查模式不允许写入归档命令。

## 数据

SQLite schema 17 增加：

```sql
CREATE TABLE m8_outcome_archives (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  archived_at INTEGER NOT NULL
) STRICT;
```

没有新增成果内容表：成果列表实时派生自 `tasks`、`task_runs`、`m2_runs` 和 `artifacts`。这样已接受成果的差异、检查与审计证据仍然只有一份真相，也不会因为归档而丢失。

备份和恢复会随数据库包含归档标记。

## 限制

- 每个任务只展示最近一次成功 Run 的成果；历史 Run 的差异仍在任务详情中，但不会作为独立成果条目列出。
- 只汇总代码差异和现有检查证据，不支持 PR 链接、附件归档、跨 Run 合并、下载单个改动文件或硬删除。
- 归档是可见性软标记，不会清理磁盘或释放空间。
- 成果数量分页为固定 40 条；暂不支持按关键词搜索或排序方式切换。

## 验证

- `test/outcomes.test.ts`：覆盖待验收/已验收筛选、摘要与文件证据、执行器信息、跨项目隔离、验收前拒绝归档、归档/取消归档的版本与事件语义、归档后从概览任务历史隐藏、旧版本冲突和无效查询参数 422。
- 全量测试 106 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build` 与前端脚本语法检查通过。
- 成果中心界面尚未做浏览器端到端复跑，只完成了静态脚本语法检查与接口测试。
