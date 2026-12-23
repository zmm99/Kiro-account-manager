# 独立 Chrome 打开 Kiro Web

账号卡片操作栏新增地球图标。点击后，管理器为该账号启动独立 Chrome Profile，使用账号现有 Refresh Token 建立网页会话，并打开 `https://app.kiro.dev/home`。重复点击聚焦现有窗口，关闭窗口不会删除 Profile。管理器完全退出时会关闭自己启动的浏览器。

当前实现支持 Windows、已安装的 Google Chrome，以及带 Refresh Token 的 GitHub / Google 账号。支持无用户名密码的 HTTP/HTTPS/SOCKS 账号代理；带认证的代理会明确报错。

## 关闭与重新打开

管理器通过本机回环地址直连独立 Chrome，网页请求仍使用账号配置的代理。只关闭 Kiro 标签页后，再次点击地球图标会在原窗口中重新打开并校验账号，保留其他标签页。关闭最后一个标签页后，管理器会关闭该账号的 Chrome 进程。立即重新打开时会等待旧进程释放 Profile。

如果提示 Chrome 启动后立即退出，请检查是否有旧版管理器仍在运行或占用同一账号的 Profile。先从托盘退出旧版管理器，无需删除 Profile。

在 Windows 的 `Kiro-account-manager` 子目录中执行 `npm run test:kiro-web` 可运行模拟测试。若已安装 Chrome，可在 PowerShell 中额外运行以下测试。它会使用临时 Profile 和本地模拟的 Kiro 页面，验证代理不可达时的本机连接、保留其他标签页和关闭后重开。

```powershell
$env:KIRO_WEB_TEST_CHROME = '1'
try { npm run test:kiro-web } finally { Remove-Item Env:KIRO_WEB_TEST_CHROME }
```

## 此 fork 的更新与本地打包

从 v2.0.1 开始，应用启动时会检查 `zmm99/Kiro-account-manager` 的 GitHub Release，关于页面也可以手动检查。支持应用内安装的包会在用户确认后下载和安装更新。macOS 和 Snap 提供下载页面。v2.0.0 用户需要手动安装一次 v2.0.1。

在嵌套的 `Kiro-account-manager` 项目目录内，依次执行 `npm run build` 和 `npx electron-builder --win nsis --x64 --publish never`，仅生成本地安装包，不上传 Release。安装前导出账号备份并退出托盘中的旧程序。

## 登录与凭据维护

- 前端 IPC 只发送账号 ID，新增流程不把 Token 放进命令行或错误日志。
- 每个账号独立保存 Profile，目录名为账号 ID 的 SHA-256，位于 Electron `userData/kiro-web/profiles`。
- 首次登录先访问 Kiro 同源页面，写入占位 AT、当前 RT，并按账号提供商设置 `Idp=Github` 或 `Idp=Google`，请求主页取得 CSRF，再通过浏览器原生 `fetch` 调用 `RefreshToken`。不主动填写 UserId；保留服务器后续发放的 UserId Cookie。
- 使用 `GetUserInfo` 验证 Active 状态、提供商与所选账号一致及账号身份，然后打开首页。服务端拒绝凭据或账号状态异常时停止。
- 复用有效 Profile 时直接验证身份，不无条件消耗 RT。
- 账号卡片的钥匙刷新访问令牌，圆箭头查询账户信息和当前有效的额度。普通管理器刷新直接使用账号的 RT，由原调用方保存结果。
- 独立网页使用某个账号的 RT 续期时，管理器与该窗口协调同一条 RT 的轮换。网页 AT 保留在网页，网页协调器将确认的新凭据加密保存后同步到账号存储。关闭窗口后，该账号恢复普通刷新路径。网络中断和旧版本的待处理标记均允许重试。
- 账号存储包含凭据修订号，避免延迟的界面保存覆盖新 RT。匹配到同一旧 RT 的本地 IDE 文件只原子替换 RT，保留 IDE AT。

这些措施协调的是本管理器控制的刷新。网页建立/续期不再检查或限制 IDE 是否正在运行。管理器与网页的 RT 同步保持不变；独立运行的 IDE 不参与该锁，仍可能因并发刷新而发生凭据冲突，需要重新登录。

网页 `Logout` 请求在受管 Profile 内执行本地认证 Cookie 清理，不向服务器撤销共享 RT。需要服务器撤销时，应通过官方账号管理流程操作。

## 文件与边界

主要实现分离为：

- [kiroWebBrowser.ts](../Kiro-account-manager/src/main/kiroWebBrowser.ts)：登录、身份校验、Profile 会话和网页刷新拦截。
- [kiroWebCredentials.ts](../Kiro-account-manager/src/main/kiroWebCredentials.ts)：RT 锁、加密日志、原子写入、修订号合并。
- [kiroWebBrowserLauncher.ts](../Kiro-account-manager/src/main/kiroWebBrowserLauncher.ts)：Chrome 探测、启动与 PID 范围内关闭。

账号存储、IPC 与按钮仅保留接入代码。恢复记录通过 Electron `safeStorage` 加密，没有明文降级。Profile 仍应按包含登录凭据的浏览器资料保护，不应上传或共享；它不会因删除管理器账号而自动删除。

本实现使用此前正常授权研究中验证的网页流程，不能据此认定它是官方承诺兼容的公共 SDK。Kiro 的 Cookie、CSRF 或接口变化可能需要适配。不能推断所有 RT 都是严格一次性；实现始终按可能发生轮换处理。

## 验证记录（2026-10-30）

已完成：

- `npm run test:kiro-web`：12 项模拟测试通过，覆盖串行/并发刷新、提交失败恢复、不确定结果阻断、修订号合并、身份错配、IDE 保护、私有标记移除、非 Kiro 来源拒绝及窗口复用。
- `npm run build`：Node/Web 类型检查和生产构建通过。存在原有 logger/tlsClientPool 动静态导入提示。
- 三个新增主进程模块 ESLint 错误检查通过。
- 实际 Chrome + 本地请求拦截：首次登录、重复点击、两次并发网页刷新、Cookie 持久化、关闭重开复用成功；重开没有增加上游刷新次数，管理器 AT 保持不变。
- 实际构建产物在 Chrome 渲染：地球按钮与原操作按钮同尺寸，点击只发送账号 ID，页面没有未捕获异常。[预览使用模拟账号](research/kiro-web-button-preview.png)。
- 测试 Chrome 已关闭，调试监听端口和测试 Profile 已清理。

本次实现验证使用模拟凭据与模拟接口，没有读取或刷新生产账号 RT，也没有对完整 Electron 程序进行真实账号验收。此前独立测试账号的最小参数研究与本次自动化测试的证据范围不同；原始研究记录只在本地保存，不纳入仓库。

下一步实际验收应继续使用可消耗的独立测试账号，确认首次打开、网页自动续期、管理器再次刷新、关闭重开均成功，再考虑将其用于日常账号。

## Google 支持（2026-10-31）

Google 与 GitHub 复用同一浏览器流程及 RT 协调器。独立 Google 测试会话已实际验证：仅真实 RT，配合 Idp=Google、占位 AT 和主页 CSRF，可成功刷新，GetUserInfo 返回 Active/Google，首页识别为 active。该次 RT 未变化，不代表后续不会轮换。此次适配后的回归测试使用模拟凭据，不再消耗真实 RT。
