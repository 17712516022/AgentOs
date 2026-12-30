# 04 · 本轮参考资料选择与预算

[课程讲义](https://cnb.cool/jaguarliu.cool/agent-os/-/blob/0dffd7c161fee62ef18789303ff7554ef464665a/docs/lesson-04.md#L13) · [参考函数和六个用例](../references/04.md)

学员负责 `selectContext` 和 `packContext`。配置校验、渲染与码点计量接口由模板提供。

- 所有项目约定均为候选，摘要仅在主题精确命中时入选。项目在前，同类保持原顺序，输入不变。未知主题只留项目。无关摘要不会进入 dropped。
- 任务不能全空白，预算必须为正安全整数。以最终渲染文本的 Unicode 码点数计费，包括 JSON 封装、引号和转义。不得将其当作精确的模型 token 数。
- 设任务加空资料封装为 N。预算 N−1 拒绝，N 完整保留任务且没有资料。设加入一个块后为 M，M−1 丢弃该块，M 和 M+1 均保留。对照 emoji、引号和换行。
- 候选逐个整块尝试，大块放不下要记录 dropped 并继续尝试小块。项目约定同样可以因超预算丢弃。检查最终 prompt、included、dropped 三者一致。此处筛选本轮资料，不代表原生历史也已被清除。
