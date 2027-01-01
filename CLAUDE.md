# agent-os

把飞书变成 AI 编程 CLI（Claude Code / Codex）的指挥台。
一个话题 = 一个任务；bot 之间可互相 @ 协作；cron 定时巡检。

## 运行

pnpm dev（tsx watch）/ pnpm start / pnpm build

## 约定

- ESM only，Node 22.16+，pnpm
- 凭证只放 .env（已 gitignore），绝不硬编码、绝不提交

## 错题本

> 踩坑后追加一行：现象 → 原因 → 正确做法。给未来的 AI 和人看。

- Windows 启动 2.0 报“数据目录不能允许其他用户写入”/“数据库和锁必须…普通文件” → Windows 不维护 POSIX 权限位，`lstat().mode` 恒为 0666/0777 → 按平台检查权限（Windows 跳过 mode 位、保留普通文件/硬链接检查，安全性交给继承的 NTFS ACL），见 `src/storage/permissions.ts`。
- Windows 上 `detached: true` 启动 `.cmd` 执行器后 stdin 收不到 EOF，任务挂起 → 子进程有独立控制台，cmd 管道 stdin 不关闭 → Windows 不 detach，停止改用 `taskkill /pid <pid> /t /f` 结束整棵进程树（POSIX 仍用进程组信号）。
- Windows 上备份/恢复报 `EPERM` → Windows 不能把目录 rename 覆盖到已存在的占位目录 → 发布前先移除空占位目录再 rename，已存在目标仍返回 EEXIST。
- Windows 上 `git apply -p2` 下载补丁失败 → diff 参数用 `join()` 生成了反斜杠路径 → Git diff/补丁路径必须固定用正斜杠；Git for Windows 的 `/dev/null` 可正常使用。
- Windows PowerShell 5.1 读取无 BOM 的 UTF-8 `.ps1` 会按本地代码页解析导致中文乱码或语法错误 → 启动/安装脚本保存为 UTF-8 with BOM；隐藏启动 Node 时把 stdin/stdout/stderr 重定向到数据目录文件，避免子进程继承调用方管道。
- 新增 SQLite 迁移后 `test/storage-m1.test.ts` 用 `SCHEMA_VERSION - 3` 模拟旧 schema 会漂移（期望版本随迁移数变化） → 固定模拟版本号并补齐该版本之后新表的 DROP 列表。
- Claude Code 的 `--tools ""` 只限制内置工具、不禁用 MCP；在 `--permission-mode dontAsk` 下还要用 `--allowedTools "mcp__agent_os__*"` 自动放行工具调用。Codex 在 `-a never` 下需要 MCP 工具带 `readOnlyHint` 才不会被拒绝。
- PWA 的 `manifest.webmanifest`、`sw.js`、图标和离线页必须在登录前可读；CSP 需允许 `img-src` / `manifest-src` / `worker-src`，Service Worker 只缓存同源外壳、不拦截 `/api/`，改动外壳资源后要递增 `sw.js` 的缓存版本。
