# Agent OS 2.0 · 创意收件箱与每日简报

状态：2027-01-01 实现；SQLite schema 21（创意收件箱 schema 19、简报计划与历史 schema 21）；自动测试与无头 Chrome 冒烟通过。

「创意与简报」页把灵感捕捉和日常复盘放在一起：灵感先以草稿保存，人工确认后才通过任务表单转为普通任务；每日简报只从真实任务、验收记录、失败和待决策状态生成，不把 CLI 成功退出当作已交付。

## 创意收件箱

### 模型

SQLite schema 19 新增 `m10_creative_inbox`：

```sql
CREATE TABLE m10_creative_inbox (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT REFERENCES projects(id),
  body TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('web')),
  state TEXT NOT NULL CHECK (state IN ('draft','converted')),
  converted_task_id TEXT REFERENCES tasks(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((state='converted' AND converted_task_id IS NOT NULL)
    OR (state='draft' AND converted_task_id IS NULL))
) STRICT;
CREATE INDEX m10_creative_inbox_by_state ON m10_creative_inbox(state, created_at DESC);
```

- 草稿：`state='draft'`，`converted_task_id` 必须为空；可选关联一个项目。
- 已转换：`state='converted'`，必须指向一个真实任务；转换后不可再次转换或编辑。
- 当前来源只有工作台 Web（`source='web'`）；未提供编辑、删除或归档草稿。
- 不自动创建任务、运行或代码修改；只有用户点击「转为任务」并提交任务表单后才创建任务。

