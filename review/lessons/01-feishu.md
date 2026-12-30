# 01 · 从飞书事件提取文本并回复

[课程讲义](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/d5282013e7867ae536cd29ce8e07888d0ee7ff0d/docs/lesson-01.md#L135) · [参考函数和四个用例](../references/01.md)

学员负责 `parseTextMessage` 与 `buildReply`。长连接、发送、当前进程去重和超长回复处理由模板提供。

- 只处理发送者为 user、类型为 text 的消息。消息 ID 必须是非空白字符串。content 必须是字符串，解析为对象后 text 也必须是字符串。去除首尾空白，保留原消息 ID。残缺输入、坏 JSON、空白或图片返回 null，不能中断后续消息。
- 普通文本返回「收到：」加去空白后的文本。仅精确匹配 /help 才显示帮助，空白不回复。
- 比较 ` /help `、`/help me` 和全空白。再把错误事件后接一条有效事件，追踪有效消息是否仍能被消费。
- 查看默认运行入口选择的函数。能运行参考演示、基础测试全过，均不能证明两个练习已完成。
