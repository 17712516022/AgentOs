# Agent OS 2.0 · 桌面与移动端（PWA）

状态：2027-01-01 实现；SQLite schema 仍为 18（无迁移）；自动测试与无头 Chrome 冒烟通过。

Agent OS 工作台现在是可安装的 PWA：可从桌面 Chrome / Edge 或移动浏览器添加到主屏幕，以独立窗口打开。它仍然连接本机 Core，不改变 `127.0.0.1` 默认监听地址，也不默认开放远程端口。

## 已实现

- `manifest.webmanifest`：应用名「Agent OS 工作台」、`display: standalone`、`start_url: /`、主题色、192/512 图标和 512 遮罩图标。
- 192、512、遮罩 512、Apple Touch 180 和 favicon 32 的 PNG 图标。
- `sw.js` Service Worker：安装时缓存应用外壳（`/`、`/app.js`、`/style.css`、`manifest.webmanifest`、`offline.html`、图标）；激活时清理旧版本缓存并接管页面。
- `index.html` 的 manifest、theme-color、Apple Web App 元信息、favicon 和 Apple Touch 图标。
- 设置页「安装为桌面 / 移动应用」：捕获 `beforeinstallprompt` 后提供「安装应用」按钮；独立窗口、iOS Safari、Firefox 和安全上下文不足时给出对应说明。
- 离线说明页 `offline.html`：Core 不可达且没有可用的缓存应用外壳时显示，提供重连入口。
- 离线只读快照：成功获取 `/api/v1/overview` 后，将最近一次概览写入浏览器 `localStorage`（键 `agentos.offline.overview.v1`）。Core 不可达时显示最后同步时间、离线横幅和只读工作台。
- 在离线快照上写操作被冻结：`state.connected` 为 false，任务动作与 `mutate` 提交会明确提示需要重新连接；Core 恢复后页面自动重连并清除离线横幅。

## Service Worker 策略

- 只处理同源的 GET 请求；`/api/` 下的所有请求（包括 `/api/v1/overview`、审批、补丁和 WebSocket 路径）不经过缓存。
- 页面导航先走网络；失败时优先返回缓存的应用外壳 `/`，读取离线只读快照；若没有外壳缓存，再返回 `offline.html`。直接访问 `/offline.html` 时不会回退成应用外壳。
- 其他静态资源使用网络优先、缓存兜底；网络成功时更新缓存。
- 服务端为静态文件设置 `Cache-Control: no-cache`，使 Service Worker 能验证和更新外壳；API 响应仍为 `no-store`。
- CSP 增加 `img-src 'self' data:`、`manifest-src 'self'`、`worker-src 'self'`，允许图标、manifest 和 Service Worker。
- 生命周期：`install` 时 `skipWaiting()`，`activate` 时清理旧 `agentos-shell-*` 缓存并 `clients.claim()`。修改外壳文件后需要同步更新 `sw.js` 的 `CACHE` 版本。

## 离线快照

成功刷新概览时保存的仅是 `/api/v1/overview` 的内容和时间戳：

- 不保存访问码、登录 Cookie、Authorization 头、运行时凭证或任务详情差异。
- 快照可能包含项目路径、任务标题/状态、Agent 名称和团队运行摘要；只保存在本机浏览器存储中。
- 页面已经打开时网络中断，保留内存中的最后一份状态并显示离线横幅；页面重新加载时从快照恢复只读工作台。
- 离线快照不包含任务详情、成果差异、工作流运行记录或决策列表的实时数据；需要这些内容的页面要等 Core 恢复。
- 清除站点数据会同时清除快照；目前没有单独的「清除离线快照」按钮。

## 安装与安全边界

- 安装和 Service Worker 需要安全上下文；本机 `http://127.0.0.1` / `localhost` 满足要求。通过普通 HTTP 的局域网 IP 打开时，页面仍可使用，但浏览器不会启用 Service Worker 或安装 PWA。
- 当前没有新增远程访问服务器、端口转发、隧道或公网认证。所谓安全远程接入仍需部署方自行提供 HTTPS 反向代理，并确保访问码、Cookie 和 WS 代理正确；本版本未对此做端到端验收。
- Core 的 Worker 只能在本机私有数据目录内运行，离线快照不包含凭证；Service Worker 不缓存任何 API 响应。
- 安装后的 PWA 关闭窗口不会停止 Core；Core 仍由本机 `start:v2` / 启动器或手动进程管理。

## 验证

- `test/pwa-assets.test.ts`：验证 manifest 无需登录即可读取、192/512/maskable 图标存在且是 PNG、`sw.js` 含缓存和 API 例外逻辑、离线页可读、CSP 包含图片/manifest/worker 指令、应用入口声明 manifest 和安装入口，以及未认证的 `/api/v1/overview` 仍返回 401。
- 全量测试 102 项通过（Windows 11，Node.js 24.22.3，Git for Windows 2.55）；`pnpm build`、`node --check app.js`、`node --check sw.js` 通过。
- 隔离无头 Chrome（`--headless=new`）冒烟通过：
  - Service Worker 激活，scope 为当前源，缓存 10 个应用外壳条目；
  - `Page.getAppManifest` 无错误，`Page.getInstallabilityErrors` 返回空数组；
  - 成功保存离线快照；断网重载后显示离线横幅、最后同步时间和只读工作台；
  - 断网访问 `/offline.html` 显示离线说明；恢复网络后自动回到「本机已连接」。
- 未验证真实 Android/iOS 主屏幕安装、真实离线网络切换、PWA 更新流程或多浏览器矩阵。

## 当前限制

- 没有原生桌面封装（Electron/Tauri/macOS 菜单栏）或原生移动 App；当前是浏览器 PWA。
- 没有推送通知、后台同步、分享目标、文件系统访问或离线提交；离线只读。
- 没有内置 HTTPS/远程安全接入；默认仍只监听本机回环地址。
- PWA 安装提示依赖浏览器；Firefox 桌面版不触发 `beforeinstallprompt`，设置页会显示说明。
- 离线快照只缓存最近一次概览，不包含任务详情和完整证据；离线时不能执行验收、审批、运行或修改设置。
