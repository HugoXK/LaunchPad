# RSI 与 CO-RSI 的集成

## 定位

LaunchPad 的 RSI 能力不再自研演进内核，而是把 CO-RSI 当作固定的上游依赖：

- **CO-RSI 负责**：Benchmark 协议、Train/Validation/Test 切分、Scope、快照、六阶段算子、`default` / `multi_candidate` / `population` 编排、RRSI/ACE/GEPA/OPRO/AHE 算法、预算计量、断点恢复、运行报告。
- **LaunchPad 负责**：多租户与账号、GitHub 接入、生产任务、凭据隔离、在线 cohort、金丝雀、人工晋升、控制台与审计。

一句话：**演进内核复用 CO-RSI，生产接入留在 LaunchPad。**

## 约束

1. **不修改 CO-RSI 源码**。CO-RSI 以固定提交（`710f7f206d6372a2b2797c2a0dc5520900b20e2d`）作为外部依赖安装，升级只改版本号。
2. **所有代码改动在 LaunchPad 侧**。桥接代码位于仓库内的 `rsi/` 子项目，不 fork 上游。
3. CO-RSI 是 Python 3.11–3.13 / `uv` 项目，LaunchPad 控制面是 Node/TypeScript；两者通过**进程边界 + 文件契约**通信，不共享进程。

## 复用边界

| 能力 | 来源 | 说明 |
| --- | --- | --- |
| 评分协议、`complete`/`coverage`/`graded` fail-closed | CO-RSI | 复用 `BenchmarkAdapter` 与 `EvaluationConditions` |
| Train/Val/Test 隔离、私有 expected | CO-RSI | 复用 `Task` 与私有工件 |
| Scope、越界判定、不可变快照 | CO-RSI | 复用 `ScopeGuard`、`SnapshotStore` |
| 六阶段算子（select/rollout/diagnose/optimize/filter/gate） | CO-RSI | 直接引用上游实现 |
| RRSI 准入（质量地板、β0/β1 成本曲线、novelty） | CO-RSI | `library.algorithms.rrsi` |
| 多候选 / 种群编排 | CO-RSI | `multi_candidate`、`population` |
| 预算、用量、断点恢复、报告 | CO-RSI | substrate metering + archive |
| 编码任务的执行与评分 | **LaunchPad 实现** | 自定义 Harness + Benchmark 适配器 |
| 生产经验账本 | **LaunchPad 实现** | CO-RSI 只从 run 内取经验 |
| 在线 cohort / 金丝雀 / 自动回滚 | **LaunchPad 实现** | CO-RSI 没有在线分流 |
| 人工晋升、多租户、GitHub、控制台 | **LaunchPad 实现** | 控制面职责 |

## 已实证的扩展点

CO-RSI 没有插件注册 API，但有两处“导入期注册”的扩展点，可以在**不改上游**的前提下接入：

1. `corsi.adapters.benchmarks.registry.BENCHMARKS`：注入自定义 Benchmark。
2. `corsi.agents.registry.HARNESSES`：注入自定义 Harness（backend）与 Target。

两者都是普通模块级字典，`benchmark(name)` / `harness(name)` 在调用时读取。桥接包在导入时写入这两个字典即可。

还有一个只影响“展示层”的扩展点：`corsi.views.reading.score_protocol` 是内置 benchmark 的白名单，本地新增的 benchmark 会在**生成人类可读摘要**时失败。它属于视图模块而不是评测内核，因此桥接包在注册时用一个薄包装扩展它（`launchpad_rsi/compat.py`），指标键仍然取自注册的 `primary_metric`，数字仍然只来自 report。

直接使用 Recipe（`corsi run --recipe`）而不是 Experiment 是本桥接的既定形态：Experiment 的 `scope` 由 CO-RSI 的演进策略推导，而 LaunchPad 需要显式声明“角色包可改 `AGENTS.md` 与 `skills/**`”。Recipe 是 CO-RSI 自己的持久输入契约，写 Recipe 仍然完全复用内核的校验、Scope、快照与算子。

本地验证（CO-RSI `710f7f2`，Python 3.12）：

```sh
PYTHONPATH=<launchpad>/rsi python -m launchpad_rsi plan --spec spec.json --output recipe.yaml
PYTHONPATH=<launchpad>/rsi corsi agent plan --config ./experiment.yaml
# Experiment: launchpad-smoke
# Benchmark: launchpad / local / launchpad_l1_l2
# Target Harness: pi (container)
```

## 架构

