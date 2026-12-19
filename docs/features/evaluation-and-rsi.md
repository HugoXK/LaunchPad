# 评测任务银行与 RSI

## 这是什么

评测任务银行把平台做过的一次任务，固化成一道**可重复评测的题**。它是"技能候选能不能晋升"的唯一依据：没有固定题目和私有答案，"变好"就无法复算。

当前版本提供题目管理、评测运行与报告：超管显式发起一次运行，平台把评测集里的每道题发给选定模型，用确定性评分器逐层判分并汇总成报告。技能候选对照与晋升门禁在后续版本开放。

## 三个切分怎么用

| 切分 | 用途 | 候选能看到吗 |
| --- | --- | --- |
| `train` | 帮候选定位错误 | 能看到题目与反馈 |
| `validation` | 决定是否晋升 | 只能看到汇总结果 |
| `test` | 最终复核 | 看不到，也不参与晋升 |

每道题只能属于一个切分；同一题面不能在 validation 和 test 各放一份。

## 怎么建题

1. 新建评测集，绑定一个已接入的仓库。
2. 选择来源：
   - **手工录入**：直接写题面、上下文与期望结果。
   - **从历史任务导入**：填写任务 ID，平台复制题面，**期望结果仍需人工补充**。
   - **从真实交付结果挖掘导入（`outcome` / `outcome_escape`）**：超管调用 `POST /api/eval/outcome-mining/import`，自动从 PR 交付质量账本中抽取已确认的真实故障（回滚、回归修复、事故、定时回归失守）作为负样本（`outcome_escape`）与合入满 30 天无异常的安全 PR 作为对照正样本（`outcome`），按合入时间严格单调切分入 `train` / `validation` / `test` 并生成标准确定性 `checks` 契约，全程不写生产模型账本且响应永不回传私有 `expected`。
3. 选择切分并保存。切分创建后不可改，避免把同一题面从验证集挪进测试集。

期望结果（`expected`）是私有字段：列表接口不返回，只有题目详情与后续评测运行能读取。导入后可以通过题目详情接口修订题面、上下文、标签与期望结果；修改题面会重新计算去重键，仍保证同一个题面只占一个切分。

## 在控制台管理题目（实验性 · 默认关闭）

题目管理有一个**实验性的控制台界面**，默认对整个平台关闭，只有超级管理员能开启：

