# Agent OS 2.0 设计文档集

> 版本：2.0 Draft 1.0 · 2026-12-01 · 状态：待评审，非已实现能力

**One Human. An Entire AI Team.**

Agent OS 2.0 将现有飞书驱动的远程 CLI Agent 工作台演进为本地优先的个人 AI 操作系统。以项目、任务、会话和成果为核心，统一管理 AI 团队，并让软件和物理设备共享真实的工作状态。

## 阅读顺序

| 文件 | 用途 |
|---|---|
| [01-PRD.md](01-PRD.md) | 产品目标、用户旅程、功能范围、验收标准 |
| [02-Architecture.md](02-Architecture.md) | 总体架构、模块边界、运行时、调度、部署与安全 |
| [03-Data-Design.md](03-Data-Design.md) | 数据模型、关系、约束、事务、持久化与迁移 |
| [04-API-Event-Protocol.md](04-API-Event-Protocol.md) | REST、WebSocket、CLI、事件和通知契约 |
| [05-Plugin-SDK.md](05-Plugin-SDK.md) | Runtime、Channel、Notification、Device 适配器 |
| [06-UX-Design.md](06-UX-Design.md) | 信息架构、工作台、会话、灵动岛、3D 办公室 |
| [07-Hardware-Design.md](07-Hardware-Design.md) | StackChan-R、语音交互、遥控器、设备协议 |
| [08-Migration-Roadmap.md](08-Migration-Roadmap.md) | 现有版本迁移、里程碑、测试矩阵、发布门槛 |
| [09-ADR.md](09-ADR.md) | 架构决策记录与待验证事项 |

## 文档约定

- P0：2.0 Core 必需；P1：完整 2.0 产品体验；P2：后续扩展。各阶段可以独立发布，P0 不依赖硬件。
- MUST 表示不可违反的设计约束；SHOULD 表示推荐实现；MAY 表示可选增强。所有 API、数据表和接口均为建议契约，需实现与测试。
- `Task` 是工作目标，`TaskRun` 是执行尝试，`Session` 是对话上下文，`Agent` 是角色定义，`Runtime` 是执行引擎；不得混用。
- 默认单机、单所有者，允许授权成员访问特定项目；不承诺公网多租户或分布式高可用。

## 设计依据与边界

当前基线：[Agent OS 仓库](https://cnb.cool/jaguarliu.cool/agent-os)，main README 可见提交 `7474677b`，2026-12-01 核对。现有能力来自 README，而非构建测试或逐行源码审计。此前讨论中的项目配置、软件表现层、StackChan-R、统一通知渠道均为需求输入。技术选型和 API 均为新方案，不代表当前已有实现。

当前版本的重点保留项：Codex / Claude Code、原生会话恢复、角色与 Skills、团队派发、产品澄清与确认、审批、定时任务、飞书命令和兼容 API。现有文档明确指出默认绕过沙箱、权限白名单不足、JSON 并发限制、协作去重及审批恢复不足等问题；新版本须修复后才能开放额外入口。

待验证：实际配置 JSON 结构与完整数据样本、CLI 版本能力矩阵、飞书原生会话映射细节、StackChan-R 原厂/社区固件与主动音频推送、Mac 锁屏及睡眠行为。任何未验证能力不得作为已交付宣传。

## 实施入口

实施计划见 [10-Implementation-and-Acceptance.md](10-Implementation-and-Acceptance.md)。当前接口及验收状态见 [15-M4-Channels-and-API.md](15-M4-Channels-and-API.md)，发布准备进度见 [16-M5-Core-Release-Progress.md](16-M5-Core-Release-Progress.md)，Windows 运行说明见 [18-Windows-Support.md](18-Windows-Support.md)，任务依赖见 [19-Task-Dependencies.md](19-Task-Dependencies.md)，长期记忆见 [20-Long-Term-Memory.md](20-Long-Term-Memory.md)，MCP 工具见 [21-MCP-Tools.md](21-MCP-Tools.md)，成果中心见 [22-Outcome-Center.md](22-Outcome-Center.md)，工作流见 [23-Workflow-Studio.md](23-Workflow-Studio.md)，桌面与移动端见 [24-PWA-Desktop-Mobile.md](24-PWA-Desktop-Mobile.md)，数字办公室见 [25-Digital-Office.md](25-Digital-Office.md)，创意与简报见 [26-Creative-Inbox-and-Briefing.md](26-Creative-Inbox-and-Briefing.md)，设备网关见 [27-Device-Gateway.md](27-Device-Gateway.md)，工作台界面见 [28-Command-Center-UI.md](28-Command-Center-UI.md)。

先读 01、02、03、08，冻结 P0 范围；在仓库建立基线测试和迁移样本，再逐步提交。不要为重构一次性移动所有目录，也不要在迁移前删除原始 JSON。所有新增代码与示例均应纳入原仓库许可证及第三方许可审查。