```text
┌──────────────────────────── LaunchPad 控制面 (Node/TS) ────────────────────────────┐
│ eval_tasks ──► spec.json ──► rsi client ──► 读 report ──► eval_runs / eval_results │
│      ▲                                              │                              │
│      └──────── 人工晋升 / cohort / 金丝雀 ◄──────────┘                              │
└──────────────────────────────────┬─────────────────────────────────────────────────┘
                                   │ 进程边界：spec.json / report.json
┌──────────────────────────────────▼─────────────────────────────────────────────────┐
│ rsi/ (LaunchPad 侧 Python 桥接，导入 CO-RSI)                                        │
│  registry.py  注册 launchpad harness + benchmark                                    │
│  harness.py   仓库任务 Target：工作区快照、执行、收集 diff/exit_code/checks           │
│  benchmark.py 切分文件 → Task；L1/L2 评分                                             │
│  cli.py       python -m launchpad_rsi run --spec spec.json --out run-dir            │
└──────────────────────────────────┬─────────────────────────────────────────────────┘
                                   │ import
┌──────────────────────────────────▼─────────────────────────────────────────────────┐
│ CO-RSI 710f7f2 (只读依赖)                                                           │
│ kernel · orchestration · scope · snapshot · metering · rrsi/ace/gepa/opro/ahe       │
└────────────────────────────────────────────────────────────────────────────────────┘
```

## 数据契约

**输入 `spec.json`**（LaunchPad 生成）：

```json
{
  "mode": "evolve",
  "run_id": "eval-run-id",
  "workspace": "/srv/launchpad/runs/eval-run-id/bundle",
  "splits": { "train": "tasks/train.json", "val": "tasks/val.json", "test": "tasks/test.json" },
  "scope": { "editable": ["AGENTS.md", "skills/**"], "readonly": [], "no_access": ["components.yaml", ".git/**"] },
  "target": { "container_image": "corsi-pi:1.6.0", "timeout": 300, "max_calls": 12 },
  "worker": { "container_image": "corsi-pi:1.6.0", "timeout": 300, "max_calls": 16 },
  "loop": { "max_attempts": 4, "stage_timeout": 300 },
  "budget": { "token_limit": 200000 }
}
```

`spec.py` 只做边界校验（绝对路径、切分齐全、`max_attempts` 是候选批次整数倍、Scope 三类不重叠），不解释评分与演进语义。

`mode` 决定 CO-RSI 的编排入口，两者不混用：

| mode | 编排 | 切分 | 用途 |
| --- | --- | --- | --- |
| `evaluate` | `orchestrator.use: evaluation`，`max_attempts=0`，无 Worker 与算子 | 只需 `val` | 给固定角色包打分（评测运行、对照基线） |
| `evolve` | RRSI 六算子 + Pi Worker | `train` / `val` / `test` | 搜索候选角色包 |

冻结评测在 CO-RSI 里是"测量一个快照"的独立路径：它没有诊断、改写与准入，因此 LaunchPad 的普通评测运行只需要 `evaluate`，而候选生成（#1505）才使用 `evolve`。评测运行把 LaunchPad 自己的切分（`validation` / `test` / `train`）统一映射到 CO-RSI 的 Validation 端口，逐题结果导入时再回填 LaunchPad 的真实切分。

**输出 `report.json`**（CO-RSI 运行目录投影）：

```json
{
  "run_id": "corsi-…",
  "runtime_id": "…",
  "status": "stopped",
  "complete_read": true,
  "selected_version": "…",
  "attempts": [{ "attempt": "attempt-1", "status": "rejected", "stage": "gate", "decision": { "accepted": false, "delta_score": -0.02 } }],
  "evaluations": [{ "evaluation_id": "…", "split": "val", "complete": true, "coverage": 1.0, "metrics": { "correct": 0.5 } }],
  "per_task": [{ "task_id": "…", "split": "val", "status": "graded", "scores": { "correct": 1, "tokens": 812 }, "changed_paths": ["skills/review/SKILL.md"] }],
  "usage": { "known_tokens": 12345, "incomplete_usage": 0 }
}
```

- `runtime_id` 是 CO-RSI 冻结的 benchmark 身份（题目内容 + 私有答案 + 评分器），两次运行同值才可直接比较；LaunchPad 用它替代自研的题面指纹。
- 运行目录不可读时输出 `status: "unreadable"`，不带任何分数。
- 逐题记录来自 CO-RSI 的 `EvaluationRecorder` item facts；`changed_paths` 由被评测答案重新解析得到，不信任模型自述。
- `decision` 只解析 `attempt_finished.reason` 中的 JSON；普通文本原因保持原样，不臆造准入结论。

## 目录

