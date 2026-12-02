# 评测任务银行与 RSI 运行账本

## 定位

评测任务银行（evaluation task bank）是 RSI（受限工件层的并行搜索与治理）的可复算地基。它把"一次成功或失败的历史任务"固化成一条可重复执行的 benchmark 题目，并把答案与题面分离。没有这一层，候选技能无法证明"更好"，任何自进化都只是漂移。

本模块在 LaunchPad 内只承担**多租户与账本**这一侧：

- 题目、运行、结果、用量与预算都进控制面 SQLite，按仓库隔离。
- 评分、Scope、快照与报告由固定版本的 CO-RSI 内核完成（见 [RSI 与 CO-RSI 的集成](rsi-co-rsi-integration.md)），LaunchPad 不自研评分器，也不重新推导可比性。
- 只由平台超管维护，属于平台基础设施，不对项目角色开放写接口。
- 题目面向**平台自身的角色行为**（如 Issue 交付、CI 排查、检视），不是仓库里的单元测试。

## 数据模型

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `eval_sets` | 一个仓库的一组评测题 | `repository_id` 外键到 `repositories`，删除仓库时级联清理 |
| `eval_tasks` | 单道题 | `split` 三选一；`task_key` 在 set 内唯一 |
| `eval_runs` | 一次冻结评测 | `target` 是待测角色工件；`planned_tasks` 是创建时冻结的题目 id 列表 |
| `eval_results` | 每道题的投影结果 | `(run_id, task_id, repetition)` 主键，重复写入幂等 |
| `eval_usage` | 逐次模型调用成本 | 只服务评测，不写生产 `model_requests` |
| `eval_budgets` | 每仓库每日预算 | `(repository_id, day)` 主键，按自然日累计 |
| `eval_candidates` | 候选改动与准入结论 | 父版本、结构化 diff、冻结 Scope、越界明细 |

`eval_tasks` 的公开字段是 `prompt` 与 `context`；`expected`、`allowed_paths` 与 `verify` 是 **benchmark 私有工件**，只由评测运行读取，任何列表接口都不返回。`verify` 由 sidecar 以控制面身份执行，因此题目维护等同控制面代码执行权限，只对平台超管开放。

- `allowed_paths`：agent 允许改动的路径；空列表表示"不允许任何改动"，不是"全部允许"。
- `verify`：benchmark 自己执行的校验命令（名称、命令、超时），agent 的自述永远不算分数。
- `expected`：随私有工件保存的期望结果，参与运行时身份；判定以 `allowed_paths` 与 `verify` 的观测结果为准。

### 运行工件

`eval_runs.target` 冻结本次要测的角色 bundle 与其 Scope：

```json
{
  "files": { "AGENTS.md": "# Role…", "skills/fix/SKILL.md": "# Fix…" },
  "scope": { "editable": ["AGENTS.md", "skills/**"], "no_access": [".git/**"] }
}
```

存内容而不是宿主路径，运行时可物化到控制面自己的临时目录，也保证同一 run 可复算。`AGENTS.md` 必须存在且非空；路径必须是规范的相对路径（拒绝 `..`、绝对路径、反斜杠与设备名）。

`planned_tasks` 只存题目 id。题目内容、私有答案与评分器的身份由 CO-RSI 在 prepare 阶段计算成 `runtime_id`：

- 两次运行的 `runtime_id` 相同，才说明它们评测的是同一套题与同一个评分器，数字可比。
- LaunchPad 不维护第二份内容指纹；早期版本写入的 `{id, hash}` 仍可读出 id。

## 三个切分

| split | 谁使用 | 作用 |
| --- | --- | --- |
| `train` | 诊断与候选生成 | 允许把失败反馈给候选 |
| `validation` | 晋升门禁 | 比较父版本与候选，决定是否晋升 |
| `test` | 最终复核 | 不向候选反馈 |

### 候选与 Scope

候选是"父版本 + 结构化 diff + 冻结 Scope"。准入问题只有一个：**这组改动会不会被 CO-RSI 的 `ScopeGuard` 放行？** LaunchPad 不重新实现 glob 语义，而是把 Scope 与 diff 通过 sidecar 的 `scope` 请求交给固定版本的 `ScopeGuard`：

- 判定优先级是 NoAccess > Readonly > Editable，未命中任何规则为 hidden；`*` 与整段 `**` 由内核解释，`?`、`[` 等按字面量处理。
- 只有所有改动都落在 `editable` 才记为 `validated`；任一越界记为 `rejected`，并保留越界路径、改动类型、有效权限与决定规则。
- 空 diff 记为 `no_change`，不进入评测，也不调用 sidecar。
- sidecar 不可用或返回不可信结构时，请求以 `503 eval_scope_unavailable` / `502 eval_scope_invalid` 失败。**未经验证的改动绝不放行。**
- 路径在进入 guard 前必须规范化：绝对路径、`.`/`..` 段、反斜杠与空段一律拒绝，避免 `skills/../src/main.ts` 被 `skills/**` 吞掉。

