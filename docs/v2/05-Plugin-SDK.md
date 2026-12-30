# Agent OS 2.0 插件与适配器设计

状态：拟定 TypeScript 契约 | SDK v1

## 1. 设计目标

Core 不绑定飞书、不绑定某 CLI、不绑定某硬件。插件的生命周期、配置、健康状态和能力统一管理。一个插件可同时实现多个适配器角色，例如飞书提供 Channel/Notification，StackChan 提供 Channel/Device。第一版内置可信插件静态注册；第三方动态加载、独立进程隔离及市场为 P2，不能把普通 npm 插件误认为安全沙箱。

## 2. 通用清单与生命周期

```typescript
interface PluginManifest {
  id: string;
  version: string;
  sdkRange: string;
  kinds: ('runtime' | 'channel' | 'notification' | 'device')[];
  capabilities: string[];
  permissions: string[];
  configSchema: Record<string, unknown>;
}
interface PluginContext {
  logger: SafeLogger;
  secrets: ScopedSecretProvider;
  commands: AuthorizedCommandPort;
  events: FilteredEventPort;
}
interface Plugin {
  manifest: PluginManifest;
  init(ctx: PluginContext, config: unknown): Promise<void>;
  start(): Promise<void>;
  health(): Promise<{ status: 'ready' | 'degraded' | 'offline'; reason?: string }>;
  stop(): Promise<void>;
}
```

以上端口是设计占位类型，不是可直接编译的 SDK。实现时发布类型包、JSON Schema 和测试 fixture。生命周期 `registered → initializing → ready/degraded → stopping → disabled`；初始化失败记录错误，Core 仍可启动。配置变更先校验，再停止旧实例、启动新实例；失败回退。禁用 Runtime 时不接受新 Run，正在执行的任务允许自然结束或经明确确认取消。

## 3. Runtime Adapter

```typescript
interface RuntimeCapabilities {
  resume: boolean; compact: boolean; steer: boolean;
  structuredEvents: boolean; nativeApproval: boolean;
  sandboxModes: string[];
}
interface RuntimeAdapter {
  probe(): Promise<{ version: string; capabilities: RuntimeCapabilities }>;
  execute(input: RunRequest, signal: AbortSignal): AsyncIterable<RuntimeEvent>;
  listNativeSessions?(scope: WorkspaceScope): Promise<NativeSessionRef[]>;
  interrupt?(handle: RunHandle): Promise<void>;
  steer?(handle: RunHandle, message: string): Promise<void>;
  compact?(session: NativeSessionRef, scope: WorkspaceScope): Promise<void>;
}
```

RunRequest 来自 Core，包含 actor、授权 workspace、固定 agent/runtime 配置、原生 Session 引用及 run-scoped MCP 凭证。RuntimeEvent 统一为 started、session_ref、message_delta、tool_started、tool_completed、approval_requested、usage、artifact、terminal；每个 Run 只接受一个有效终态，异常结束由 supervisor 生成失败/中断。不能将任意 stdout 当可信任务结果。原生审批请求需携带可验证操作对象；无能力时拒绝相应操作或降级为受控模式。Codex 与 Claude Code 分别维护版本能力矩阵和录制回放样本。

## 4. Channel Adapter

```typescript
interface InboundMessage {
  externalMessageId: string;
  channelInstanceId: string;
  externalSubject: string;
  conversationRef: string;
  threadRef?: string;
  agentRef?: string;
  content: ContentPart[];
  receivedAt: number;
}
interface ChannelAdapter {
  capabilities(): { threads: boolean; cards: boolean; edits: boolean; files: boolean; audio: boolean };
  start(onMessage: (message: InboundMessage) => Promise<void>): Promise<void>;
  send(message: OutboundMessage): Promise<DeliveryReceipt>;
  stop(): Promise<void>;
}
```

Adapter 验证来源、签名/连接，提取外部身份与线程；Core 负责绑定内部 actor/session/project。不要接受渠道消息文本自称管理员。消息入 inbox 持久化并去重后再确认接收；不支持卡片的渠道使用文本摘要与经过认证的工作台链接，审批不降级成“回复 yes 即批准”。附件先做配额、类型与路径校验，禁止执行附件。

飞书兼容：保留多 Bot、话题、卡片更新、文档评论及命令；`teamLeader` 转为项目/默认团队配置，机器人身份与 Agent ID 解耦；原先通过实际 @Bot 的协作改为内部派发，飞书仅呈现对应状态。产品文档默认本地，飞书文档仅在插件配置成功时启用。原有线程绑定键以实际旧数据核对。

## 5. Notification Adapter

```typescript
interface NotificationAdapter {
  deliver(input: {
    deliveryId: string; recipient: string; title: string;
    body: string; priority: 'low' | 'normal' | 'urgent';
    deepLink?: string; expiresAt?: number;
  }): Promise<{ remoteId?: string; accepted: boolean }>;
}
```

Adapter 不创建 Task、不直接修改状态，只接受 Router 已授权的结构化摘要。区分服务端接受、实际送达、设备已播放（仅支持相应回执时）。重试依据错误分类：429/网络超时可退避，认证失败/无效目标需人工处理，过期不送达。外部渠道不具备幂等时可能重复通知。Webhook URL 需防 SSRF，私网目标仅显式允许，签名使用 secret provider。

## 6. Device Adapter

```typescript
interface DeviceAdapter {
  connect(device: PairedDevice): Promise<void>;
  send(command: DeviceCommand): Promise<DeviceAck>;
  onEvent(handler: (event: DeviceEvent) => Promise<void>): void;
  disconnect(): Promise<void>;
}
```

能力包括 audio.input、audio.output、display、expression、motion、joystick、button、buzzer、camera、rgb；只下发设备声明且服务器允许的能力。设备凭证与 Runtime 执行权限分离；默认仅查询和创建待确认草稿，不具有批准高危操作、任意 shell 或任意文件访问权。设备协议见 07。

## 7. 插件优先级与验证

| 插件 | 优先级 | 验证 |
|---|---|---|
| Codex / Claude Code | P0 | 结构化输出、resume、取消、审批、安全模式 |
| 飞书 | P0 | 原功能回归、断开不影响 Core、线程绑定、去重 |
| Local notification / Webhook | P0 | 路由、失败重试、权限及敏感摘要 |
| StackChan / Remote | P1 | 配对、音频、主动播报、断线、按键去重 |
| Telegram / 企业微信 / 钉钉等 | P2 | 平台权限、互动能力、速率、身份映射逐项验证 |

测试 SDK 必须提供 fake runtime/channel/device 与确定性时钟，注入超时、重复事件、插件崩溃、版本不兼容和断线。任何插件禁用后 Core 的 API 和调度仍应通过测试。插件配置中只保存凭证引用，不回显 secret。
