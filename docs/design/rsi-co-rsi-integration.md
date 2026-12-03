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

本地验证（CO-RSI `710f7f2`，Python 3.12）：

```sh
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
  "run_id": "eval-run-id",
  "repository": "agent-CI-Infra/bot",
  "base_sha": "…",
  "role": "reviewer",
  "parent_version": "skill-version-id",
  "splits": { "train": "tasks/train.json", "val": "tasks/val.json", "test": "tasks/test.json" },
  "scope": { "editable": ["skills/**"], "readonly": ["docs/**"], "no_access": ["src/**"] },
  "orchestrator": { "use": "rrsi", "config": {} },
  "budget": { "token_limit": 200000 }
}
```

**输出 `report.json`**（CO-RSI 运行目录导出）：

```json
{
  "run_id": "eval-run-id",
  "selected_version": "…",
  "per_task": [{ "task_id": "…", "split": "val", "status": "graded", "scores": { "correct": 1, "tokens": 812 } }],
  "attempts": [{ "attempt": 1, "decision": "accepted", "delta_score": 0.02, "delta_cost": -0.1 }],
  "usage": { "tokens": 12345, "complete": true }
}
```

LaunchPad 只信任 `status === "graded"`、`complete === true`、`coverage === 1.0` 的记录；其余写 `insufficient`。

## 目录

```text
rsi/
  pyproject.toml
  launchpad_rsi/
    __init__.py
    registry.py     # 注册 benchmark + harness
    harness.py      # 仓库任务 Target
    benchmark.py    # 切分 → Task，L1/L2 评分
    cli.py          # 运行入口
  tests/
docker/rsi-runner.Dockerfile
src/rsi/
  spec.ts           # eval_tasks → spec.json
  client.ts         # 启动 sidecar，读取 report
  import.ts         # report → eval_runs / eval_results
```

## 迁移计划

1. **阶段一：桥接骨架**。注册自定义 Harness/Benchmark，跑通一次 `agent plan`，再跑通一次单题 baseline。
2. **阶段二：接入真实编码任务**。Target 在工作区执行任务并收集 `exit_code`、`checks[]`、`changed_paths`；Benchmark 按 L1/L2 评分。
3. **阶段三：经验与在线**。生产经验、cohort、金丝雀改为消费 CO-RSI report，保留 LaunchPad 独有的在线分流与人工晋升。
4. **阶段四：控制台**。题目、运行、候选 diff、cohort、金丝雀证据、晋升/回滚。

现有未合入的评测 PR 直接按新架构重写：被 CO-RSI 覆盖的切片改为桥接实现，LaunchPad 独有的在线能力保留。

## 风险

- **上游接口不稳定**：CO-RSI 是 `0.0.1`，必须 pin 提交并在升级时跑回归。
- **镜像膨胀**：Python 3.13 + `uv` + `openjiuwen` 依赖会显著增大控制面镜像；sidecar 独立镜像可隔离影响。
- **CI 覆盖**：仓库 CI 目前只跑 Node 测试，Python 桥接需要新增测试任务，而 `.github/workflows/` 只能由具备权限的任务以 bot PR 交付。
- **凭据边界**：模型密钥只进入 sidecar 进程，使用 CO-RSI 的 `trusted_model_gateway`，不得进入项目电脑或日志。
- **Docker 依赖**：CO-RSI 自带 sandbox，需要独立 network/volume，避免与现有 manager 争用。
