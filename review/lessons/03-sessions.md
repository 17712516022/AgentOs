# 03 · 把业务地址映射到原生会话

[课程讲义](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/d286de7b8c383ca303e9e6b9562f9c57962257dc/docs/lesson-03.md#L37) · [参考函数和六个用例](../references/03.md)

学员负责 `conversationKey` 与 `planSession`。存储、执行、地址类型检查与原生恢复由模板提供。

- workspace、appId、provider、model、chatId、userId、messageId 任一空白返回 null。私聊主题固定为 direct。群聊优先取非空 rootId，其次 threadId，最后回退 messageId。不要把每条私聊分成新会话。
- 模板契约要求用 JSON 数组依次编码 workspace、appId、provider、model、chatType、chatId、userId、topic，避免值本身含分隔符造成碰撞。同群同话题，A 的追问复用自己的会话，B 必须得到独立会话。
- 无记录 start，有记录 resume 指定 ID，new 无条件返回 reset。不得修改传入记录。重置只清当前关联，下条消息重新开始。保留其他会话与历史文件是正确行为。
- 集成层在任务运行中拒绝 /new。若独立实现允许中途重置，再检查旧任务迟到是否会覆盖新 ID。教师模板中收到原生会话 ID 后即使本轮失败也保留关联，原生历史丢失时不自动重跑。
