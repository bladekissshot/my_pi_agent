# 长期维护

仓库根目录是可直接安装的 Pi package。运行时代码是 `extensions/` 和 `lib/`；可选主会话 Header 扩展、Mac 浏览器启动器分别在 `integrations/pi-agent`、`integrations/pi-web`。

本插件通过公开扩展接口运行；Pi 与 Pi Web 源码由 monorepo 的 projects 目录管理。升级前优先核对 Pi 扩展事件/SDK、Widget 和 Web liveness 接口的兼容性。第三方文件不应混入本仓库并冒充自有修改。

## 开发验证

```sh
npm ci --ignore-scripts
npm run check
```

开发依赖固定了 Pi SDK 版本，安装仅用于本地开发/CI。作为 Pi package 使用时直接 `pi install`，不需要手工安装另一份 SDK。

- `npm test`：spec 校验、并行调度与排队、依赖、未报告提醒、验收命令失败自动返工、阻塞后恢复、reject 返工、取消、重启恢复、旧版运行记录兼容；共享工作区的过期整文件写入保护和 git 改写命令拦截；默认设置（含默认 AUTO）。
- `npm run test:integration`：真实 SDK + 本地模拟 HTTP 服务，不使用密钥。主会话一次派出两个 worker，二者同时修改同一个文件，验证两处修改都保留、过期的整文件覆盖被拒绝、验收命令执行、报告送达主会话；另含插件代码热重载和会话 Header 测试。
- `bash scripts/build-macos.sh`：构建浏览器入口，不启动/替换本机服务。

也可设置 `PI_SDK_PATH` 为已安装 Pi 的 `dist/index.js` 绝对路径运行集成测试。

真实提供方的端到端测试会产生调用费用，需显式指定 agent 目录（复制其 models.json/auth.json 到临时目录使用）：

```sh
PI_LIVE_AGENT_DIR=~/.pi/agent PI_LIVE_MAIN=modelhub/deepseek-flash PI_LIVE_WORKER=modelhub/deepseek-flash npm run test:live
```

它在临时目录里提出一个包含四个独立模块的需求，但**不提委派**；通过条件是主模型自行派出至少两个任务、worker 并行运行、全部验收、最终 `npm test` 通过。`PI_LIVE_KEEP=1` 在失败时保留临时目录以便排查。

## 模型配置

`examples/models.example.json` 是当前模型映射的脱敏示例，GPT 使用 Responses、Claude/DeepSeek 使用 Messages、Gemini 使用原生 v1beta。只包含可公开的模型参数；密钥引用 `${PI_PROVIDER_API_KEY}` 环境变量。请将 provider 部分合并到自己的配置，不要覆盖已有 provider。环境变量必须在启动 Pi Web 的进程中可见。

## 提交与升级

修改源码后运行 `npm run check`；更新版本时同时修改 package.json、lockfile 和 CHANGELOG.md。发布新的 Git tag 后，可使用固定 tag/commit 安装。仓库设为 private package，防止误发 npm；GitHub 仓库可见性独立管理。

```sh
pi install ./plugins/delegation
```

生产安装也可以指向本地 checkout。切换已有安装来源时先查看 `pi list`，移除旧的插件来源再安装新的，避免双重加载。已有用户配置、模型和会话保存在 Pi 用户目录，不在 checkout 中。

不要提交真实 auth/models/settings 文件、运行日志、spec/session 记录、用户工作树或密钥。`.gitignore` 是辅助，提交前仍应查看 `git diff --cached`。公开的问题和截图也应脱敏。