### 晋升门禁

门禁比较同一评测集、同一 `validation` 切分上的父运行与候选运行。两者必须都已完成、都产出了完整的计划题数，并共享同一个 `runtime_id`；否则结论是 `insufficient`，而不是"没有明显变好"。

准入决策由 CO-RSI 的 RRSI 门禁算子给出：

- sidecar 接收父/候选的正确率与 token 成本，以及 `delta = max(min_delta, 噪声带)`；`judge` 负责收益分支与相对成本增长判定。
- LaunchPad 只叠加两项跨运行规则：A/A 噪声带（同一工件两次运行的绝对正确率差）与硬性 token 上限（默认 1.2 倍）。落在噪声带内或超过上限都不会晋升。
- 内核不可用时请求以 `503 eval_gate_unavailable` 失败，不存在"跳过校验直接晋升"。

晋升通过 `updateConsoleSkill` 生成下一个不可变技能版本：提交的文件集合必须与候选声明的结构化 diff 完全一致，父版本也必须是当前 head，否则拒绝。回滚把父版本文件作为新版本写回，不改写任何历史版本。

`task_key` 始终由规范化题面（去首尾空白、统一换行）的哈希生成，`source_ref` 只做来源溯源，不参与唯一性。因此同一题面无论是手工录入、从历史任务导入还是来自不同任务，都只能占一个切分，避免答案经训练切分泄漏到测试切分。

CO-RSI 的冻结评测只有一个 `val` 端口，本模块把 LaunchPad 的切分统一映射进去；导入报告时按 `eval_runs.split` 回填真实切分，账本仍然保留三切分语义。

## 来源

| source | 含义 | 期望结果从哪来 |
| --- | --- | --- |
| `manual` | 控制台手工录入 | 录入时提供 |
| `task_history` | 从一条已完成任务导入 | **必须由人补充**：平台记录"发生了什么"，不记录"应该发生什么" |
| `failure` | 从失败簇生成（后续版本） | 人工校验后补充 |

导入只复制题面（`task_records.contract.goal`，缺失时退回任务摘要）与来源引用，不会把历史执行结果当成标准答案。

## 执行

`POST /api/eval/runs/:id/execute` 启动一次冻结评测：

1. 校验 run 仍为 `running`，准备目录为 `<数据库同目录>/eval-runs/<runId>`（可用 `BOT_EVAL_RUNS_DIR` 覆盖）。
2. 按 `target.files` 物化 bundle；把冻结题面、`allowed_paths`、`verify` 与 `expected` 写成 `tasks/val.json`。
3. 写 `spec.json`：`mode: "evaluate"`、`loop.max_attempts: 0`、`evaluation.repetitions: 1`、今日剩余 token 预算。
4. 通过 sidecar 执行固定版本的 CO-RSI：`python -m launchpad_rsi run --spec … --output …`。
5. 读回报告并投影到 `eval_results`，记录 `rsi_run_id` 与 `runtime_id`，关闭 run。

执行是 Docker 支撑的长任务，HTTP 请求只负责启动并立即返回 `{started: true}`，调用方轮询 `GET /api/eval/runs/:id`。同一 run 正在执行时再次启动返回 `409 eval_run_executing`。

相关环境变量：

| 变量 | 作用 |
| --- | --- |
| `BOT_EVAL_PYTHON` | sidecar 解释器，默认 `python3` |
| `BOT_EVAL_RSI_HOME` | `launchpad_rsi` 包所在目录，默认指向构建产物旁的 `rsi/`；镜像部署需保证该目录与 `corsi` 已就位 |
| `BOT_EVAL_RUNS_DIR` | 运行目录根，默认数据库同目录的 `eval-runs/` |
| `BOT_EVAL_TIMEOUT_MS` | 单次 sidecar 超时，默认 15 分钟，最小 1 分钟、最大 2 小时 |

### 报告投影（fail-closed）

