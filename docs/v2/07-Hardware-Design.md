# Agent OS 2.0 软硬件交互设计

状态：P1 方案，需实机验证 | 初期只采购 StackChan-R 套装

## 1. 产品定位与硬件分工

StackChan 是团队的桌面管家，负责对话、主动汇报、表情和动作；遥控器是实体指挥入口，负责选择、快速命令、状态提示。现有 MacBook Pro 承担 Core、语音处理、Agent 执行与持久化。其他硬件（控制台、墨水屏、灯光）不是必要项，优先以软件实现等价功能。

参考：[M5Stack StackChan](https://github.com/m5stack/StackChan)、[StackChan BSP](https://github.com/m5stack/StackChan-BSP)、[StickC-Plus 文档](https://docs.m5stack.com/zh_CN/core/StickC-Plus)、[小智 AI](https://github.com/78/xiaozhi-esp32)。这些是候选开发资料；具体版本、许可、配套遥控器型号和固件能力必须实机核对。此前讨论基于配套 M5StickC-Plus/摇杆组合：具备麦克风、屏幕、按键及蜂鸣器，但不以人声播报为目标。原厂语音调度 Codex、主动播报及以下映射均非已具备功能。

## 2. 交互与优先级

| 设备 | 首版必须 | 后续增强 |
|---|---|---|
| StackChan | 连接、问候、项目查询、语音任务草稿、状态表情、主动完成/待验收提醒 | 自然语言多轮、头部动作、每日简报、可选视觉 |
| Remote | 项目/任务选择、确认键、屏幕状态、蜂鸣器、返回键 | 按住说话、快捷工作流、低功耗重连、体感 |
| Mac | Gateway、身份、STT/TTS、意图、事件订阅、审批 UI | 多设备策略、外出模式 |

遥控器不必支持双向语音。首版可保留遥控器原有机器人控制功能或通过模式切换兼容，取决于固件验证。不要将两台设备当作两个独立 Agent；它们访问同一个 Core。

## 3. 设备拓扑与连接

```
StackChan ── Wi-Fi / authenticated WS ─┐
                                      ├── Device Gateway ── Agent OS Core
Remote    ── Wi-Fi / authenticated WS ─┘         │
                                                 ├── STT / TTS provider
                                                 └── event / notification router
```

先选择能实现双向音频及主动输出的 StackChan 固件基础（原厂/小智兼容或社区固件），不直接混合多套固件。仅遥控器原有 ESP-NOW 控制能力不足以保证独立联网音频；建议 Wi-Fi 直连 Gateway，ESP-NOW 作为保留模式，若共享无线信道有冲突需实测。设备无本地 CLI、无模型 Key、无任意 shell 权限。默认本地服务只监听回环；独立设备端口按配对启用，建议 TLS/WSS 或受控隔离网络+应用层认证，禁止明文传输凭证和公网裸露。

## 4. 配对和协议

在工作台创建一次性配对码（短有效期），设备提交设备类型、固件版本及能力；用户在可信 UI 确认后签发唯一设备凭证。凭证可撤销/轮换，服务器校验 deviceId 与 scope；设备序列号不是认证凭证。按设备能力协商协议版本与音频格式。心跳建议 15 秒，连续 3 次未收到标记离线（实际功耗测试调整）。重连指数退避，先请求状态快照再订阅事件。

文本控制信封：

```json
{"v":1,"id":"cmd_001","type":"device.display","deviceId":"remote_01","seq":11,"expiresAt":"2026-12-01T01:32:00Z","payload":{"project":"Wondera","running":2,"review":1,"approval":0}}
```

| 方向 | 消息 | 描述 |
|---|---|---|
| D→S | hello / heartbeat | 能力、版本、最后游标、健康 |
| D→S | input.button / input.joystick | 按键边沿、去抖后的操作、当前选择 |
| D→S | voice.start / voice.end | streamId、codec、采样率、结束原因 |
| D→S | input.confirm | 确认指定 draftId 与版本，非高危审批 |
| S→D | state.snapshot | 项目列表、选中项目、任务计数、stale 标记 |
| S→D | device.display | 短文字、状态和可选项 |
| S→D | robot.expression / robot.motion | 白名单动作与安全幅度 |
| S→D | audio.play | streamId/格式、优先级、TTL |
| S→D | remote.beep | 预设提示类型、持续时间上限 |
| D→S | ack / playback.ended | 命令接受/失败；支持时反馈播放结束 |

命令 ID 幂等、过期拒绝、消息大小限制；按钮重复事件不创建重复任务。离线时不得自动缓存并事后执行旧语音指令；可以保存草稿并要求重新确认。设备命令失败只影响反馈。安全高危审批始终回到工作台/可信认证渠道。

## 5. 音频链路

```mermaid
sequenceDiagram
  participant D as Robot / Remote
  participant G as Device Gateway
  participant V as Voice Service
  participant C as Agent OS
  D->>G: voice.start + binary frames + voice.end
  G->>V: STT
  V->>C: transcript / intent (untrusted)
  C-->>D: project + task draft summary
  D->>C: confirm draftId/version
  C-->>D: task ID / queued
  C-->>G: run.succeeded / task.review_required
  G->>V: TTS safe summary
  V-->>D: audio stream (robot only)
```

机器人采用已验证固件音频协议；遥控器 PTT 录音实验可使用 16kHz mono PCM16，单声道约 32KB/s，20ms 帧约 640B；按块发送，不缓存完整长音频。初始单次录音上限 30s、断线即终止，按实际内存/带宽调整，压缩格式由能力协商。避免机器人自身播报被当作用户命令：播放时暂停识别或实施经过验证的回声消除；强制明确确认执行。STT 候选 Whisper/FunASR，TTS 候选 macOS 本地合成/Kokoro 或经用户选择的云供应商；中文质量、延迟及硬件兼容均需验证。默认不保存原始录音，用户可选择保存短期调试样本。文本识别和模型意图均属不可信输入，不直接生成 shell。

## 6. 遥控器 UI 与按键映射

小屏使用紧凑 2–3 行列表和高对比图标，避免完整日志/长文本；显示设备连接、项目简称、活跃/待验收/审批计数。建议首页 `Wondera / RUN 2 / REVIEW 1`。摇杆上下切换项目/任务，左右切换页面；A 短按选择/确认草稿、长按录音，B 短按返回、长按打开停止任务确认页（不能一触取消）。具体 A/B 和摇杆硬件事件需按原厂板型确认。蜂鸣模式：短声收到、双短声完成/待验收、低频异常；可静音，不模拟人声。不把高危审批映射成单键。

## 7. StackChan 行为与通知策略

待命时轻微眨眼；听到指令时倾听；有活跃 Run 时用克制的工作表情；run.succeeded 说“执行结束，等待验收”；task.completed 才说“已验收完成”；失败说“任务遇到问题，请查看详情”。同一事件只播报一次（尽力去重），短时间多个完成事件可合并。审批请求只播报任务/风险概要，不读凭证、源码和完整私人消息；免打扰时仅保留屏幕提示或路由到用户选择的渠道。设备重连不得播放已过期的历史审批提醒。动作限幅限时，遵循厂商舵机约束。

## 8. 实机验证计划（硬件开发前置门槛）

H0 原厂体验与备份：确认 K151-R 实际型号、固件、恢复工具、许可；保留原固件恢复路径。H1 单设备握手：配对、断线、撤销、能力。H2 遥控器输入：按钮/摇杆、屏幕、功耗、麦克风采样及 Wi-Fi；验证固件替换是否失去 ESP-NOW。H3 机器人主动音频：不用用户先说话，Core 推送短句并收到播放结果；验证空闲/播放冲突及中文 TTS。H4 闭环：硬件录入草稿→确认→Codex Run→事件→机器人/遥控器反馈。H5 异常：网络断开、Mac 睡眠、任务失败、重复按键、审批过期、设备掉电。H6 体验：连续运行、长短指令、通知聚合、噪音、低功耗、动作安全。若 H3 不成立，先使用工作台/飞书通知，并单独研究固件主动播报，不阻塞 Core 发布。
