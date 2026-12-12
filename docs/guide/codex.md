# Codex、Skill 与 MCP

核心原则是：有 CLI 就不启动 MCP；Workflow 多寡不应转化为常驻上下文成本。

## Codex Plugin

> 1.1.0 支持 `skill install`。状态检查、更新和草稿试跑需要开发版。以下简写 `adw` 在本地项目中用 `npm exec --no -- adw` 执行。

在现有 npm 项目根目录执行。`skill install` 会把入口和按需参考文件一起安装到项目的 `.agents/skills`。同样的文件会被复用，已有的不同内容会保留。升级项目 npm 依赖后，运行 `npm exec --no -- adw skill status` 对比已安装版本、包内版本和文件摘要。

```bash
npm install @gm-hz/agent-dag-workflow
npm exec --no -- adw skill install
npm exec --no -- adw doctor
```

状态为 `outdated` 时，执行 `npm exec --no -- adw skill update` 同步到本地包内版本。每次替换都会在 `.agents` 下保留旧目录，路径见 `backupPath`。遇到 `modified` 或 `unmanaged` 时先核对本地修改，确认要替换再执行 `skill update --backup`。旧版未记录版本且内容完全一致时，状态为 `current`，安装版本显示为 `null`。这些命令只管理当前项目中的 Skill。

从这个项目打开新的 Codex 会话。第一次可以输入 `用 $workflow-builder 运行内置订单示例，告诉我总金额和 Run ID`。预期总金额为 `100`。CLI 就从项目的 npm 安装中调用，Skill 按需读取。

从源码开发 Plugin 时，也可以安装本地 marketplace。

```bash
codex plugin marketplace add "$PWD/integrations/codex"
codex plugin add agent-dag-workflow@agent-dag-workflow-local
```

## 核对输入与找回运行

已知发布修订且已有输入文件时，可以直接校验。需要发现修订时先用 `adw search "order average" --compact`。空格分隔的词必须都出现在同一流程最新发布修订的 ID、名称或说明中。未找到时试一个关键词。需要构造输入时再用 `adw describe orders@1 --view schema`。以下命令接续快速入门中已发布的订单流程。

```bash
adw validate orders@1 --input input.json --strict
adw run orders@1 --input input.json --idempotency-key batch-001
adw run-get --idempotency-key batch-001 --compact
```

校验失败时停止并检查诊断。每笔独立请求使用自己的键。响应丢失时只执行最后一条查询，沿用原来的数据库与身份。只有精确匹配才会返回 `matchedBy: "idempotencyKey"`。已知 Run ID 时用 `adw run-get RUN_ID --compact`。无结果时先核对身份与存储，外部调用结果不明确时由操作者决定下一步。

MCP 和 DSH 都能用 `workflow_search` 查找发布修订。MCP 的 `workflow_describe` 支持 `{ref, view: "validation", inputs}`。DSH 则使用 `workflow_validate({id, revision, inputs})`。两者都可用 `workflow_run_get` 传入 `runId` 或 `idempotencyKey` 之一查询。DSH 默认身份绑定当前 Agent，跨会话恢复取决于宿主提供的稳定身份映射。

Skill 入口负责接入选择和权限边界。运行、创作、排障与证据各有按需参考，执行仍由 CLI 或宿主完成。

## 完整 Codex 访问回归

仓库内 9 个 Example 会经过真实 Plugin wrapper：

```bash
pnpm examples:codex
```

回归同时覆盖创作和调用路径：

```text
validate → draft put → publish
→ search → describe → run → run-get → trace
```

确定性 Host 不联网，适合 CI。它验证的是 Plugin/Skill 使用的访问契约，不把随机模型质量伪装成稳定测试。

## MCP-only Agent

没有本地命令能力时，从现有项目启动固定 Gateway。用配置文件的绝对路径将它指向同一个项目，也可以先用 `--doctor` 核对数据库和执行身份。

```bash
npm exec --no -- agent-workflow-mcp --config "$PWD/.agent-dag-workflow.json" --doctor
npm exec --no -- agent-workflow-mcp --config "$PWD/.agent-dag-workflow.json" --profile invoke
```

在 MCP 客户端中配置命令时，命令、包和配置应指向同一个项目。从其他工作目录启动时，可直接在参数中指定包内 `lib/mcp-cli.js` 的绝对路径。显式使用 `--config` 后，默认执行身份与 CLI 一样是 `cli:local`。也可以在配置中设置 `authorityRef`，或使用 `--authority` 覆盖。没有 `--config` 的独立实例继续使用 `mcp:local` 默认身份。配置可以引用 JavaScript Host，只选用你信任的项目配置。

`invoke` 始终只有六个 Tool。Agent 先搜索并描述选中的 Workflow，再按需读取其 Schema；不会为每个流程注册新 MCP Tool。