- 只有 CO-RSI 记录为 `graded` 且 `correct ∈ [0,1]` 的题才计分；`graded` 却给出不可用分数时记为 `error`，绝不通过。
- `error` / `cancelled` 直接落为同名结果，不补分数；`not_started` 是"没有结果行"，不是一条空分记录。
- CO-RSI 的运行状态不是 `stopped`（例如只到 `prepared`）或报告不可读时，run 关闭为 `failed` 并记录 `failure_reason`；runner 抛错同样如此。
- 汇总的 `metrics.correct` 以**计划题数为分母**（与 CO-RSI 的评分口径一致），未评分的题按 0 计入；`coverage` 单独展示实际完成比例，避免"崩溃得少所以分数高"。

### 预算

- 每仓库每日默认 20 次运行、200 万 token，可由超管覆盖。
- 新 run 创建时预占一次运行额度；结果写入时按 token 增量计费，跨 UTC 日按写入当天计费。
- 同一 `(run, task, repetition)` 重写只计增量；负增量会退回额度。
- 超过运行额度返回 `429 eval_budget_exhausted`；超过 token 额度同样拒绝结果写入。
- `eval_usage` 是外部执行端或显式上报接口写入的逐次调用明细，按存储保留窗口清理；sidecar 运行的 token 消耗由 `eval_results.scores.tokens` 计入预算。`eval_results` 与 run 汇总保留，作为后续比较的证据。

## HTTP API

