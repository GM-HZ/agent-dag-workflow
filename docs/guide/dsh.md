# DSH / Canvas 快速开始

在 DeepSeek Harness 的 Web profile 装入同一个 npm 包，然后打开 Web UI。

```bash
dsh plugin --profile web add @gm-hz/agent-dag-workflow
dsh web
```

1. 打开一个顶层 Agent 会话，点击右下角的「工作流」。如果入口灰显，先选中一个会话。
2. 选择可运行示例，使用已填入的输入试运行。经典入门示例会原样返回输入消息，无需外部 Tool。
3. 查看结果并复制 Run ID。之后可以在运行历史中重新打开轨迹，核对节点状态和最终输出。

可在 Canvas 保存草稿、试运行，再单独确认发布。Agent 也可以通过 `workflow-builder` Skill 修改同一份 Workflow。宿主 Tool 在当前 DSH 会话里授权，权限和凭据沿用 DSH 配置。

想体验失败定位和离线回归，可以导入有基线与修复候选的订单例子。 [订单回归示例](../examples/order-normalization)

## 查找失败记录与草稿试跑（开发版）

告诉 Agent「帮我查最近一次失败的订单整理，给我运行编号和原因，先不要重跑」。原生工具 `workflow_runs` 按更新时间倒序返回最近的运行摘要，支持 `status`、精确流程 `id`、名称关键词 `query`、毫秒时间戳 `from` 和 `through`，最多 10 条。失败节点和错误码取自日志。出于隐私考虑，跨会话不会返回任意错误原文、输入、输出或密钥。形如 `dag-idem-…` 的值也是 Run ID。

默认只能查询当前执行身份的记录。私人独占的 DSH 环境可选择跨会话摘要。将以下内容保存为 `personal.yml`，然后用 `dsh web --patch ./personal.yml` 启动。若使用自定义路径，请保留原数据库路径。DSH 覆盖配置时会替换整个 config。

```yaml
- id: gm-hz-agent-dag-workflow
  config:
    databasePath: !!js dshHomePath('agent-dag-workflow/workflows.db')
    historyScope: personal
```

此配置允许访问同一数据库的 DSH 会话查询其他会话的流程名、运行编号、状态和诊断摘要。共享环境请保留默认 `session`，不要启用个人模式。摘要中 `owned: false` 表示完整读取、恢复和取消仍需原身份。CLI、触发器及其他宿主的记录不会因此开放。

保存草稿后调用 `workflow_draft_test({id, expectedRevision, inputs})`。同一身份下相同模板语义与输入的试跑复用已有记录。需要有意重新试跑时显式给出新的 `idempotencyKey`。涉及外部能力时需用户授权并传入 `allowLive: true`。试跑后直接使用返回的 Run ID 核对结果，避免从 CLI 再跑一遍。
