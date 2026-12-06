# 任务示例

AUTO 下主模型自由决定是否委派、拆多细以及写多详细。`delegate_task` **只有 `prompt` 必填**（一句话即可），其余全部可选。

## 最简用法（一段话直接派出）

```json
{
  "tasks": [
    { "prompt": "查清楚 packages/ai 里 google-generative-ai 对 timeoutMs 和 onResponse 的处理并写出结论", "readonly": true },
    { "prompt": "在 src/csv.mjs 实现 parseCsv/stringifyCsv（支持引号、转义、换行）并补测试" }
  ]
}
```

## 完整用法（带目录名、自动检查与依赖流水线）

```json
{
  "tasks": [
    {
      "name": "csv-module",
      "prompt": "在 src/csv.mjs 实现 parseCsv(text) 与 stringifyCsv(rows)：支持引号字段、双引号转义、字段内逗号和换行；导出为 ESM，在 test/csv.test.mjs 补齐测试。",
      "checks": ["node --test test/csv.test.mjs"],
      "paths": ["src/csv.mjs", "test/csv.test.mjs"]
    },
    {
      "name": "roman-module",
      "prompt": "在 src/roman.mjs 实现 toRoman(n)/fromRoman(s)，范围 1..3999，非法输入抛 RangeError/TypeError，并补测试。",
      "checks": ["node --test test/roman.test.mjs"],
      "paths": ["src/roman.mjs", "test/roman.test.mjs"],
      "model": "modelhub/deepseek-flash"
    },
    {
      "name": "readme-docs",
      "prompt": "根据 src/ 下已完成模块的导出，补充 README.md 的 API 文档与示例。",
      "paths": ["README.md"],
      "dependsOn": ["csv-module", "roman-module"]
    }
  ]
}
```

- 每个子任务的结论、改动文件、检查输出及异常/超时诊断都会自动写入 `sub_agent/{name}/report.md`，总览见 `sub_agent/INDEX.md`。
- `dependsOn` 在前置任务 `done` 后由调度器自动启动（无需主模型手动审批），并把前置报告路径传给下游。
- `readonly: true` 会禁用 `edit`/`write` 工具，适合纯调研、审计、排查异常等任务。
- `checks` 为可选的自动检查命令（同 `cwd` 下串行执行防互踩，失败自动退回子 agent 修复最多 2 次）。
