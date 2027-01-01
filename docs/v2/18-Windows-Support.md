# Agent OS 2.0 · Windows 运行说明

状态：2026-12-30，Windows 10/11（x64）适配完成，自动测试通过。

本说明覆盖 2.0 本机工作台（`pnpm start:v2`）。旧版飞书入口（`pnpm dev` / `pnpm start`）继续使用原有启动方式，两者共用同一套 Windows 进程启动与命令转义实现。

## 前置条件

- Node.js 22.16+（使用内置 `node:sqlite`），pnpm 11.25。
- Git for Windows，`git` 必须在 `PATH` 中。工作台会在隔离副本中禁用全局和系统 Git 配置（`GIT_CONFIG_NOSYSTEM`、`GIT_CONFIG_GLOBAL=/dev/null`），避免 `autocrlf`、hooks 和全局过滤规则影响执行证据。
- 至少一个可用执行器：
  - Claude Code CLI（原生 `.exe`，或 npm 全局安装生成的 `.cmd` shim）；
  - Codex CLI（原生 `.exe`，或 npm 全局安装生成的 `.cmd` shim）；
  - 或设置 `DEEPSEEK_API_KEY`（可用 `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` 覆盖）使用 DeepSeek 执行器。
- 普通用户权限即可运行；只有创建文件符号链接的测试夹具需要管理员或开发者模式，相关用例会自动跳过。

## 启动

```powershell
pnpm install
pnpm start:v2 --allow D:\repos
```

可多次传入 `--allow`。默认数据目录为 `%LOCALAPPDATA%\agentos-v2`（POSIX 仍为 `~/.local/share/agentos-v2`），默认地址为 `127.0.0.1:8765`。可用 `--data-dir` 和 `--port` 调整。打开终端打印的本机访问链接即可进入工作台。

也可先编译再用 Node 直接运行：

```powershell
pnpm build
node dist\v2\start.js --allow D:\repos --data-dir D:\agentos-data --port 8765
```

`pnpm test` 与 `pnpm storage:v2` 在 Windows 上同样可用。

## 不用终端启动

- 双击仓库根目录的 `启动工作台.cmd` / `停止工作台.cmd`，或在终端一次性运行 `powershell -ExecutionPolicy Bypass -File scripts\install-workbench-shortcuts.ps1`，在桌面创建「AgentOS 工作台」「停止 AgentOS 工作台」两个快捷方式。加 `-Startup` 会同时把启动快捷方式放进启动文件夹（开机自启，默认不加）。
- 启动器通过 Windows PowerShell 5.1 隐藏运行，不会留下终端窗口。第一次启动且没有配置时，会弹出目录选择框，选择包含 Git 仓库的授权目录；保存到 `config/workbench.json`（格式见 `config/workbench.example.json`，支持 `allow`、`port`、`dataDir`、`node`）。之后可直接编辑该文件增减授权目录或更换端口。
- 启动器会自动寻找可用的 Node.js：`PATH`、系统安装目录、`NVM_SYMLINK`，以及 DSH 自带的 Node 运行时；也可在配置中用 `node` 指定 `node.exe` 的完整路径。
- 工作台在后台隐藏运行，日志写入数据目录的 `workbench.log` 与 `workbench.err.log`。启动后会把带访问码的本机链接写入数据目录的 `access-url.txt`，并自动用系统默认浏览器打开。
- 再次双击启动快捷方式时，如果服务已经在运行，启动器会直接读取 `access-url.txt` 并打开浏览器，不会重复启动。
- 停止快捷方式读取 `access-url.txt` 中的访问码，调用已认证的 `POST /api/v1/shutdown`，等待服务退出并自动删除链接文件。该接口需要本机访问码（Bearer），相当于“从网页/本机脚本退出工作台”。
- `access-url.txt` 只在服务运行期间存在；数据目录默认在用户目录下，请勿放在共享目录。

## 适配内容

### 权限与存储

- Windows 不维护 POSIX 权限位：`fs.lstat().mode` 对普通文件和目录返回合成的 `0666` / `0777`，设置 `mode` 参数也不生效。因此 Windows 上跳过 owner-only / group-writable 的 POSIX 位校验，保留普通文件、单硬链接、符号链接/链接目录检查；数据目录保护依赖继承的 NTFS ACL。默认数据目录位于用户配置目录，ACL 仅授予当前用户、Administrators 和 SYSTEM。
- 备份与恢复仍通过“先占位再发布”拒绝覆盖已有快照；由于 Windows 不能把目录 rename 到已存在的空目录上，发布前会先删除自己的空占位目录，再执行不覆盖的 rename。
- Claude Code / Codex 的临时 schema、DeepSeek 历史文件仍按 `wx` 创建并只允许当前用户读写（Windows 上忽略其中的 POSIX mode 参数）。

