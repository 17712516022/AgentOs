# Agent OS 2.0 · 设备网关（第一版）

状态：2027-01-01 实现；SQLite schema 20；自动测试与无头 Chrome 冒烟通过。

设备网关第一版先把配对、所有者确认、设备凭证和安全的状态快照做完整，作为 StackChan、遥控器和其他硬件接入 Core 的基础。**真实硬件固件、语音、动作、按键输入、WSS 和局域网远程入口尚未实现**；本版本设备接口只接受本机回环地址。

## 数据模型

SQLite schema 20 新增两张表：

```sql
CREATE TABLE m11_device_pairing_codes (
  code_hash TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;

CREATE TABLE m11_devices (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stackchan','remote','simulator')),
  firmware TEXT NOT NULL,
  capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
  state TEXT NOT NULL CHECK (state IN ('pending','confirmed','active','revoked')),
  claim_hash TEXT,
  token_hash TEXT,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  claimed_at INTEGER,
  last_seen_at INTEGER,
  revoked_at INTEGER
) STRICT;
CREATE INDEX m11_devices_by_state ON m11_devices(state, created_at DESC);
CREATE UNIQUE INDEX m11_devices_by_token ON m11_devices(token_hash) WHERE token_hash IS NOT NULL;
```

- 配对码和设备凭证都不在数据库中保存明文，只保存 SHA-256 摘要；`claim_secret` 同样只保存摘要。
- 设备状态机：`pending`（等待工作台确认）→ `confirmed`（等待设备领取凭证）→ `active`（凭证已领取）→ `revoked`。
- 配对码 10 位十六进制、60–900 秒有效（工作台默认 5 分钟）、只能使用一次；创建设备新配对码时会清理过期或已使用的旧码。
- 撤销设备会清空 `token_hash` 和 `claim_hash`，旧凭证立即不能读取状态；撤销记录保留供审计查看。
- 当前支持 `stackchan`、`remote`、`simulator` 三种设备类型；仅有名字、固件版本和自由文本 capability 数组，不执行设备代码。

## 配对流程

1. 所有者在本机工作台「设备」页生成配对码。
2. 设备调用 `POST /api/v1/device/pair`，提交配对码、设备名、类型、固件版本和可选能力列表。成功返回 `{ deviceId, claimSecret, state: 'pending' }`；配对码立即消费，第二次使用返回 409。
3. 所有者在工作台确认或撤销待确认设备。确认需要所有者认证；`confirm` 只把 `pending` 推进到 `confirmed`。
4. 设备调用 `POST /api/v1/device/claim`，提交 `{ deviceId, claimSecret }`。工作台确认前返回 409，领取信息错误返回 403；成功后设备状态变为 `active`，一次性返回设备凭证 `token`，`claimHash` 被清空，再次领取返回 409。
5. 设备用 `Authorization: Bearer <device token>` 调用 `GET /api/v1/device/state`。服务端更新最后心跳时间；凭证无效、已撤销或缺失返回 401。
6. 所有者在工作台撤销设备后，设备凭证立即失效，但设备名称、类型、固件、能力、创建/确认/最后在线/撤销时间保留。

## API

| 方法与路径 | 认证 | 说明 |
|---|---|---|
| `POST /api/v1/device-pairing-codes` | 所有者 | 可选 `{ ttlSeconds: 60..900 }`，默认 300；返回 `{ code, expiresAt }`；检查模式禁止写入 |
| `GET /api/v1/devices` | 所有者 | 返回设备列表，不含凭证、领取秘密或摘要；含 `online` |
| `POST /api/v1/devices/<UUID>` | 所有者 | `{ command: 'confirm' \| 'revoke' }`；confirm 幂等确认，revoke 对任何未撤销状态生效 |
| `POST /api/v1/device/pair` | 配对码 | 提交 `{ code, name, kind, firmware, capabilities? }`；返回设备 ID 与一次性领取秘密 |
| `POST /api/v1/device/claim` | 领取秘密 | 提交 `{ deviceId, claimSecret }`；返回设备凭证，只返回一次 |
| `GET /api/v1/device/state?project=<UUID>` | 设备凭证 | 返回真实状态快照；可选按项目过滤 `selectedProjectId` |