### API

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/ideas?project=<UUID>` | 最近 200 条创意（可选项目过滤），含关联项目名与已转换任务的标题/状态 |
| `POST /api/v1/ideas` | 新建草稿：`{ body, projectId? }`；`body` 去除首尾空白后 1–4000 字 |
| `POST /api/v1/ideas/<UUID>/convert` | 把草稿转为任务；请求体与 `POST /api/v1/tasks` 的字段相同（`projectId`、`title`、`description`、`paths`、可选 `acceptance`、`runtimeId`、`agent`、`requireApproval`、`requirePlan`、`sessionId`、`dependsOn`） |

- 首次转换成功返回 201，并返回 `{ id: 任务ID, ideaId, alreadyConverted: false }`。
- 已转换的创意再次调用返回 200 与同一任务 ID（`alreadyConverted: true`），不会创建第二个任务。
- 草稿关联了项目时，转换请求必须使用同一项目，否则 422；未指定项目的草稿在首次转换时绑定到所选项目。
- 转换与任务创建在同一个 SQLite 事务内完成；任务入队使用幂等键 `idea:<创意ID>`。任务字段校验失败时事务回滚，草稿保持 `draft`。
- 成功后写入 `idea.converted` 事件；带项目的草稿创建时写入 `idea.created`。没有项目归属的草稿不写全局事件。

## 每日简报

`GET /api/v1/briefing?date=YYYY-MM-DD`（需要本机访问码或登录 Cookie；检查模式可读取）按需生成指定日期的结构化简报；`date` 省略时使用服务器本地时区的今天，非法日期或未知查询参数返回 422。

返回字段：

- `date`、`windowStart`、`windowEnd`、`generatedAt`。
- `completed`：窗口内收到 `task.completed` 且当前仍为 `completed` 的非只读子任务；包含项目名、标题、验收完成时间和最近成功 Run 的成果摘要。
- `awaitingAcceptance`：当前 `review_required` 的成果（复用成果查询，最多 40 条）。
- `failed`：当前 `failed` 的非只读子任务（最多 20 条，含最近 Run 错误）。
- `decisions`：复用决策中心第一页，含方案确认、写入审批和成果验收。
- `counts`：完成、待验收、失败、待决策、运行中、启动中、排队中、需要介入和创意草稿数量。
- `nextSteps`：按待决策、待验收、失败、阻塞和创意草稿生成的下一步文本。
- `markdown`：与结构化字段相同内容的 Markdown 简报，末尾含「下一步」。

口径：

- **只有已验收任务计入今日已交付**；`run.succeeded` / CLI 成功退出但尚待验收的 Run 不算完成，会出现在 `awaitingAcceptance`。
- 完成时间取 `task.completed` 事件发生时间；任务通过验收后不可返工，因此不会把已完成任务再次计入其他日期。
- 只读子任务（产品方案、审查）不计入任何列表或计数。
- `/api/v1/briefing` 仍是即时查询结果，不落库；需要保留快照时使用「保存当前」或每日自动生成。

### 简报计划与历史

SQLite schema 21 新增：

```sql
CREATE TABLE m12_briefing_schedule (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  time_of_day TEXT NOT NULL CHECK (time_of_day GLOB '[0-2][0-9]:[0-5][0-9]'),
  last_generated_date TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE m12_briefings (
  date TEXT PRIMARY KEY NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  generated_at INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
  content_json TEXT NOT NULL CHECK (json_valid(content_json))
) STRICT;
CREATE INDEX m12_briefings_by_generated ON m12_briefings(generated_at DESC);
```

- 工作台使用 Core 本机时区的 `HH:MM` 时间，默认 09:00，默认不启用。只有一个全局计划，不按用户或项目区分。
- Workbench 的每秒维护 tick 在已启用、当前时间已到或已过计划时间、且 `last_generated_date` 还不是今天时，生成当天简报并保存；同一天只自动生成一次。
- 如果 Core 在某天计划时间处于停止状态，不会补生成过去日期的简报；重启后若已经过了今天的时间，会在下一次 tick 生成今天的简报。
- `POST /api/v1/briefings` 可手动保存当前日期的实时简报；历史以日期为主键，同一天再次手动保存或之后的自动生成会覆盖该日快照。
- 历史列表最多返回最近 30 条；`GET /api/v1/briefings/<YYYY-MM-DD>` 返回保存的结构化内容、Markdown、生成时间和触发方式；不存在返回 404，非法日期返回 422。
- 计划接口：`GET /api/v1/briefing/schedule` 返回 `{enabled, timeOfDay, lastGeneratedDate}`；`POST /api/v1/briefing/schedule` 保存 `{enabled, timeOfDay}`，时间必须为 `HH:MM`。所有写入都需要所有者认证，检查模式禁止写入。
- 目前没有推送/外发：自动生成只写数据库和历史列表，不发送飞书、邮件或设备通知。

## 页面

侧栏「创意」页分开左右两栏：

- **创意收件箱**：项目下拉（未指定或已注册项目）、灵感文本框、保存草稿按钮；下方列出草稿正文、项目、状态、时间和操作。已转换草稿显示「查看任务」。
- **转为任务**：点击草稿的「转为任务」打开原有任务表单，标题预填正文第一行（最多 120 字），描述预填完整正文，若草稿绑定项目则预选该项目。用户补全文件、验收标准、执行器等字段并提交后调用创意转换接口；转换时会话继续使用统一任务表单的提交键。
- **每日简报**：顶部显示生成时间，计数卡片、今日已验收成果、待验收、失败任务、待决策和下一步列表。任务行进入真实任务详情，决策行进入决策详情；「刷新」「保存当前」「复制 Markdown」「下载」按钮复用当前简报。
- **自动生成与历史**：可勾选每日自动生成、选择时间并保存计划；下方列出历史简报（日期、自动/手动、生成时间和计数）。点击历史项查看快照，并可返回实时简报；保存当前后历史列表刷新。
- 页面在当前工作台事件刷新时同步重新读取创意和简报；离线时沿用全局离线快照策略，新建草稿等写操作由连接检查冻结。

## 验证

- `test/ideas.test.ts` 三项测试：
  1. 草稿保存不创建任务；列表按项目与状态正确返回；首次转换创建真实任务；重复转换返回同一任务、不新增执行；绑定项目的草稿不能转到其他项目。
2. 任务执行成功但未验收时 `completed` 仍为 0 且进入待验收；验收后才计入今日已交付并带成果摘要；待验收、失败、待决策、下一步和 Markdown 都来自真实记录；非法日期与未知参数返回 422。
3. 启用 00:00 的每日计划后 `tick()` 生成当天快照，同一天再次 tick 不重复；保存的自动快照可查询；手动保存同一天覆盖为 manual；非法历史日期返回 404/422；停用计划保留配置。
- 全量测试 106 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build`、`node --check app.js` 通过。
- 无头 Chrome 冒烟通过：打开「创意与简报」，简报显示真实已验收任务；在页面新建创意草稿，点击「转为任务」后表单预填标题和描述，提交后进入真实任务详情，返回后草稿显示「已转为任务」。另验证启用 00:00 每日计划、生成历史自动快照、点击历史项显示历史视图、返回实时简报和手动保存；未捕获脚本异常。

## 当前限制

- 每日简报支持按计划自动生成和最多 30 条历史快照，但仍不支持推送、邮件/飞书发送、已读状态或历史搜索/导出全部；自动生成只保存，不通知。
- 日期和时间使用 Core 所在机器的本地时区；不提供按用户时区选择。只有一个全局计划；错过的时间不补生成历史日期。
- `completed` 仅代表指定日期内已验收的成果；`awaitingAcceptance`、`failed`、`decisions` 是当前待办状态，不是严格限于该日期的历史状态。
- 待验收复用成果接口第一页（最多 40 条），失败最多 20 条，待决策为决策中心第一页；没有跨页全量简报。
- 历史以日期为主键；同一天手动保存或自动生成会覆盖旧快照，不保留同日多版本。
- 简报是 Core 的结构化/文本报告，不调用模型重新总结；成果摘要来自最近成功 Run 的证据。
- 创意只有 Web 来源，没有附件、编辑、删除、优先级、标签或自动分类；不会自动转为任务。
- 未验证手机端、屏幕阅读器、多浏览器，以及真实多时区环境。