```text
rsi/
  pyproject.toml
  sitecustomize.py        # 把 rsi/ 放进 PYTHONPATH 即自动注册
  launchpad_rsi/
    __init__.py
    __main__.py           # python -m launchpad_rsi
    registry.py           # 注册 benchmark + harness，安装展示层兼容
    compat.py             # 扩展 CO-RSI 视图的评分协议白名单
    harness.py            # 角色包资源布局 + 候选资源校验
    resources.yaml        # prompt: AGENTS.md / skills: skills/**
    benchmark.py          # 切分文件 → Task，注册 launchpad benchmark
    grading.py            # 应用候选补丁 → 跑任务自带校验 → L1/L2 评分
    spec.py               # spec.json 校验 + 组件映射
    recipe.py             # spec → 完整 CO-RSI Recipe（RRSI 编排）
    runner.py             # 子进程运行 corsi + 报告投影
    report.py             # report 归一化（fail-closed）
    scopeguard.py         # 复用 CO-RSI ScopeGuard 判定候选路径
    signals.py            # L1/L2 评分信号
    cli.py                # run / plan / report / scope，其余转发 corsi
  tests/
```

TypeScript 侧的桥接（`src/eval/rsi.ts`）在评测运行 PR 中引入：控制面物化 spec 与 bundle、启动 sidecar、投影 report。运行 sidecar 需要目标环境提供 Python 3.11–3.13 与已安装的 `corsi`（固定提交），控制面镜像如何携带这套运行时在集成阶段处理。

## 关键取舍

1. **资源分类命名为 `prompt` + `skills`，不是 `skill`**。CO-RSI 的 `skill` 分类被 `ResourceGuard` 当作“必须有 `skills/main/SKILL.md`”的内置约定，而 LaunchPad 的角色包不保证有 `main`。分类名只影响 Scope 推导，运行期布局仍由 `harness.py` 决定。
2. **候选校验交给 `candidate_check`**。CO-RSI 的 `resource_validator` 只校验 `agent.yaml`，LaunchPad 需要校验整个角色包，因此注册 `validate_candidate(files, config)`，由 `AgentTarget.validate_candidate` 调用。
3. **两种编排取决于 mode，不混用**。`evaluate` 使用 CO-RSI 的冻结评测路径（无 Worker、无算子、只需 `val`）；`evolve` 使用 RRSI：`rrsi_patch` 产出补丁，`rrsi_critic` 过滤，`rrsi_gate` 判定准入。LaunchPad 不再实现噪声带、质量地板或成本曲线。
4. **模型凭据只进 sidecar 子进程**。spec 与 Recipe 都不含密钥，只引用环境变量名；sidecar 继承控制面注入的短期凭据环境。

## 验证

- `rsi/` 单测覆盖：spec 边界、Recipe 生成并在固定内核中 `load_recipe`、Scope 判定、报告 fail-closed、补丁越界拒绝、自述结论不被采信。
- 端到端（真实模型 + Docker 沙箱）需在具备 `corsi-pi:1.6.0` 镜像的环境执行；当前 CI 只跑 Node，Python 桥接测试需后续以 bot PR 增加独立 job。


## 迁移计划

1. **阶段一：桥接骨架（本 PR）**。注册 Harness/Benchmark、spec → Recipe（冻结评测与 RRSI 演进两种模式）、运行与报告投影、Scope 判定、评分适配器与单测；`plan` 与 `run` 已在本机跑通到“需要 Docker 网关”为止。
2. **阶段二：接入评测运行（已实现）**。控制面生成 spec、启动 sidecar、把 report 写成运行/结果投影；候选 scope 校验调用 sidecar。运行时打包（Python 与 `corsi` 依赖）随部署集成补齐。
3. **阶段三：经验与在线**。生产经验、cohort、金丝雀改为消费 CO-RSI report，保留 LaunchPad 独有的在线分流与人工晋升。
4. **阶段四：控制台**。题目、运行、候选 diff、cohort、金丝雀证据、晋升/回滚。

现有未合入的评测 PR 直接按新架构重写：被 CO-RSI 覆盖的切片改为桥接实现，LaunchPad 独有的在线能力保留。

## 风险

- **上游接口不稳定**：CO-RSI 是 `0.0.1`，必须 pin 提交并在升级时跑回归。
- **镜像膨胀**：Python 3.13 + `uv` + `openjiuwen` 依赖会显著增大控制面镜像；sidecar 独立镜像可隔离影响。
- **CI 覆盖**：仓库 CI 目前只跑 Node 测试，Python 桥接需要新增测试任务，而 `.github/workflows/` 只能由具备权限的任务以 bot PR 交付。
- **凭据边界**：模型密钥只进入 sidecar 进程，使用 CO-RSI 的 `trusted_model_gateway`，不得进入项目电脑或日志。
- **Docker 依赖**：CO-RSI 自带 sandbox，需要独立 network/volume，避免与现有 manager 争用。
