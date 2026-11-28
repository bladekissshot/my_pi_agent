# Pi Web：插件 Tab 原地更新

这是 `next start` 正式服务上的能力，不是开发预览。首次必须把包含宿主的 Web 构建切到原端口。此后，已打开的插件 Tab 会自动发现受支持的包及其新版本；不用重建 Web、重启服务、重载 Pi 会话或刷新网页。

## 试一个真正的插件

1. 在 **设置 → 插件** 中安装 `examples/live-panel` 的绝对目录，选**全局**，不要勾选特定资源过滤器。也可以用同一 `PI_CODING_AGENT_DIR` 的 `pi install <绝对目录>`。宿主只认已经登记的安装来源，不会仅因工作目录中多了可执行文件就运行它。
2. 在现有聊天的**插件** Tab 展开 `example-live-panel`。不需要同意重载会话；保持面板展开。
3. 编辑安装目录中的 `web/config.json`，标题随之变化。改 `web/action.ts` 的返回值，再按按钮，得到新代码的结果。改 `web/panel.tsx` 的 JSX 或 `web/panel.css`，现有网页上的面板直接换新。
4. 在另一个窗口安装、禁用或移除插件，原 Tab 会自行更新。面板打开且页面可见时约每 1.5 秒核对一次；页面重新可见时立即核对。没有守护 Web 服务或固定的第二端口。

## v1 包约定

`package.json` 至少包含 `name`、`version` 和 `"piWeb": { "apiVersion": 1 }`。发布 npm 包时把 `web/` 放入 `files`。只编辑插件包，不修改 `AppShell`、Next 路由或面板名注册表。

| 文件 | 约定 |
|---|---|
| `web/panel.tsx` | 必需。默认导出 React 函数组件。可从 `react` 导入 Hook，从 `@pi-web/panel` 导入 `useI18n`、`ConfigButton`、`ConfigField`、`ConfigSwitch`；与宿主共用同一份 React。 |
| `web/config.json` | 可选，必须是 JSON 对象。它是**公开的 UI 配置**，传给组件和后台动作，不要放密钥。改配置不会卸载组件。 |
| `web/action.ts` | 可选。默认导出 `async ({ action, params, config, sessionId, dataDir }) => JSON可序列化值`，由面板的 `call(action, params?)` 调用。每次调用使用独立的 Node worker，无监听端口；不要依赖模块变量跨调用保留。 |

面板 props 含 `cwd`、`sessionId`、`getSessionId()`、`config`、`call()`、`saveConfig(patch)`。`saveConfig` 将顶层偏好覆盖项原子保存到 agent 数据目录，而不是改插件包；传 `null` 恢复包默认值。多个打开的面板自动同步，过期保存返回 409。后台动作可在 `dataDir` 下保存自己的状态（`preferences.json` 由宿主管理）。`sessionId` 可能为空；读取面板不会创建会话。`call` 是受版本检查的请求，刚切版时尚未更新的表单可能收到 409，不能自动重放有副作用的请求。

相对导入支持 `web/` 内的 JS/JSX/TS/TSX、JSON 和 CSS；后台可使用 `node:` 内置模块。第三方依赖可由插件作者预先打包到 `web/` 中；不会在用户打开面板时安装依赖或运行包内构建脚本。CSS 选择器请加插件自己的前缀。单包源文件总量最多 1 MiB，不跟随目录内符号链接。

## 更新与状态

- 使用**内容指纹**，不限于版本号变化。修改任何受管源文件后，只编译这一包。配置或后台代码单独改变时，保留面板 React 状态。UI 实现改变时仅重挂该插件的组件（局部未保存的草稿可能重置），不重挂聊天。
- 读到坏配置、语法错误或缺失导入时，该插件显示错误，继续提供上一份编译成功的版本。修正后自动恢复。渲染异常由插件自己的错误边界显示，不会让整个聊天页面崩掉。这不是任意运行期故障的自动回滚。
- 已开始的后台动作固定旧代码和旧配置，之后的调用取新版。动作限时 30 秒，返回值和并发有上限。禁用或卸载后，旧客户端不能再通过接口启动新动作。动作或偏好保存进行期间，「应用」的本地刷新可继续构建，但不会开始重启。
- 这些是**可信用户代码**，不是权限沙箱。插件 UI 与 Pi Web 同源，Node 动作具有宿主用户的系统权限。只对操作者明确启用、无过滤的全局插件开放；没有开启从项目文件、URL 参数或任意磁盘路径执行代码。
- `pi-delegation` 与 `pi-prompt-manager` 的插件 Tab 使用各自的 `web/panel.tsx`。必须编辑**已配置的源码包**，不是历史发布快照。原生 `pi.extensions`、长驻任务协调器、SDK 自身及 Web 外壳不属于这个协议：没有假装能在任意指令中途替换它们。Delegation 的 UI 通过既有的会话通道管理原协调器，不会因换 UI 取消 worker。若显式更新 Delegation 原生逻辑，在空闲会话点其「重载插件代码」：复用原有会话 reload，对整套插件运行源码使用版本化路径并校验实际指纹，无需编译或重启 Web。该按钮不是任意插件的自动热迁移。

生产浏览器回归：从仓库运行 `node projects/pi-web/e2e/delegation-settings.mjs`，可用 `E2E_RELEASE_ROOT` 指定候选构建和 `PLAYWRIGHT_CHANNEL=chrome` 选择 Chrome。测试使用随机临时端口和数据目录，不修改正在运行的服务或调用真实模型。
