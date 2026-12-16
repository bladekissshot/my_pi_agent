# macOS 本地构建与升级

使用 Node.js 24 或更新版本。在 Apple Silicon macOS 上，Pi 自带的 Darwin ARM64 原生模块和 Pi Web 的 node-pty 预编译模块可直接加载，不需要 Windows PowerShell 启动脚本。

## 保留数据

升级前备份 `~/.pi/agent`，包括 `skills/`、认证、模型配置、扩展、提示词和会话。源码构建与 npm 全局链接只更新程序；不要删除 agent 数据目录。已有全局安装和桌面启动器也应备份，以便回退。

## 构建

在仓库根目录运行：

```sh
npm run bootstrap
npm run build:pi
npm test
npm run check:web
npm run build:web
```

`bootstrap` 不执行依赖安装钩子。若某个 node-pty 版本的 `spawn-helper` 缺少执行权限，可运行仓库已有的修正脚本，再验证实际终端启动：

```sh
node projects/pi-web/bin/prepare-terminal.js
```

Web 的 Next.js 和 eslint-config-next 固定为 16.4.6，包含 16.4.5 的 GHSA-mfr8-8qww-v76h 等安全修复，以及路由响应自动压缩。16.4.5 起会移除路由手工设置的 `Content-Encoding`；原来的 `jsonResponse` 手工 gzip 会导致长会话解码失败。现在由 Next.js HTTP 服务统一协商压缩，路由返回原始 JSON。生产模式 E2E 覆盖 gzip 和 identity 两种请求的长会话读取，后续升级也应保留此检查。

## 使用本地程序

复制 `examples/local.runtime.example.json` 到被忽略的 `.local/runtime.json`，将 `agentDir` 设为现有 agent 目录的绝对路径。`workspaceRoot` 留空可保留原来的 `~/pi-cwd/YYYYMMDD` 默认工作目录。

在现有 `settings.json` 中保留其它设置，将本仓库 `plugins/prompt-manager` 的绝对路径加入 `packages`，放在委派插件之前。若使用委派插件，将旧包路径替换为本仓库 `plugins/delegation` 的绝对路径；保留原来的插件数据和其它包。

构建完成后，可以从仓库根目录将两个全局命令链接到源码：

```sh
npm install --global --ignore-scripts ./projects/pi/packages/coding-agent ./projects/pi-web
pi --version
pi-web --version
```

此后 `pi`、`pi-web` 与 Web 内部 SDK 使用同一份本地构建。不要使用 `pi update self`、`pi-web update` 或重新安装 npm 发布包更新这个定制版本；应更新源码、重新构建并验证。

## 在页面内构建并重启

macOS 也支持 **设置 → 应用 → 构建并重启本地版**。它需要一次性接入，不是安装全局 npm 命令后自动启用。已有独立发布目录只要包含本地刷新 API，就可以作为初始版本，不必先手工构建最新版。

先按下一节编译并备份更新桌面启动器，再从外部系统终端执行：

```sh
# 默认只检查，不写文件或重启服务
node scripts/install-macos-local-refresh.mjs
# 核对路径后安装：备份并更新辅助脚本、plist 和两个全局命令链接
node scripts/install-macos-local-refresh.mjs --apply
```

默认使用 `~/.pi/agent`、`/opt/homebrew/bin` 和已有桌面服务的 Node.js/端口；源码为本仓库。可用 `--source-root`、`--release-root`、`--agent-dir` 指定可信路径。已有工作目录和服务环境保留；认证、模型、会话和插件设置不改动。

安装器**不构建、不停止、不启动服务**。任务结束后，执行它输出的 `launchctl bootout ... && launchctl bootstrap ...` 命令一次，重新加载 plist；只用 `kickstart` 不会重新加载已经注册的旧配置。此后即可在页面点击构建重启。按钮从本地源码取快照，不会自动 `git pull`；先更新源码，再点击按钮。

macOS 的受管入口关闭 launchd `KeepAlive`，否则旧 Web 退出时会被自动重新拉起，与一次性辅助进程的新服务争抢端口。新服务由辅助进程独立启动并验证，辅助进程随后退出；崩溃时不会有守护进程自动拉起，重新打开桌面入口即可按当前版本指针启动。更新后的桌面启动器保留受管 plist，不会恢复旧启动参数或 `KeepAlive`。

受管 `pi` 和 `pi-web` 命令都读取 `~/.pi/agent/pi-web-runtime/runtime.json` 的 `activeRoot`，因此页面成功更新后，新启动的 CLI 也使用同一版 SDK；已运行的 CLI 仍需退出重开。不要再用 npm 全局安装或自更新覆盖这两个受管命令。旧版本目录与安装备份保留在本机，安装备份包含原始命令链接和 plist；本地记录不提交 Git。

本机隔离验证：

```sh
node --test scripts/install-macos-local-refresh.test.mjs scripts/pi-web-runtime.test.mjs scripts/pi-web-build.test.mjs
swiftc -typecheck scripts/macos/PiWeb.swift
```

测试使用随机端口、临时 agent 目录和独立 launchd label，验证旧服务不被拉起、切换后 CLI 跟随指针以及桌面再次启动，不触碰真实服务。

## macOS 桌面入口

已验证的启动器源码保存在 `scripts/macos/PiWeb.swift`，供 Apple Silicon 上使用 Homebrew 默认路径 `/opt/homebrew/bin` 的已有安装使用。它只在 macOS 上手动编译，不参与 `bootstrap`、`build:pi`、`build:web` 或 Windows 启动流程。安装 Xcode Command Line Tools 后可构建：

```sh
mkdir -p .local/macos
xcrun swiftc scripts/macos/PiWeb.swift -framework AppKit -o .local/macos/PiWeb
```

这是已有 Pi Web.app 的入口程序源码，不是完整 app 安装器。备份已有 app 后，用生成的程序替换其 `Contents/MacOS/PiWeb`，再对该 app 执行本地代码签名。Info.plist、图标及生成的 app 保留在本机。Intel Mac 或非默认 Homebrew 路径需先调整源码中的 Node.js 和全局命令路径。

已有的 Pi Web.app 可继续通过全局 `pi-web` 命令启动服务。在 launchd 的 `EnvironmentVariables` 中设置 `PI_CODING_AGENT_DIR`、包含 Node.js 的 `PATH`、`SHELL=/bin/zsh` 和 UTF-8 locale；后台服务不会自动继承终端的 shell 环境。桌面启动器若会重新生成 plist，也需同步这些值。

只监听 `127.0.0.1:30141`。切换前确认没有正在运行的会话，再重启对应 launchd 服务。验证首页、skills 列表、模型列表、历史会话和终端输入输出，并核对升级前后的 skills 文件校验值。

## Windows 兼容性

Windows 继续使用 `scripts/Start-PiWeb.ps1` 和原有 Node.js 构建脚本。共享 JSON 响应修复通过标准 Web API 和 Next.js 处理压缩，不依赖 zsh、launchd 或 macOS 路径；锁文件同时保留 Windows x64、ARM64 等平台的原生依赖。GitHub Actions 在 Windows 和 Linux 上执行源码构建、项目回归及生产模式浏览器测试，Windows 桌面启动器另有专用测试。
