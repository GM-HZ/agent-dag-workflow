# 创作与发布 Workflow

Workflow 是可调用、可发布、可恢复的实体，不是一次性的 Agent Prompt。

## 从可运行的模板开始

按 [快速开始](./quickstart) 生成并跑通 `orders@1`。打开生成的 `workflow.json`，可以看到完整的输入与输出 Schema、固定的边，以及负责订单整理的 `normalize` 节点。先改 `input.json` 运行几次，再尝试调整 `normalize.with.source` 的汇总格式。完整字段见仓库的 `spec/workflow-template-v1.md`。

## 用自然语言创建草稿

> 以下 `draft test` 和 `sumDecimal` 需要开发版。1.1.0 只支持校验、保存草稿和发布后运行。

安装 [项目 Skill](./codex) 后，可以向 Agent 提出这样的请求。

> 把仓位库存汇总做成可复用的工作流。输入 bins 数组，每项包含 sku、units 和 active。返回仓位总数、启用仓位的库存总数和 SKU 列表。用一个启用仓位和一个停用仓位校验、保存草稿并试跑。先不要发布。

Agent 负责理解需求和编写 JSON。可先搜索已有发布修订，核对输入、输出和副作用后复用。需要新建时，用 `draft put FILE` 保存并取得草稿修订号。CLI 的 `draft test` 会校验输入并产生可追踪的真实运行，既不发布也不改变草稿。外部节点默认被拦截，只有确认允许真实调用后才能加 `--allow-live`，宿主权限仍然生效。

同一执行身份下，默认复用相同模板语义和输入的试跑记录，包括失败记录。需要有意重新试跑时使用新的 `--idempotency-key`，请求丢失时沿用原键。发布修订仍然按普通运行规则执行。

金额求和可用 `sumDecimal(mapGet(input.orders, "amount"), 2)`。先按分累加，再返回元。超过两位小数会报错。空数组返回零，计算平均值前还需要单独判断分母是否为零。

## 节点选择

| 需求 | 使用 |
| --- | --- |
| 纯 JSON map/filter/sort | `core.script@1` |
| 选择静态分支 | `core.condition@1` |
| 每项调用外部能力 | `core.foreach@1` |
| 调用 Host Tool | `tool.call@1` |
| 调用 Host Agent | `agent.run@1` |
| 等待人工决定 | `human.approval@1` |
| 复用固定流程修订 | `workflow.call@1` |

Script 没有网络、文件、环境变量、密钥或 `eval`。外部结果必须声明 `expects`，并在进入 Journal 前完成 Schema 校验。

## 校验并发布一次修改

在快速开始创建的项目里修改 `workflow.json`，保持 `metadata.id` 为 `orders`。下面假设现有草稿修订是 `1`。

```bash
npm exec -- adw validate workflow.json --input input.json --strict
npm exec -- adw diff orders workflow.json
npm exec -- adw draft put workflow.json --expected 1
npm exec -- adw draft test orders --expected 2 --input input.json
# 核对结果并确认发布后再继续
npm exec -- adw publish orders --expected 2
npm exec -- adw run orders@2 --input input.json
```

后续更新用 `draft get orders --view summary` 确认当前草稿修订，保存后以返回的修订运行 `publish`。已发布的 `orders@1` 仍可调用。Tool 名、子 Workflow 修订和依赖必须在模板中固定声明。

`validate` 只做检查。传 `--input input.json` 或 `--input-json '{}'` 时，还会检查输入与宿主能力。使用 `--strict` 时，错误返回非零退出码，适合脚本和 CI。可以通过 `--input -` 从 stdin 读取输入，或把模板文件设为 `-` 从 stdin 读取模板。

## 从不同目录打开同一个项目

CLI 从当前目录向上查找最近的 `.agent-dag-workflow.json`，到 Git 工作区根目录或文件系统根目录为止。若当前目录已有独立数据库且没有自己的配置，则保留该数据库。`--config` 可以从任何目录指定项目配置。配置文件里的相对路径以配置目录为准。

单独使用 `--db` 会选择该数据库并跳过自动查找。显式传入 `--config` 后，`--db`、`--host` 与 `--authority` 可以覆盖配置值，`--db` 和 `--host` 的相对路径仍以配置目录为准。自动发现的配置如果含 `hostModule`，需要用 `--config` 或 `--host` 显式选择后才会加载代码。`adw doctor` 会显示数据库、配置来源、宿主模块和执行身份。
