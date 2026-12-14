# Pi Delegation

多模型异步并行委派插件：为主模型提供一件低摩擦的并行工具——（1）提高并行度，（2）把主线之外的工作卸载给子 agent，避免消耗和污染主模型上下文。是否启用、如何拆分、任务描述写多细，全部由主模型自主决定。

维护位置：[`bladekissshot/my_pi_agent` 的 `plugins/delegation`](https://github.com/bladekissshot/my_pi_agent/tree/main/plugins/delegation)。开发与测试见[维护说明](docs/MAINTAINING.md)，任务示例见 [docs/spec-example.md](docs/spec-example.md)。

```sh
pi install ./plugins/delegation
```

## 设计原则

1. **主模型自主决策，低摩擦派工。** `delegate_task` 仅要求 `prompt`（一段话即可），`name`、`readonly`、`checks`、`paths`、`dependsOn`、`cwd`、`context` 全部可选。执行模型和思考级别只能由用户配置，主模型不能按任务覆盖。
2. **主子彻底解耦，绝不打断主模型。** `delegate_task` 立即返回，子 agent 运行或完成时**不会**通过 `steer` / `followUp` 打断或自动唤醒主模型。机械调度器独立负责并发排队、依赖自动流转（前置 `done` 即启动下游）、超时终止、异常处理与可选 `checks` 自动修复。
3. **文件驱动与状态全透明。** 每个子任务的结果、改动文件、检查结果、异常/超时现场与 `sessionFile` 指针自动写入 `sub_agent/{task_name}/report.md`，总览实时原子更新在 `sub_agent/INDEX.md`。主模型在下一轮自然开始时即可透明看到调度器状态，自行决定是否查看报告、何时查看、用 `delegate_steer` 续做，或另派异常排查子 agent。插件不会擅自改写已有 Git 仓库的忽略规则。
4. **不做信息隔离，工具层解决并发写冲突。**
   - 子 agent 与主模型在**同一个工作区**工作，拥有相同工具、扩展、skills 与 MCP，并可通过 `team_context` 读取主会话与同伴状态；`readonly: true` 自动禁用 `edit`/`write`。
   - 整文件 `write` 做乐观并发检查；子 agent 禁止运行改写工作树/索引/分支的 git 命令；同 `cwd` 下的自动 `checks` 命令串行排队避免互相污染。

## 使用

在 Pi Web 消息框输入 `/delegation` 打开设置，或在 **插件 → Delegation** 面板里配置。

```text
/delegation exec modelhub/deepseek-flash   # 子任务执行模型
/delegation thinking high                  # 子任务思考级别
/delegation auto                           # 开启（同时作为新会话默认值）
/delegation limit 8                        # 并发上限 1–32
/delegation timeout 1800                   # 单次运行时间预算（秒）
/delegation status
/delegation stop <task-id|name>
/delegation off
```

## 工作流

| 主模型工具 | 作用 |
|---|---|
| `delegate_task` | 一次派出一个或多个异步子任务：仅 `prompt` 必填；可选 `name`、`readonly`、`checks`、`paths`、`dependsOn`、`cwd`、`context`。立即返回任务信息与报告路径 `sub_agent/{name}/report.md`。 |
| `delegate_status` | 查看调度器透明状态与任务详情（`status`、`reportPath`、`sessionFile`、`changedFiles`、`checks`、`reason` 等）；可选 `wait=true`（`waitMode: "any" \| "all"`）在主模型需要汇总时主动等待。 |
| `delegate_steer` | `message`：向运行中的子 agent 发引导，或在原会话上下文中恢复 `done`/`blocked`/`failed`/`timeout`/`interrupted` 任务继续处理；`stop`：取消任务。支持任务 ID 或名称。 |
| `team_board` | 可选的共享笔记 `TeamBoard.MD`，主模型和子 agent 都可读写。 |

新任务、排队任务启动和旧任务恢复时，均使用当前会话配置的执行模型和思考级别。已在运行的任务不会中途切换。若模型不可用或不支持所选思考级别，任务不会自动改用其他配置。

任务状态：`queued`/`waiting`（等依赖）→ `running` →（可选 `checking`，失败自动返工最多 2 次）→ `done` / `failed` / `timeout` / `blocked` / `cancelled`。

## 统计与恢复

任务树显示每个任务的状态、模型、当前动作/报告路径、已结算 token 和执行时间。运行记录在 `<agentDir>/pi-delegation/runs/<session>.json`，worker 会话保存在 `<agentDir>/pi-delegation/sessions/`；宿主重启后未完成任务标记为 `interrupted` 并更新 `report.md` 与 `INDEX.md`，发消息即可从原会话继续。Pi Web 在有任务运行或排队时不会因空闲回收主会话。

## 安装、更新、卸载

需要 Node.js >=22.19、Pi Agent >=1.5.0；不需要 Git。安装后在空闲会话点 **插件 → Delegation → 重载插件代码**，或新开会话即可使用新代码，无需重新构建 Pi Web。卸载前先 `/delegation off` 并等待或停止任务，再 `pi remove <安装路径>`。