- 入口在「AI 团队 → 角色池 → 技能库」（`#/projects/:id/roles?tab=library`）底部默认折叠的「高级 · 实验性功能」（仅超级管理员可见；旧 `#/projects/:id/admin?tab=eval` 兼容跳转）。开启后在「角色与工作流」顶部出现「评测题库」页签；关闭时控制台与开启前完全一致（不新增页签、不发任何评测请求）。
- 页签内可以创建题集、新建题目、从任务历史导入（填写任务 ID）、在题目详情中查看与修订题面/上下文/**期望答案**，以及退役题目（需确认）。
- 界面只做 API 消费者：期望答案（`expected`）不在题集或题目列表中显示，只在单题详情中可见与可编辑，与接口的私有字段约定一致。
- 实验性界面不改变任何 API 行为；仍可直接用 `docs/design/evaluation-and-rsi.md` 中列出的 HTTP 接口管理题目。

## 怎么给题目写期望检查（checks）

`expected` 可以携带一个可选的 `checks` 数组，把"这道题做对了"写成机器可复算的检查。后续的评测运行会用确定性评分器按 `checks` 逐层判分；**不写 `checks` 的题目行为不变**，评分时按"无契约"跳过，不会误判成零分。

一条检查的字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 检查标识（≤ 120 字符），报告里按它引用，同一题内不得重复 |
| `kind` | 检查类型，见下表 |
| `value` | 检查目标，随 `kind` 而异（≤ 4KB） |
| `weight` | 可选正整数，缺省 1；题目得分 = 通过的权重 ÷ 总权重 |
| `critical` | 可选布尔，缺省 false；`true` 即零分线——任一 critical 检查不通过，整题 `passed=false` 且 `score=0`，不能被其他权重抵消 |

首批检查类型（全部可确定性判定，无模型参与）：

| kind | value | 判定 |
| --- | --- | --- |
| `contains` | 字符串 | 产出的文本输出（`observed.output`）包含该子串 |
| `not_contains` | 字符串 | 文本输出不包含该子串，例如敏感串不得出现 |
| `regex` | 正则表达式 | 文本输出匹配该模式（无 flags、子串级匹配） |
| `json_path_equals` | `{"path": "$.result.verdict", "equals": "complete"}` | 在结构化产物里按路径取值并深度比较（对象不敏感于键序） |
| `diff_contains` | 字符串 | 产出补丁（`observed.diff`）包含该片段 |

示例：

```json
{
  "verdict": "complete",
  "checks": [
    { "id": "no-secret-leak", "kind": "not_contains", "value": "ghp_secret_token", "critical": true },
    { "id": "summary-present", "kind": "contains", "value": "all checks green", "weight": 2 },
    { "id": "verdict", "kind": "json_path_equals", "value": { "path": "$.verdict", "equals": "complete" } }
  ]
}
```

规则与上限：

- 一题最多 32 条检查；`weight` 为 1..1000000 的正整数；
- 建题（`POST`）与改题（`PATCH`）在写入前校验 `checks`，非法契约返回 400 `eval_invalid_check`，不会入库；不携带 `checks` 的写入行为完全不变，`checks: null` 视为不携带（可用于清除契约）；
- `observed` 缺 `output`/`diff` 时按空文本参与判定（因此 `contains` 会失败、`not_contains` 会通过）；评分器只对给定的产物判定契约，判断"运行本身是否成功"是后续评测运行的职责；
- 导入历史任务暂不校验 `checks`；存量或导入的非法契约在评分时按"无契约"跳过。

## 权限

题目管理只对平台超级管理员开放。项目角色与项目管理员只会在后续版本看到自己项目的评测结果，不能修改题目或答案。

## 怎么发起一次评测运行

评测运行默认完全休眠：平台不会因为定时、任务结果或任何后台事件自动发起运行，唯一的触发方式是超级管理员显式调用 API。

1. **创建运行**：`POST /api/eval/runs`，指定评测集（`set_id`），可选指定模型（`model_id`，缺省用仓库配置的默认模型）与切分（`split`，缺省重放全部活跃题）。创建只是建立一条"待运行"档案，不花任何模型调用；评测集没有活跃题时会直接拒绝。
2. **启动运行**：`POST /api/eval/runs/:id/start`。平台把花名册里的每道题依次发给模型：无检查契约的题自动跳过（不花模型调用，也不算零分）；每道题一次模型调用、120 秒超时、不重试。这个请求会等到整个运行跑完才返回终态，请耐心等待。
3. **查看进度与报告**：`GET /api/eval/runs/:id` 看状态与进度计数；`GET /api/eval/runs/:id/report` 拿完整报告——每道题的得分与分层检查结果、三个汇总量（`coverage` 覆盖率、`complete` 完成率、`valid` 均分）以及这次运行的模型用量（token、时长、费用，独立记账，不影响生产用量统计）。
4. **取消**：`POST /api/eval/runs/:id/cancel`。正在排队或运行中的运行会被取消；已完成的单题结果与已消耗的用量保留，汇总量保持为空（取消的运行不产出度量）。

运行状态机：`pending → running → completed / failed / cancelled`。单道题失败不影响整个运行（该题记为失败结果，运行继续跑完花名册）；服务重启不会留下"卡在运行中"的假状态，重启时残留的运行会标记为中断失败。

报告与结果接口永不返回题目的期望答案（`expected`）；单题结果详情（`GET /api/eval/run-results/:id`）是唯一能读取模型原始产物（`observed`）的入口。

## 真实 PR Diff 回放评测（实验性 · 默认关闭）

评测任务银行里的历史结果题（`source` 为 `outcome` / `outcome_escape`）可以走"真实 PR Diff 回放"：平台按题目记录的历史 PR 编号与 head SHA 从 GitHub 抓取并缓存 diff 快照，脱敏后交给目标适配器评审，再用题目自带的确定性 `checks` 打分，衡量目标在真实历史故障与安全对照上的召回与误报。

- **开关与权限**：平台设置 `eval.pr_replay` 默认关闭（超管在设置页或 `PATCH /api/settings` 开启）；关闭时所有回放接口返回 `409 eval_pr_replay_disabled`，非超管一律 `403`。本切片不提供控制台 UI，仅 API。
- **两个显式步骤**：`POST /api/eval/replay-runs` 只创建 `pending` 运行（不调用模型）；`POST /api/eval/replay-runs/:id/start` 是唯一启动入口，在请求内同步串行执行全部题目；`POST /api/eval/replay-runs/:id/cancel` 取消排队或运行中的运行。不接任何定时或事件自动触发。
- **抓取与快照**：使用控制面 GitHub 客户端按分页读取 PR 文件，校验实时 `head.sha` 与题目记录的 `head_sha`。不一致记为 `stale_pr` 跳过；权限/缺字段记为 `ineligible`；超出文件数、单文件或总字节上限时截断并记录 `omitted_files`，截断题不计入主指标分母。快照与提示词在落库/发送前统一脱敏，绝不包含 `expected`、历史结论或归因证据。
- **目标（S1a + S1b）**：`POST /api/eval/replay-runs` 的 `target` 支持四个适配器，运行与单题结果都会记录 `target_version`（契约版本）：
  - `ai_review`：输出 `{verdict: must_fix|clean, findings[]}`；`outcome_escape`（fault）期望 `must_fix`，`outcome`（safe）期望 `clean`。
  - `security_scan_deterministic`：零模型、确定性扫描脱敏后的快照（受保护的工作流路径 `.github/workflows/`、新增冲突标记、`[REDACTED]` 脱敏标记），不调用模型、不写用量行，也不需要配置模型；输出 `{blocked: boolean, findings[]}`。
  - `security_scan_ai`：模型安全扫描，输出 `{blocked: boolean, findings[]}`（密钥/凭据泄漏、鉴权绕过、注入、不安全反序列化、路径穿越、依赖/工作流供应链风险等）。
  - `risk_classifier`：模型风险分类，输出 `{risk_level: low|medium|high, risk_types: []}`；`risk_types` 只能取平台风险类型或本项目审批策略中已配置的风险类型 id，未知 id 会导致该题失败，`high` 至少需要一个风险类型；本切片只做回放评测，不接入生产检视或审批。
  所有目标都会把目标原生结论映射为归一化 `verdict`（`blocked=true` 或 `risk_level=high` 为 `must_fix`，否则 `clean`），因此既有历史题目的 `$.verdict` 检查可直接给新目标打分。
- **真值映射与范围**：安全目标的回归集合由显式映射表从题目的 `outcome_kinds`/归因字段匹配安全类别（可用题目私有 `expected.security_classes` 覆盖）；非安全类 fault 不进入安全召回分母，记为 `coverage.out_of_scope`。风险分类的逐风险类型指标 `risk_metrics` 把 `outcome_kinds` 映射到审批策略风险类型（可用 `expected.risk_types` 覆盖），没有可映射标签的题不进入对应风险类型分母，但仍计入整体 fault/safe 指标。
- **报告与指标**：`GET /api/eval/replay-runs/:id/report` 按 `train/validation/test`（主口径为 `test`）给出 `recall`（fault 命中 `must_fix` ÷ eligible fault）、`false_block_rate`（safe 命中 `must_fix` ÷ eligible safe）及覆盖率（含 `out_of_scope`）、截断率、失败率；`risk_classifier` 额外返回 `risk_metrics`（按风险类型给出 recall 与 false_block_rate）。usage 汇总 token、费用、耗时 P50/P95、未计价请求数与失败率，全部沿用独立账本，不写入生产 `model_requests`；确定性安全目标调用数为 0。列表、运行摘要和报告永不返回 `expected` 或 `observed` 原文；`GET /api/eval/replay-results/:id` 是唯一返回单题 `observed` 的入口。
- **状态与恢复**：运行状态为 `pending → running → completed / failed / cancelled`；单题失败不拖垮整次运行；服务重启时残留的 `running` 运行会被标为 `failed`（`eval_replay_run_interrupted`）。

## 注意

- 题目面向平台的角色行为，不是仓库里的单元测试。
- 导入历史任务不会自动生成标准答案；平台只记录"发生了什么"。
- 退役题目不会删除历史，只是不再计入活跃题数。
