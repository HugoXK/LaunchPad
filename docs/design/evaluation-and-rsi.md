# 评测任务银行与 RSI

## 定位

评测任务银行（evaluation task bank）是 RSI（受限工件层的并行搜索与治理）的可复算地基。它把"一次成功或失败的历史任务"固化成一条可重复执行的 benchmark 题目，并把答案与题面分离。没有这一层，候选技能无法证明"更好"，任何自进化都只是漂移。

边界：

- 只由平台超管维护，属于平台基础设施，不对项目角色开放写接口。
- 题目面向**平台自身的角色行为**（如 Issue 交付、CI 排查、检视），不是仓库里的单元测试。
- 不引入 CO-RSI 代码；本模块是 CO-RSI 的 Target / Benchmark / Gate 三个接口在 LaunchPad 内的原生落点。

## 数据模型

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `eval_sets` | 一个仓库的一组评测题 | `repository_id` 外键到 `repositories`，删除仓库时级联清理 |
| `eval_tasks` | 单道题 | `split` 三选一；`task_key` 在 set 内唯一 |

`eval_tasks` 的公开字段是 `prompt` 与 `context`；`expected` 是 **benchmark 私有工件**，只由评测运行（后续版本）读取，任何列表接口都不返回。

### 三个切分

| split | 谁使用 | 作用 |
| --- | --- | --- |
| `train` | 诊断与候选生成 | 允许把失败反馈给候选 |
| `validation` | 晋升门禁 | 比较父版本与候选，决定是否晋升 |
| `test` | 最终复核 | 不向候选反馈 |

`task_key` 始终由规范化题面（去首尾空白、统一换行）的哈希生成，`source_ref` 只做来源溯源，不参与唯一性。因此同一题面无论是手工录入、从历史任务导入还是来自不同任务，都只能占一个切分，避免答案经训练切分泄漏到测试切分。

## 来源

| source | 含义 | 期望结果从哪来 |
| --- | --- | --- |
| `manual` | 控制台手工录入 | 录入时提供 |
| `task_history` | 从一条已完成任务导入 | **必须由人补充**：平台记录"发生了什么"，不记录"应该发生什么" |
| `failure` | 从失败簇生成（后续版本） | 人工校验后补充 |

导入只复制题面（`task_records.contract.goal`，缺失时退回任务摘要）与来源引用，不会把历史执行结果当成标准答案。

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
| `PATCH /api/eval/tasks/:id` | 修订题面、标题、上下文、标签与 `expected`；题面变化会重算 `task_key`，切分不可改 |
| `GET /api/eval/tasks/:id` | 读取题目详情（含 `expected`） |
| `POST /api/eval/tasks/:id/retire` | 退役题目（保留历史，不再计入活跃题数） |

## 与 CO-RSI 的对应关系

| CO-RSI 概念 | 本模块 |
| --- | --- |
| Benchmark 的固定任务与私有答案 | `eval_tasks.prompt` / `eval_tasks.expected` |
| Train / Validation / Test 三分 | `eval_tasks.split` + `task_key` 唯一约束 |
| 报告中的 `complete` / `valid` / `coverage` | 由后续评测运行按结果重算 |

## 演进计划

1. 确定性评分器（分层信号、`zero_is_failure`）。
2. 评测运行与独立用量账本（不写生产 `model_requests`）。
3. 技能候选与 Scope 校验（`Editable` / `Readonly` / `NoAccess`）。
4. 对照评测门禁与晋升回滚（严格提升 + retention + 成本比）。