- 设备公开端点没有所有者 Cookie/Bearer 依赖，但服务端检查 TCP 对端必须为 `127.0.0.1`、`::1` 或 `::ffff:127.0.0.1`；其它地址直接 403。
- 设备 token、claim secret 和配对码不放在 URL 中；设备 token 只放在 Authorization 头。
- `GET /api/v1/device/state` 的 `project` 过滤只用于标记 `selectedProjectId`，快照始终返回所有活跃项目的计数。
- 当前设备接口只有本机 HTTP，不启用 TLS/WSS 或独立设备端口；Core 仍只监听回环地址，真实局域网硬件不可达。

## 状态快照

```json
{
  "generatedAt": 0,
  "device": { "id": "…", "name": "遥控器", "kind": "remote", "firmware": "1.0.0" },
  "projects": [{ "id": "…", "name": "项目", "running": 1, "queued": 0, "reviewRequired": 1,
    "blocked": 0, "waitingApproval": 0 }],
  "totals": { "running": 1, "queued": 0, "reviewRequired": 1, "blocked": 0, "waitingApproval": 0 },
  "selectedProjectId": null,
  "heartbeatSeconds": 15,
  "staleAfterSeconds": 45
}
```

- 只统计活跃项目中的非只读子任务；方案和审查子任务不计入。
- `running` 含 `running`/`starting` 任务；`reviewRequired`、`queued`、`blocked`、`waitingApproval` 分别对应任务状态。
- 每次成功取得快照都更新设备的 `last_seen_at`，列表中的 `online` 表示设备在最近 45 秒内至少成功取过一次快照。
- 快照只读，不提供任务提交、审批、语音或设备命令下发。

## 工作台页面

侧栏新增「设备」页：

- 左侧「设备网关」：说明当前能力边界，生成并显示配对码及其到期时间。
- 右侧「已配对设备」：设备名称、状态、类型、固件、能力、创建时间、最后在线状态；等待确认的设备有「确认设备」和「撤销」，已确认或已启用的设备可「撤销」。
- 在线状态来自 `lastSeenAt`（45 秒窗口）；确认/启用/撤销后页面刷新列表。
- 目前没有内置设备模拟器或真实设备客户端；配对和状态读取通过 HTTP 接口由设备/测试客户端完成。

## 验证

- `test/devices.test.ts`：覆盖无效配对码、一次性消费、配对不返回所有者凭证、列表不暴露秘密、确认前拒绝领取、错误领取秘密 403、凭证只返回一次、未认证/无效凭证状态读取 401、状态快照真实任务计数、活跃设备在线标记、撤销后凭证立即失效。
- 全量测试 106 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build`、`node --check app.js` 通过。
- 无头 Chrome 冒烟通过：在设备页生成配对码，设备模拟请求提交后页面显示等待确认；点击确认后状态变为已确认；设备领取凭证后页面显示已启用和在线；点击撤销后显示已撤销；未捕获脚本异常。

## 当前限制

- 没有真实 StackChan / 遥控器固件、设备 SDK、蓝牙/ESP-NOW/WSS 传输、语音 STT/TTS、动作表情、屏幕 UI、按键/摇杆输入或设备命令队列。
- 设备接口只允许回环地址；没有局域网/公网认证入口、TLS 终止、独立设备端口、速率限制、配对尝试锁定或多设备策略。
- 没有设备事件/通知发送、离线提醒重放策略、OTA、凭证轮换或设备分组。
- 设备状态只是任务计数快照，不含项目列表选择写入、任务草稿、确认动作或完整事件游标订阅。
- `simulator` 只是设备类型枚举值，本次没有内置模拟器；未进行实机 H0–H6 验证。
