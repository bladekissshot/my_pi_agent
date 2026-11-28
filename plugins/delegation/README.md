# Pi Delegation

Pi Delegation 0.1.0 · Pi Agent / Pi Web 扩展源码与维护仓库

可选的双模型协作插件，使用 Pi SDK 执行子任务，通过 Pi Web 原生 Extension Widget 在聊天页内显示任务树。无需修改 Pi Web 源码，也不需要另起统计网站。

## 仓库与维护

委派插件的维护位置是 [`bladekissshot/my_pi_agent` 的 `plugins/delegation`](https://github.com/bladekissshot/my_pi_agent/tree/main/plugins/delegation)。旧独立仓库不再维护。本目录包含委派插件、[主会话 Header 扩展](integrations/pi-agent/README.md)、[Pi Web 的 Mac 启动入口源码](integrations/pi-web/README.md)，以及[配置示例](examples/models.example.json)和[详细 spec 示例](docs/spec-example.md)。上游 Pi Agent/Pi Web 本体未修改。开发、CI、升级流程见[维护说明](docs/MAINTAINING.md)。

```sh
pi install ./plugins/delegation
```

## 使用

在 Pi Web 消息框输入 `/delegation`，会出现原生配置对话框：选择执行模型、开启 AUTO、调整并发上限、显示面板或停止任务。主模型使用消息框下方的 Pi Web 原生模型选择器。输入框附近的 **Delegation · 任务树** 按钮展开统计。

```text
/delegation exec modelhub/deepseek-flash
/delegation repo
/delegation auto
/delegation limit 4
/delegation status
/delegation off
```

模型从当前 Pi 可用且已启用的列表中选择，插件没有固定任何厂商或模型。执行模型变更只影响之后启动的新任务。`/delegation exec` 不带参数时显示选择列表。Pi CLI 还支持 `/delegation main [provider/model]`；Pi Web 0.15 的扩展切换 API 不会同步输入框的模型选择，因此 Web 使用其原生选择器，避免显示与实际请求不一致。

- 新会话默认 OFF；`auto/off` 只影响当前会话，恢复该会话时保留。开启 AUTO 即授权主模型按工作流分派，无需在每条消息里再要求委派。
- 开启 AUTO 时会检查项目的 Git 基线。普通目录会自动初始化本地 Git，尚无提交时自动创建首次本地基线；不询问仓库地址、用户名、邮箱或确认，不需要远程仓库。也可先运行 `/delegation repo`，或在设置对话框选择“准备 Git 仓库”。
- 执行模型、并发上限和面板偏好会作为新会话默认值；其他已打开会话保持自己的配置。
- OFF 会撤下委派工具并取消尚未启动的任务，已运行的任务继续完成。立即停止用 `/delegation stop <task-id>` 或配置对话框。
- `/delegation panel off` 隐藏树，`/delegation panel on` 重新显示。命令和模型选择不调用 LLM。

## 两种职责

主模型负责理解目标、检查仓库、确定接口、规划、详细 spec、复杂调试、集成与验收。执行模型根据 spec 实现代码或做只读调查；这两类任务共用同一个执行模型，没有第三种模型配置，也不允许递归委派。

AUTO 就是用户对本会话的持续授权，不需要在每条需求中点名子代理。主模型摸清边界后、开始实现前判断：如果 worker 能独立交付并验收一块，同时主模型能推进另一块，就立即分派。例如做笔记 demo 时可以分出月历；仅编译现有程序则直接处理。没有并行收益时在任务树里简记一次原因，不按消息凑次数。OFF 不派。执行模型会收到自己的任务 ID、模型、任务类型和父会话标识，对主模型交付，不负责全局验收。并发上限只是护栏，每个父会话独立计数。

工具：

| 工具 | 用途 |
| --- | --- |
| `delegate_task` | 校验并固化 spec，创建任务，立即返回；可连续派发独立任务 |
| `delegate_skip` | 只在任务树中记录最近一次不派工的原因，不创建任务、不改变模式 |
| `delegate_status` | 读取任务、工作树、执行报告、真实检查输出与统计；`wait: true` 最多等 30 秒 |
| `delegate_review` | 主模型审查后 `merge` 到原父工作区（干净基线可按分支集成）；集成验证后 `accept`，或 `block` |
| `delegate_steer` | 仅主模型控制本会话子任务：指导、取阶段报告、停止，或在读过报告后继续 |
| `team_context` | worker 查看父会话当前分支的消息索引、原文、工具证据与原始图片，以及父项目和其他任务的实时目录 |
| `workspace_refresh` | worker 在自己的工作树中三方同步父工作区的新版本，保留任务内改动；冲突先报告、不覆盖 |
| `worker_report` | 仅执行会话拥有；只能提交待审查结果或报告阻塞 |
| `team_board` | 主模型和执行模型共享；读取主项目白板，或追加一条带身份的协作记录 |

## 项目白板 `TeamBoard.MD`

开启 AUTO 后无需另配参数。第一次用 `team_board` 发布普通项目笔记时在**父会话所在 Git 工作树的根目录**创建白板。所有子任务（包括只读调查）都通过同一工具读写这一份文件，不修改自己的 worktree 副本，也不用把白板加入 spec 的 `allowedPaths`。不开启、仅查询或不使用白板，不会创建该文件。

- 白板不是派工或交付的前置条件。需要跨任务沟通时，主模型可写 `goal`，worker 可写 `update` 或 `block`。白板缺失无需先建；读写失败不要重复同一调用，按 spec 派工、按 `worker_report` 交付。
- 跨任务接口的正式问答用下面的定向交接。不带 `to` / `replyTo` 的旧 `ask` / `confirm` 仍是普通项目笔记，不会从正文里猜收件人。
- `team_board` 的 `read` 默认返回最近 16 个非空行，以及本主会话最近的目标；用返回的 `before` 向前翻页。`post` 自动写时间和作者，正文为一行，最多 600 字符。例如 `{"action":"post","kind":"confirm","text":"答 t-1a2b3c4d：已核对 api.ts，取消后不会再次入队。"}`。
- 同一项目的其他主会话也能看到白板，依主会话 ID / 任务 ID 区分来源。只保存适合团队共享的摘要和证据位置，不写密钥或完整日志。用新记录更正旧记录；agent 不用普通文件工具或 shell 覆盖白板。工具通过项目内短时互斥锁串行访问；异常退出若留下 `.TeamBoard.MD.lock`，确认没有写入者后才手动移除该空目录。
- 白板是协作笔记，不是任务状态机，也不能修改 spec 或授予权限；`worker_report`、`delegate_status`、`delegate_review` 依然负责正式提交、状态与验收。

### 定向交接：同一父会话内的问答

仍然用 `team_board`，不加数据库。以下是依次发生的四次调用（任务 ID 和问题 ID 用实际返回值）：

| 谁 | 调用 |
| --- | --- |
| A 提问 | `{"action":"post","kind":"ask","to":"t-实际收件人","text":"最后一页的 nextCursor 应是什么？"}` → 返回问题 ID |
| B 到交接点读取 | `{"action":"inbox"}` → 只列发给自己的记录；可用返回的 `before` 查更早的记录 |
| B 回答 | `{"action":"post","kind":"confirm","replyTo":"q-实际问题ID","text":"是 null，见 contract.json:1。"}` |
| A 查结果 | `{"action":"inbox","questionId":"q-实际问题ID"}` → 原问题及答复，如未回答则只有问题 |

`to` 是本父会话内的另一任务 ID 或 `main`；身份由运行时绑定。只有收件人能回答，每个问题保留一个答复；相同答复重试返回原记录，更正时另开问题。提问者和收件人可按 ID 重读。收件箱是最近 16 条**发给自己**的记录，不是已读回执。问答只存于父会话 `runs/<sessionId>.json`，不写入项目白板；重载恢复记录，不恢复或唤醒 worker，不改 spec、依赖或验收状态。同一个 run 由一个 Coordinator 写入，不支持多个宿主进程同时修改同一个 run。

## 主 → 子指导与硬超时

建议优先委派能在 30 分钟以内独立交付和验证的小任务。遇到可在原范围修正的失误，主模型先用 `guide` 指出证据、明确下一步及验证条件，给 worker 时间修正。进展不清楚或重复指导无效时，用 `summary` 暂停并取检查点：有具体、可验证的下一步再 `continue`；环境或权限不成立、继续会越界、或没有可验证的下一步时再停止或重新定范围。这是主模型的判断准则，不是固定重试次数。`guide` 在下一轮生效，不打断当前工具。主模型的 `stop` 应写原因，记录与人工取消区分。子模型不能 steer，指导不能改 spec 或免除验收。

每段实际执行（不含排队等待）**最长 30 分钟**，与插件验收阶段的超时独立。未交付时 runtime 中止普通工作，只允许向执行模型发一次无工具的总结请求；最多等 30 秒，模型不可用则发送明确标为 `runtime` 的进度快照，不冒充子模型答复。报告在主会话显示，可用 `delegate_status` 重读。任务停在 `paused`，不因普通消息、查询、重载或等待而继续。

主模型读报告后，带报告中的 `checkpointId` 调 `stop`，或调 `continue` 并写明一个可验收的短下一步。在同一任务和工作树继续，已有子会话记录可用时恢复原上下文，重新计时；每次续跑都受同样上限约束。人工 `/delegation stop` 始终可以取消，不需要等报告。暂停/停止请求不能回滚已经产生的文件修改，也不是针对脱离宿主的外部进程的操作系统级沙箱。

## Spec 和执行约束

每个 spec 必须包含 `title`、具体 `goal`、必要 `context`、`kind`、`environment`、`requirements`、`constraints`、明确的 `allowedPaths`、带预期结果的 `acceptance`，可选 `dependencies`。实施任务至少需要一条能运行的检查命令。禁止用整个仓库的通配符代替范围。

- `environment.expectedRepoRoot`：主模型先用 Git 核对任务真正要改的仓库，然后填写其绝对根目录。插件比对真实路径；不同仓库直接拒绝，不创建任务或 worktree，也不会启动执行模型。这个字段不能用来跨仓库派发。
- `environment.requiredFiles`：开工时工作快照里必须存在的普通文件（可未提交；用精确相对路径，没有就传 `[]`）。`expectedBase` 仍断言父分支提交，不是私有快照的 ID。
- 可选 `environment.expectedBase` 固定完整 commit ID，提交与开工时均核对；若等待前置任务集成会推进 HEAD，可以不填。`environment.minNodeMajor` 声明 worker 的 `PATH` 上需要的最低 Node 主版本。缺少先决条件会标为环境阻塞，执行模型不启动。worker 会收到已验证的工作树、提交和检查结果；旧的暂停任务没有这些约束，重提新 spec 才能续做。

插件把 spec 及 SHA-256 保存为独立记录。执行模型可以决定合同内的实现细节；需要改接口或扩大范围时必须报告阻塞，由主模型修改 spec 后创建新任务。不把整段聊天塞进每次请求。worker 用 `team_context` 按消息 ID 获取父会话当前分支的原始文字、工具参数/结果及图片；分页读取，尊重上下文编辑，不重放工具调用。图片可按序号取原件，视觉模型收到图片块，文本模型也能拿到本地原件路径。父与同组 worker 的实时目录可读，写入与测试在自己的快照中进行。原生 shell（Windows 使用 PowerShell）、父会话启用的文件型工具扩展、skills 和 MCP 在 worker 的 SDK 会话中加载；进程内临时工具没有可重新加载的源码时不能自动克隆。是否能直接理解图片依赖执行模型。

执行任务使用 Git worktree 隔离。**需要安装 Git，但不需要远程仓库，也不需要用户事先初始化或提交**：

- 已有提交的仓库直接使用，包括没有远程地址的本地仓库；不会自动提交它的未提交修改，也不改变暂存区。
- 开启 AUTO 或运行 `/delegation repo` 即允许准备首次本地基线。普通目录自动执行本地初始化；已有仓库尚无提交时保留当前分支并创建基线。不弹设置对话框，无交互界面也可使用；重复开启不会重复提交。
- 默认不添加或联系远程仓库，即使已有 `origin` 也不会自动 fetch/pull/push，离线可用。
- 优先使用已有 Git 用户名和邮箱。缺少的字段仅在此次基线提交命令中回退为 `Pi Delegation <pi-delegation@localhost>`，不写入仓库或全局身份配置。
- 首次提交遵循现有 `.gitignore`；没有该文件时会创建 `node_modules/`、`.pi/`、`.env`、`.env.*`（保留 `.env.example`）、`*.pem`、`*.key` 等忽略项。已有暂存文件仍会进入基线；自动准备不是秘密扫描器，开启前请把项目特有的敏感文件加入忽略规则。
- 可选：仅在尚无本地提交时，显式运行 `/delegation repo <仓库地址>` 才请求确认并导入远程历史。地址必须可访问，也支持本地 Git 仓库绝对路径；已有 `origin` 不会被覆盖。导入会补充本地缺少的文件，保留本地同名内容，不推送。取消确认不修改项目；无交互界面拒绝远程导入。远程含子模块时请先自行克隆和初始化。
- 恢复 AUTO 的会话在首次派发时同样检查本地基线。缺少 Git、权限不足或仓库损坏时明确报错，不会通过猜测远程地址解决。

准备完成后，每个执行任务从实际开工时的父工作快照创建独立分支和工作树：

```text
<仓库相邻目录>/<仓库名>-pi-workers/t-xxxxxxxx
pi-delegation/t-xxxxxxxx
```

在临时 index 中从父暂存区出发采集**磁盘上的工作版本**：包括已跟踪文件的修改和删除，以及未被 Git 忽略的新增文件；不会改变父 HEAD 或暂存区。忽略的依赖、构建产物、子模块内部等不递归打包，可从父目录按需读取。`parentHead` 是父提交，`base` 是私有工作快照，只有 `base..deliveryCommit` 是交付。快照和交付保存在本地 Git 对象库与 worker 分支；不要把私有任务分支随 `push --all` 发布。

macOS/APFS 和支持 reflink 的 Linux 文件系统优先使用原生写时复制：相邻的 `<仓库名>-pi-workers/.pi-delegation-cow-v1/` 最多保留一份完整基线，由 Git 从固定提交生成；并行任务独立持有文件和 Git 索引，未改数据共享磁盘块，不是硬链接。切换提交用种子自己的索引增量更新，共同文件仍共享原来的数据块；中断的种子不会复用。已有 worker 不受影响。冷启动仍要检出一次，且每个任务仍有目录元数据和独立构建产物。没有 Python 3、文件系统不支持、Windows 或稀疏检出时用普通 Git；权限/空间错误不静默重试。`delegate_status` 的 `checkout.mode` / `reason` 记录准备方式。宿主设置 `PI_DELEGATION_CHECKOUT=git` 可强制普通 Git，`PI_DELEGATION_CHECKOUT_TIMEOUT_MS` 可改独立准备预算（默认 900000，即 15 分钟；1000–3600000）。预算覆盖等待种子和实际复制；取消会中止准备，不占 worker 的 30 分钟执行时间。

主模型审查 `git diff <base>..<deliveryCommit>` 与验收输出，再用 `delegate_review merge`。同一父工作树的派工集成跨进程排队。干净提交仍可按分支集成；有私有基线或父工作区有改动时，以任务基线、父当前文件、交付提交做三方合并（Git 2.38+），检查待写路径版本，只应用增量，不暂存、不把私有快照并入父历史。冲突不写入父目录；检查父分支、Git 操作状态或版本失败时停下复核。完成通知后在父目录跑集成验证，再 `accept`；工作区交付验收时重新核对涉及路径。如果宿主崩溃遗留 `<git-dir>/pi-delegation-integrate.lock`，先检查文件和任务，确认无集成进行后才移除该空目录。外部编辑器不遵守这个锁：有冲突时不要强制重试或覆盖。旧任务保持原有集成合同。

执行模型提交后，插件检查变更范围，独立运行 spec 中的验收命令，再检查一次范围。通过后状态为 **待验收**。主模型必须读取实际 diff、检查结果和集成行为，才能调用 `delegate_review`。代码正确性、测试充分性和业务标准仍需主模型判断。

文件工具对范围和逃逸符号链接进行拦截；运行后检查 tracked/untracked diff。**工作树不是操作系统沙箱**，实施任务的 bash 与检查命令仍具有 Pi 进程的本机权限，忽略文件及外部写入不受 Git diff 全面保护。此插件适用于可信项目的协作约束，不能用来执行不可信代码。调查任务不提供 edit/write，shell 可用于查询或测试；任务结束仍检查项目有无写入。

## 统计与恢复

聊天页原生可展开的彩色文字树显示：主模型 → 执行任务、真实模型、运行/验证/等待依赖/阻塞/待验收/已验收状态、输入/输出/缓存 token、执行耗时和阻塞原因。显示最近 12 个任务；完整记录可用 `/delegation status` 查看。它不是任意 React 面板或可拖拽节点图，也不依赖 Pi Web 内置 Agents 抽屉。

- 用量读取 Pi assistant 消息返回的 usage；流式响应结束后结算，不猜测实时 token 或费用。主会话统计包含其已有消息；模型切换后按实际模型分别保留记录。未被提供方返回的计费、父会话压缩等额外请求不在统计内。
- 执行时间包含模型、工具和独立验证；阻塞、排队、等待验收时停止计时。多个并行任务的累计执行时间不等于墙钟时间。主会话计时从插件加载后开始。
- 执行会话禁用自动压缩与 agent 自动重试，不限制模型轮次。30 分钟仍未交付时进入上述强制报告检查点；提交正式报告后则直接结束本段执行，无额外“收尾”调用。
- 每个执行会话发送自己的 `x-session-affinity`，值为该 Pi session ID。父子关系另存元数据，不复用父会话 ID。
- 正常关闭会中止执行任务；异常重启按最近检查点恢复统计并标记中断，不自动重放可能有副作用的任务。Pi Web liveness 接口用于避免后台任务被当作空闲会话释放。

状态位于 `~/.pi/agent/pi-delegation/`（尊重 `PI_CODING_AGENT_DIR`）：`config.json` 是默认偏好，`runs/` 是父会话状态，`specs/` 是任务书，`sessions/` 是子会话记录。默认目录 0700、数据文件 0600。不要把运行记录和凭据打包发布。

可在本仓库 Pi Web 顶部的 **插件 → Delegation** 面板配置执行模型、并发上限、任务树，以及高级配置中的思考级别和验收超时（界面单位为秒）。面板分为“当前会话”和“新会话默认值”：前者只修改当前主聊天会话，后者与 CLI 共用 `config.json`，不会改变已打开的会话，且不能默认开启 AUTO。新聊天点击“应用”时才初始化会话、连接原生对话框；不发送聊天消息、不请求模型。未加载新接口的旧插件需更新并在空闲时重载；单纯保存配置文件不会更新已有运行时。

**更新原生插件代码**：在插件 → Delegation → 当前会话点「重载插件代码」。与只读配置的「刷新」不同，它调用当前会话的原生扩展 reload，不新建聊天、不请求模型、不重启或重建 Web。等待主任务及运行中/排队的子任务结束后再点。面板确认新运行实例的内容指纹与磁盘一致才提示成功；原有 `blocked` 记录不会自动重跑。首次可从无指纹的旧版迁移。此操作也重载本会话的其他 Pi 扩展，不是运行中 worker 的无缝迁移。CLI 可在空闲时 `/reload`。

`extensions/entry.ts` 在实例化时读取安装包 `extensions/` 和 `lib/` 的运行源码；按内容指纹在进程私有临时目录保存不可变副本。同一指纹复用，不同指纹的传递依赖有不同模块 URL，避免 Node 缓存旧 `.mjs`。第三方 SDK、Web 宿主和插件入口引导代码不属于可切换的运行源码。源码导入失败时面板报错，支持预检的实例继续用已加载版本。

开启 AUTO 保留仓库检查，但缺少基线时自动完成纯本地准备，不再弹确认框；准备失败不会应用同次表单的配置更改。模型和预算只影响之后创建的任务，已有任务保持自己的快照。刷新可读取命令行或其他窗口的更改；保存时检查配置版本，防止用旧表单覆盖新配置。Git 准备和任务停止保留原来的语义，停止任务后的结果通知仍遵循 AUTO 工作流。面板不自动启用、安装或卸载插件，也不改主模型。

CLI 原有命令保持兼容，新增 `/delegation thinking low` 和 `/delegation timeout 600`（秒），与 Web 共用字段校验。`execThinking` 默认 low；`taskTimeoutMs`（10000–3600000 毫秒，默认 10 分钟）只控制提交后的验收，不改变 worker 的 30 分钟检查点。旧 `maxTurns` 被忽略，CLI 和 Web 都不会设置回合上限。并发数范围为 1–8。

宿主配置适配通过 `pi-delegation/settings` 的版本化、逐会话注册表连接，仅在 `session_start` 后注册，关闭时移除。它不是 Pi 的通用扩展 UI API；Web 将变更置于会话命令生命周期内，以保留 Stop、重载、复制和本地重启保护。

## 安装、迁移、卸载

需要 Node.js >=22.19、Git、Pi Agent >=1.5.0。本仓库的开发验证基线为 Pi Agent 1.5.2 / Pi Web `@agegr/pi-web@0.17.0`，此前也验证过 1.5.0 / 0.15.0。目标机器自行配置 Pi 模型和密钥。

把发行压缩包解压到长期保留的目录，再安装该目录；macOS/Linux 示例：

```sh
mkdir -p ~/.pi/agent/local-packages/pi-delegation
tar -xzf pi-delegation-0.1.0.tgz -C ~/.pi/agent/local-packages/pi-delegation --strip-components=1
pi install ~/.pi/agent/local-packages/pi-delegation
```

Windows 用同样的流程解压到固定目录，再运行 `pi install C:\path\to\pi-delegation`。路径使用 Node 跨平台 API，但 Windows 的进程树取消语义尚未实机验证。包没有凭据、个人路径或硬编码模型。不要执行 `npm install` 来复制宿主 Pi 依赖；宿主提供 SDK 和 Typebox。

安装/更新后，在空闲时重启 Pi Web 服务并刷新浏览器，或者使用宿主支持的扩展重载。设置执行模型，再在所需会话开启 AUTO。原来的 Mac App 入口无需修改。

卸载先关闭委派并等待/停止任务，再运行 `pi remove <当初安装的目录路径>`，重载宿主。插件不会删除任务工作树。需要清理时先查看 diff、完成集成，再用 `git worktree remove <任务工作树>`（不使用强制参数）；未合并分支和运行记录保留，避免误删成果。

`npm test` 运行无需网络、无需密钥的核心与 Git 初始化测试（使用本地临时仓库），覆盖无弹窗本地准备和显式远程导入的确认/取消。`npm run test:integration` 使用真实 SDK 与本地模拟服务，包含自动本地基线、重复开启和随后委派的完整流程；付费提供方验证通过显式启用的 `npm run test:live` 运行。所有测试源码均在 `test/`，仓库不携带本机认证配置。

## 实践来源

采用简明的 orchestrator-workers、明确边界、最少必要上下文、执行检查和独立验收：

- [Anthropic: Building effective agents](https://www.anthropic.com/research/building-effective-agents)
- [Anthropic: Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Anthropic: Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
- [Cursor: Scaling agents](https://cursor.com/blog/scaling-agents)

这些实践不保证每个工程都更省钱。是否委派应比较 spec、协调和验收开销与可并行工作量，结合实际 token 与墙钟时间调整。