### 执行器与进程

- Claude Code 与 Codex 的可用性探测包含 `win32`。
- 命令按 `PATH` 与 `PATHEXT` 解析：`.exe` / `.com` 直接启动；`.cmd` / `.bat` 通过 `cmd.exe /d /s /c` 启动，参数做两层 `^` 转义，可安全传递 JSON Schema、空格、引号和中文；带 shebang 的脚本会解析解释器（支持 Windows 路径中的空格与 `#!/usr/bin/env node` 形式）。
- 子进程环境白名单补充 `USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`SYSTEMROOT`、`WINDIR`、`COMSPEC`、`PATHEXT`、`TEMP`、`TMP`、`HOMEDRIVE`、`HOMEPATH` 等 Windows 必需变量，环境变量名匹配不区分大小写。
- Windows 上不使用 `detached: true`：它会给子进程分配独立控制台，并使经 `.cmd` shim 的管道 stdin 收不到 EOF，任务会挂起。停止执行时使用 `taskkill /pid <pid> /t /f` 结束 `cmd.exe` 及其子进程树；POSIX 仍使用进程组信号。
- Claude Code 的 prompt 继续走 stdin；Codex 通过 `--output-schema` 临时文件与 stdin 交互。
- Git 输出与临时路径：草稿 diff 固定使用正斜杠，生成的补丁可在 Windows 上用 `git apply --check -p2` 与应用 `git apply -p2`。Git for Windows 能正确识别 `/dev/null`。

### 1.x 共用改动

- `src/cli/spawn-cli.ts` 改为调用同一套跨平台启动器，修复 Windows 上 `shell: true` 会把参数中的 `{}` 等字符交给 cmd 解释的问题；参数转义不再依赖 shell。
- 旧版 Feishu 命令、原生会话探测与 `/resume` 因此同样受益。

## 验证记录

验证环境：Windows 11 25H2（26200）、Node.js 24.22.3、pnpm 11.25.0、Git for Windows 2.55.0。

- `pnpm build`：通过。
- `pnpm test`：106 项全部通过（`test/windows-compat.test.ts` 覆盖 Windows 权限位、备份发布、`.cmd` shim 参数、shebang 探测、Claude 适配器和停止时结束进程树；`test/workbench-shutdown.test.ts` 覆盖需认证的关闭接口；`test/task-dependencies.test.ts` 覆盖任务依赖；`test/memories.test.ts` 覆盖长期记忆；`test/mcp-tools.test.ts` 与 `test/mcp-runtime.test.ts` 覆盖 MCP 工具；`test/outcomes.test.ts` 覆盖成果中心；`test/workflows.test.ts` 覆盖工作流；`test/pwa-assets.test.ts` 覆盖 PWA 静态资源；`test/office.test.ts` 覆盖数字办公室数据；`test/ideas.test.ts` 覆盖创意与简报；`test/devices.test.ts` 覆盖设备网关；原有 m0–m5、存储、团队与并发测试全部通过）。
- 启动验证：`node dist\v2\start.js --allow D:\AgentOs --data-dir <临时目录> --port <端口>` 实际启动；`/api/v1/health`、首页 `/`、`/api/v1/login`（带同源 Origin 与访问码）和 `/api/v1/overview` 返回 200。
- 隐藏启动器验证：在 Windows PowerShell 5.1 下用 `scripts\workbench-launcher.ps1 -Action start -NoOpen -NoUi` 启动成功，`/api/v1/health` 返回 200，`access-url.txt` 写入；`-Action stop` 请求关闭后服务退出、链接文件删除、无残留 Node 进程。桌面快捷方式已在本机创建。
- 本机没有安装真实的 Claude Code / Codex CLI，执行器适配通过测试执行器、`.cmd` shim 与 shebang 夹具验证；真实飞书测试群和浏览器人工验收仍按 [M4 验收报告](15-M4-Channels-and-API.md) 与 [M5 进度](16-M5-Core-Release-Progress.md) 待完成。自动打开系统默认浏览器使用 `Start-Process <URL>`，未在自动化环境中验证弹窗行为。

## 已知限制

- Windows 没有等价的 POSIX 权限位校验，也不会额外审计 NTFS ACL；请自行确认 `--data-dir` 与项目目录的 ACL 只允许可信用户访问。不要把数据目录放在 `C:\Users\Public` 或其他人可写的共享目录。
- Windows 上的停止是强制结束进程树（`taskkill /F`），没有 POSIX 的优雅信号阶段。
- Windows 上 `chmod` 仅对应只读属性，工作台不尝试继承源文件的 POSIX 权限，也不复制只读属性。
- 其余能力边界见 [README 的安全边界](../../README.md#安全边界) 与 [当前限制](../../README.md#当前限制)。