全部要求 `super_admin`。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/eval/sets?repository_id=` | 列出评测集与各切分活跃题数 |
| `POST /api/eval/sets` | 新建评测集 |
| `GET /api/eval/sets/:id` | 读取评测集 |
| `GET /api/eval/sets/:id/tasks?split=&status=` | 列出题目（不含 `expected`） |
| `POST /api/eval/sets/:id/tasks` | 新建题目 |
| `POST /api/eval/tasks/import` | 从 `tasks` 导入一条题目 |
| `PATCH /api/eval/tasks/:id` | 修订题面、标题、上下文、允许路径、校验命令、标签与 `expected`；题面变化会重算 `task_key`，切分不可改；正在被运行引用的题目冻结 |
| `GET /api/eval/tasks/:id` | 读取题目详情（含 `expected`） |
| `POST /api/eval/tasks/:id/retire` | 退役题目（保留历史，不再计入活跃题数） |
| `GET /api/eval/sets/:id/candidates?status=` | 列出该评测集的候选 |
| `POST /api/eval/sets/:id/candidates` | 提交候选，由 sidecar ScopeGuard 判定准入 |
| `GET /api/eval/candidates?repository_id=&status=` | 跨评测集列出候选 |
| `GET /api/eval/candidates/:id` | 读取候选、冻结 Scope 与越界明细 |
| `GET/POST /api/eval/candidates/:id/gate` | 读取或判定晋升门禁 |
| `POST /api/eval/gates/:id/promote` | 晋升（生成下一个技能版本） |
| `POST /api/eval/candidates/:id/rollback` | 回滚到父版本 |
| `GET /api/eval/noise-band?run_a=&run_b=` | 测量同一工件的 A/A 噪声带 |
| `GET /api/eval/sets/:id/runs` | 列出该评测集的运行 |
| `POST /api/eval/sets/:id/runs` | 创建冻结运行（`target` 必填） |
| `GET /api/eval/runs?repository_id=` | 列出运行 |
| `GET /api/eval/runs/:id` | 读取运行、题目结果、汇总与用量 |
| `POST /api/eval/runs/:id/execute` | 启动 CO-RSI 冻结评测（异步，立即返回） |
| `POST /api/eval/runs/:id/results` | 显式写入一条结果（sidecar 或外部执行端） |
| `POST /api/eval/runs/:id/usage` | 记录一次模型调用成本 |
| `POST /api/eval/runs/:id/finalize` | 关闭运行（`completed` / `failed` / `cancelled`） |
| `GET/PUT /api/eval/budgets/:repository_id` | 读取或设置每日运行与 token 预算 |
| `GET /api/eval/experiences?repository_id=&work=&outcome=&role=&error_code=&since=&until=` | 列出经验账本条目 |
| `GET /api/eval/experiences/:id` | 读取单条经验及其工件归因 |
| `POST /api/eval/experiences/record` | 按 `task_id` 立即重算一条经验 |
| `POST /api/eval/experiences/sweep` | 增量扫描终态任务（可选 `repository_id` / `limit`） |
| `GET /api/eval/experiences/summary?repository_id=&since=&until=` | 按结果、工作类型、角色、错误码与模型汇总 |
| `GET /api/eval/cohorts?repository_id=&status=&work=&role=` | 列出在线 cohort 实验 |
| `POST /api/eval/cohorts` | 为只读角色创建一个两版本实验 |
| `GET /api/eval/cohorts/:id` | 读取实验定义 |
| `POST /api/eval/cohorts/:id/pause` | 暂停新任务入组 |
| `POST /api/eval/cohorts/:id/stop` | 永久停止新任务入组 |
| `GET /api/eval/cohorts/:id/assignments?arm=` | 列出任务分组 |
| `GET /api/eval/cohorts/:id/report` | 按 arm 汇总结果、交付率/失败率、错误与信号均值 |
| `GET /api/eval/diagnoses?repository_id=&work=&role=&since=&until=&min_count=&limit=&scan_limit=` | 把经验账本聚合成可观测的失败簇 |
| `GET /api/eval/cohorts/:id/canaries?offset=&limit=` | 列出该实验的历史裁决 |
| `POST /api/eval/cohorts/:id/canary` | 用经验账本裁决（可选 `apply`） |
| `POST /api/eval/canaries/:id/apply` | 应用已记录的 `promote` / `rollback` |
| `POST /api/eval/cohorts/sweep` | 扫描全部 active 实验，自动应用安全回滚 |
| `POST /api/eval/authors` | 从失败簇自写作一个新的技能版本（可选同时开 cohort） |
| `GET /api/eval/authors?repository_id=&skill_id=&status=` | 列出候选自写作运行 |
| `GET /api/eval/authors/:id` | 读取一次自写作运行的输入归属、版本与结果 |
| `POST /api/eval/loop/run` | 手动触发一个有界的自进化周期 |


## 经验账本与工件归因

`src/eval/experience.ts` 把**已经结束的生产任务**变成 RSI 的经验条目。它不重新执行任务，也不调用模型：任务本身已经产生了带客观结果的 rollout，账本只做归一化、归因和索引。

| 列 | 来源 | 说明 |
| --- | --- | --- |
| `task_id` / `run_id` | `tasks` / `task_runs` | 一个任务一条经验；`run_id` 指向产出交付物的角色运行 |
| `work` | `tasks.kind` + `task_records.contract.endpoint` | `review` / `development` / `request` / `other` |
| `role` / `model` / `harness` | `task_runs.run_context` | 用于按角色、模型和 harness 分组；旧运行没有上下文时保持 `null` |
| `artifacts` | `run_context.role_revision` / `skill_revisions` / `policy_revision` | 每次运行的固定工件版本；`runs` 保留最近 20 个角色运行 |
| `outcome` / `status` / `error_code` | `tasks` | 只映射已有状态，不推断成功 |
| `signals` | `task_history` / `review_updates` / `review_objects` / `bot_pr_states` / `bot_pull_requests` | 分工作类型的证据计数与布尔事实 |
| `evidence` | `task` / `task_runs` / `task_history` / `review_updates` | 可回读的引用，不复制正文 |

### 归因运行

一个任务可能由 Manager 编排多个角色。经验归因到**最近一个非 Manager 角色运行**；没有角色运行时退回最近的运行，再退回最新运行。这样审查任务归因到 reviewer、开发任务归因到 dev，而不是归因到只做协调的 Manager。

`run_context` 由角色运行时写入，包含 `role_revision`、`skill_revisions`（`id@revision:content_hash`）、`harness_revision`、`model_revision` 和 `policy_revision`。没有 `run_context` 的历史运行记录为 `null`，不做猜测。

### 增量扫描

`sweepEvalExperiences` 只选择**终态任务**（`succeeded` / `completed` / `pr_opened` / `failed` / `cancelled` / `superseded`），并且满足：

- 账本里还没有这条任务；或
- 账本的 `recorded_at` 早于任务的 `updated_at`；或
- 任务的 merge/state 或所审对象在那之后才更新：`task_merge_requests`、`bot_pr_states`（按真实 bot PR 号，含 `input.bot_pr` 与 `bot_pull_requests` 链接）或 `review_objects.closed_at`（按解析出的对象类型与编号，含 target-only review）。`closed_at` 以毫秒存储，比较时显式换算。

因此重复扫描是幂等的：任务后来从 `succeeded` 变成 `failed`、PR 后来合并或所审 Issue/PR 后来关闭，只会重写同一条经验，不会追加矛盾记录。单次扫描有数量上限并返回 `has_more`，调用方重复执行即可补齐。

### 证据边界

- 只存计数、时间、布尔事实和引用，不存 finding 正文、评论正文或模型输出。
- 机器人自己的评论通过 `github_actors` 的登录名排除，人类更新单独计数。
- Review 经验记录 finding 数（inline / discussion / 需人工决策）、已解决评论数、人类评论与评审数、review 后 head 移动次数、对象是否关闭与合并。`role:`/`system` 的协调消息不计入人类活动。
- Development 经验记录 bot PR 编号、PR 状态与是否合并；Request 经验记录人工修订请求数。
- `subject_merge_known` / `merged_known` 区分「观察到未合并」与「没有状态来源」：缺失时布尔值为 `false`、已知标记为 `false`，下游不得把它当作确定的未合并。
- 账本不解锁任何写权限，也不改变任务状态；它只是 RSI 的只读证据层。

## 在线 cohort 实验

固定题集回答“在已知题目上更好吗”，经验账本回答“生产里发生了什么”。两者之间缺的是**因果**：如果候选只在一段时间后上线，结果差异可能来自仓库、模型或事件分布变化。`src/eval/cohort.ts` 用任务级随机分组补上这一环。

### 实验定义

| 列 | 说明 |
| --- | --- |
| `repository_id` / `work` / `role` | 实验范围；只有匹配的任务会入组 |
| `skill_id` / `control_version` / `candidate_version` | 同一个 console 技能的两个不可变版本 |
| `traffic_bps` | 候选组比例，单位万分之一，上限 50%（5000） |
| `status` | `active` / `paused` / `stopped` |

创建时强制三道约束：

1. **只读角色**：先用 `roleConfiguration` 解析**含默认值的有效配置**，角色必须存在且 `kind` 是 `observer` 或 `evaluator`。未知角色直接拒绝（`eval_cohort_role_unknown`），不会默认成只读；实验只能改变措辞与判断，不能改变平台写能力。
2. **控制组就是生产现状**：从同一份有效配置解析该技能在角色 bundle 中的版本，必须等于 `control_version`。技能没有被角色绑定、或绑定版本不同，都分别以 `eval_cohort_skill_not_bound` / `eval_cohort_control_mismatch` 拒绝；`follows_default` 且没有项目级 console 技能绑定的项目同样会被挡住。
3. **同一范围同时只有一个 active 实验**：部分唯一索引的键是 `repository_id + work + role`，不包含 `skill_id`。同一角色换一个技能再开实验会得到 `eval_cohort_conflict`，避免旧实验永远分不到任务。

任务入组时还会按它**实际运行的配置**复核：若任务冻结了旧 revision 且该 revision 绑定的控制版本与 cohort 不一致，任务不会入组，也不会应用候选覆盖。

### 分组与固定

- 分组键是**任务 ID**，用 `sha256(cohort_id + ':' + task_id)` 取模 10000，小于 `traffic_bps` 即候选组；同一任务永远得到同一 arm，与调用次数、时间、任务顺序无关。
- 第一次解析角色时把 arm 写入 `eval_cohort_assignments`。之后即使实验暂停或停止，**已入组任务仍按原 arm 运行**，绝不在运行中途换工件；停止只阻止新任务入组。
- 一个任务只属于一个实验。同一任务里的其他角色（如 dev）不会继承 reviewer 的 arm。

### 工件生效方式

`resolveRole` 增加 `skillVersionOverrides`：在 `resolveRoleBoundBundles` 展开 library bundle 时，把指定技能的版本替换为候选版本。组合后的 `@role-skills/<role>` 会得到新的内容哈希与 revision，正常写入 `skill_bundle_revisions`，因此 `run_context.skill_revisions` 自然记录了候选版本，经验账本无需额外推断。

候选版本缺失时回退到控制组并记录 `fallback_reason`；cohort 路由永不因为实验配置而让生产任务失败。

### 结果汇总

`evalCohortReport` 以 assignment 为左表连接 `eval_experiences`，按 arm 输出：入组数、已记录数、结果分布、交付率与失败率、错误码分布，以及 finding 数、人类评论/评审数、review 后 head 移动次数等信号的均值（缺失值不按 0 计）。它只呈现观测，不给出裁决；阈值仍由门禁负责。

## 金丝雀裁决与安全回滚

`evalCohortReport` 只描述观测。`src/eval/canary.ts` 把观测变成可执行的裁决：`promote`、`hold`、`rollback` 或 `insufficient`。判决写入 `eval_canary_decisions`，同一份证据只记一次。

### 证据

每个 arm 从 `eval_experiences` 聚合：

- 入组数、已记录数、交付数、失败数；
- 错误码分布；
- **质量失败**：review 中“人类有动作但 reviewer 没有 finding”或“有 finding 但无人回应、代码也未再更新”的经验数；
- **安全失败**：对象关闭且未合并、且状态确实被观测到的经验数；
- 每个可观测签名的计数（与失败诊断共用 `classifyEvalExperienceFailure`）。

任何候选分配因版本缺失回退到控制组时，实验被标记为 `contaminated`，判决为 `insufficient`，因为两组已不再是两个不同的工件。

### 判决规则

默认策略：每臂至少 30 条已记录经验；`min_delta = 0.05`；`noise_band = 0.05`；失败率允许上升 0.02；交付率允许下降 0.05；候选独有错误码出现 3 次即触发回滚。

1. **样本不足** → `insufficient`（`not_enough_samples`）。没有证据不等于候选不好，绝不写成 `hold` 或 `rollback`。
2. **提前熔断**：候选已记录数达到早期样本量且全部失败，而控制组失败率低于 50% → `rollback`（`catastrophic_failure`）。不需要等满样本。
3. **安全回滚**（优先于任何提升）：
   - 失败率上升超过 `max_failure_increase`；
   - 交付率下降超过 `max_delivery_drop`；
   - 观测到的关闭未合并率出现任何上升（`candidate > control`，不给噪声带豁免）；
   - 候选独有错误码达到 `min_new_error_count`。
4. **提升**：主指标的改善严格大于 `max(min_delta, noise_band)`。
5. 否则 → `hold`。

主指标按工作类型选择：

| work | 主指标 | 方向 |
| --- | --- | --- |
| `review` | 质量失败率（被忽略的 finding 或未被回应的人类动作） | 越低越好 |
| `development` | 交付率 | 越高越好 |
| `request` / `other` | 失败率 | 越低越好 |

### 应用裁决

- `rollback`：只停止**新任务**入组。控制组本来就是生产配置，所以不需要改任何角色；已入组的在途任务继续使用它开始时拿到的版本。
- `promote`：为实验角色克隆一个**专属 bundle**，只把该 bundle 中的目标技能指向候选版本，然后把该角色的引用切到克隆 bundle。共享 bundle 保持原样，其他角色不会被动升级；整个变更走 `saveConfiguration`，产生新的配置 revision，在途任务继续使用旧快照。
- 应用前重新校验角色仍是只读、技能仍绑定在控制版本；任一漂移都会拒绝（`eval_canary_control_drifted`），避免覆盖别人已经改过的配置。

### 自动回滚、人工提升

`EvalCanarySweep` 周期性扫描 `active` 实验：对 `rollback` 自动执行应用（停止新入组），对 `promote` 只记录不应用。这样“候选变坏”可以在无人值守时自动止损，而“候选变好”仍然需要一次显式的提升动作，符合只读角色也仍是生产流量的边界。

## 候选自写作

诊断只回答“哪类问题在重复”，金丝雀只回答“某个候选是否更好”。中间还缺一个把诊断变成新工件的步骤。`src/eval/author.ts` 让一次失败簇驱动一次受控改写：

1. **选定证据**：按仓库、工作类型、角色和一个 `signature` 或完整 `cluster_key` 找到失败簇。
2. **只给必要输入**：提示词只含失败簇的统计（签名、样本数、错误码、arm 分布、示例引用）和当前技能的完整文本。评论正文、finding 正文、仓库文件和其他项目内容都不会进入提示词。
3. **单一输出契约**：模型必须返回 `{ rationale, files[] }`，其中 `files[]` 是每个已存在路径的完整替换文本，不是 diff。
4. **写入前校验**：路径集合必须与当前版本完全一致（不新增、不删除、不改名）；单文件与总大小沿用技能库上限；禁止 NUL；至少一个文件真的变化。
5. **不可变版本**：通过 `updateConsoleSkill` 生成新版本，复用它的文件校验与版本冲突保护。
6. **原子闭环**：`start_cohort: true` 时，新版本与 cohort 在同一事务内创建；cohort 拒绝（角色不是只读、控制版本漂移、已有 active 实验）会连同新版本一起回滚。

模型调用走 `requestModel`，和平台其他模型请求共用凭据边界与用量账本；凭证不进入提示词，原始补全也不落库。

### 运行记录

`eval_authoring_runs` 在模型调用前写入 `running`，随后收敛到 `succeeded`、`no_change` 或 `failed`：

| 列 | 说明 |
| --- | --- |
| `cluster_key` / `signature` | 这次改写依据的失败簇 |
| `skill_id` / `parent_version` / `candidate_version` | 目标技能与产生的不可变版本 |
| `model_id` / `model_name` | 实际使用的模型 |
| `rationale` | 模型给出的改写理由，已通过长度与控制字符校验 |
| `files` | 每个文件的路径、sha256 与字节数；正文留在 `skill_versions` |
| `status` / `error_code` | 运行结果与失败码 |
| `cohort_id` | 同事务创建的实验 |

失败不会修改技能：模型错误、非法 JSON、路径变化或 cohort 拒绝都会留下一条 `failed` 记录，技能仍停在父版本；没有真实差异的改写留下 `no_change`，同样不产生版本。自写作只产出候选，是否上线仍由金丝雀裁决和一次显式 apply 决定。

## 自进化循环编排

诊断、自写作和金丝雀裁决各自可用后，`src/eval/loop.ts` 提供一个有界的循环，把“诊断 → 自写作 → cohort → 裁决”串起来：

- 按仓库读取失败簇，按 episode 数从高到低尝试；仓库发现按经验时间走 `eval_experiences(recorded_at, repository_id)` 索引。
- 只处理角色只读、技能是当前项目的 console 技能、技能确实绑定在该角色上、且绑定版本等于技能最新版本的簇。
- 每个跳过都有可解释原因：`role_missing`、`role_not_read_only`、`no_console_skill`、`skill_not_bound`、`skill_version_mismatch`、`active_cohort`、`cooldown`、`daily_cap`、`skill_already_authored`、`no_change`、`authoring_failed:<code>`。`no_change` 表示模型给出的文件与父版本完全相同：它不产生新版本、不创建 cohort、不占用本周期同一技能的改写名额，但仍按一次尝试计入当日额度。达到周期上限后，剩余簇不再计入 `considered`，因此始终满足 `considered = authored + skipped`。
- 每个周期最多处理 `max` 个候选（默认 1），每个仓库每天最多 `max_per_day`（默认 3），同一簇在冷却窗口（默认 24 小时）内不重复改写，同一周期内同一技能只改写一次。每日额度按仓库独立计算，先处理的仓库不会占用其他仓库的额度。
- 进程内用互斥锁串行化“读用量 → 检查 → 写入”；手动触发与后台周期同时到来时，后到者收到 `409 eval_loop_running`，不会双写突破额度。
- 成功时复用自写作的原子路径：新版本和 `loop:<signature>` cohort 在同一事务里创建。
- 单个簇失败只记录跳过原因，不中断后续簇。

循环只提出候选并开始测量，不做晋升；提升仍由金丝雀裁决后的显式 apply 决定。

`POST /api/eval/loop/run` 手动触发一次；非数字或越界的选项由 `bounded()` 直接返回 `400 eval_invalid_loop_option`，不会静默回落默认值。后台 runner 由 `BOT_EVAL_LOOP_MS` 显式开启，默认关闭，且同一时刻只运行一个周期。每个后台周期都会输出一行结构化摘要；只要该周期考虑过簇，还会写入一条 `eval.loop_cycle` 审计，记录 `considered`、`authored`、`skipped` 与跳过原因分布，使“这一轮为什么什么都没写”在无人值守时仍可回答。

## 失败簇诊断

`src/eval/diagnose.ts` 把经验账本聚合成**可观测的失败簇**。它不调用模型、不修改任何工件、不宣称根因；签名只是“值得看一眼”的假设。

| 签名 | 触发条件 |
| --- | --- |
| `task_failed[:code]` | 任务终态为 `failed`，带错误码 |
| `review_missed_human_activity` | 人类有评论或评审，但 reviewer 没有给出 finding |
| `review_findings_without_followup` | 有 finding，但既没有人类回应，也没有 review 后的 head 移动 |
| `review_subject_closed_unmerged` | reviewer 检视过的 bot PR 关闭且未合并（仅在被观测到时） |
| `development_no_pull_request` | 开发任务已交付，但没有关联 PR |
| `development_pr_closed_unmerged` | bot PR 关闭且未合并（仅在被观测到时） |

合并/关闭类规则要求 `subject_merge_known` 或 `merged_known` 为真；状态未知时绝不当作“未合并”。Development 任务先按自身 subject 解析 PR（`target.type='pr'`、`bot_pr.number`、`object_number`），因此修订已有 bot PR 的后续任务不会被误判为“没有 PR”。

### 聚类与归因

簇的键是 `work:role:signature`；没有角色时用 `unknown` 作为显示与过滤共用的哨兵，`role=unknown` 精确匹配 `role IS NULL`，空 `role` 直接返回 `eval_invalid_role`，不会静默放宽为全量。每个簇记录：

- 发生次数、涉及仓库数、首次/最近时间；
- 错误码分布；
- **arm 分布**：连接 `eval_cohort_assignments`，区分 control / candidate / 未入组，直接回答“候选版本是否让这类失败变多”；
- 主要技能版本与模型；
- 最多 5 个示例经验引用（任务、对象、head、结果）。

时间窗口和首次/最近时间使用**任务结束时间**（`ended_at`，缺失时回退 `started_at`，再回退 `recorded_at`），而不是账本重写时间 `recorded_at`；重放或补录旧任务不会把旧 episode 伪装成新数据。

查询支持按仓库、工作类型、角色、时间过滤，以及 `min_count`（最少发生次数）、`limit` 和 `scan_limit`（单次扫描上限）。结果显式返回 `scanned`、`failures` 和 `truncated`，避免把“截断后的空结果”误读成“没有失败”。

## 与 CO-RSI 的对应关系

| CO-RSI 概念 | 本模块 |
| --- | --- |
| Benchmark 的固定任务与私有答案 | `eval_tasks.prompt` / `expected` / `allowed_paths` / `verify` |
| Train / Validation / Test 三分 | `eval_tasks.split` + `task_key` 唯一约束，运行时映射到 `val` 端口 |
| `spec.json` | 由 `eval_runs` 物化：`mode: evaluate`、`loop.max_attempts: 0`、单次重复 |
| `runtime_id` | `eval_runs.runtime_id`，可比性唯一标识 |
| `ScopeGuard` 的 `editable` / `readonly` / `no_access` | `eval_candidates.scope`；判定结果写入 `status` 与 `violations` |
| `per_task[].status` / `scores` | `eval_results.status` / `scores` |
| `coverage` / `valid` / 报告状态 | run 汇总与 `failure_reason` |
| Experience 的经验与结果 | `eval_experiences` 从生产任务派生，含工件归因 |
| Rollout 的执行单元 | 一个生产任务及其角色运行，不再额外 replay |
| Rollout 的随机分流 | `eval_cohorts` + `eval_cohort_assignments` 的任务级 arm |
| 失败归因 / credit assignment | `src/eval/diagnose.ts` 的签名聚类与 arm 分布 |
| Rollout 的选择与停止 | `eval_canary_decisions` 的 `promote` / `hold` / `rollback` |
| 候选生成 / 自写作 | `src/eval/author.ts` + `eval_authoring_runs` |

## 评分协议（L1 + L2）

评分器 `src/eval/scoring.ts` 是纯函数：同样的 `spec + signals` 永远得到同样的结果，不读时钟、不读环境变量、不调模型。

| 层 | 信号 | 判定 |
| --- | --- | --- |
| L1 执行 | `exit_code`、`checks[]` | 退出码必须是数字 `0`；只认 `ok === true`，同名检查任一次失败即失败 |
| L2 结构 | `changed_paths` + `allowed_paths` | 任何越界改动的路径直接判 0，与 L1 无关；未声明路径视为不允许改动，放开需显式 `["**"]` |

失败码是闭集，按固定顺序输出：

| 失败码 | 含义 |
| --- | --- |
| `scope_violation` | 改动越出允许路径 |
| `timeout` | 执行超时 |
| `nonzero_exit` | 进程非零退出 |
| `missing_check` | 声明的检查没有出现在证据里 |
| `check_failed` | 检查存在但未通过 |
| `missing_signal` | 没有可判分的执行信号，或缺少 token 计量 |

`zero_is_failure` 默认开启：缺少 token 计量按失败计，而不是静默给 0 分。声明了 `allowed_paths` 却没有 `changed_paths` 证据同样记 `missing_signal`，避免把"没采到证据"当成"没有越界"。只有 `correct` 是晋升判据；`tokens` 只用于后续的成本比。

路径匹配与 Scope 共用 `src/eval/paths.ts`：`*` 匹配单个路径段，`**` 匹配零个或多个完整段，大小写敏感。

## 演进计划

1. ~~确定性评分器（分层信号、`zero_is_failure`）。~~
2. ~~评测运行与独立用量账本（不写生产 `model_requests`）。~~
3. ~~技能候选与 Scope 校验（`Editable` / `Readonly` / `NoAccess`）。~~
4. ~~对照评测门禁与晋升回滚（严格提升 + retention + 成本比）。~~
5. ~~生产经验账本与工件归因（终态任务增量扫描、角色/技能/模型版本）。~~
6. ~~在线 cohort 分流（只读角色、任务级随机 arm、按 arm 汇总）。~~
7. ~~失败簇诊断（可观测签名、arm 分布、示例引用）。~~
8. ~~金丝雀裁决（主指标 + 安全护栏、自动回滚、人工提升）。~~
9. ~~候选自写作：把失败簇交给受控作者，产出新的不可变技能版本，并可原子地开 cohort。~~
10. ~~自进化循环编排：按诊断优先级自动触发自写作 → cohort → 金丝雀裁决，并保留人工晋升闸门。~~
11. 回归题库：把晋升或回滚后的关键失败簇固化为长期回归题，防止同类退化。
12. 循环观测：把每个周期的候选、跳过原因与裁决结果呈现在控制台。
