import hashlib
import json
from pathlib import Path

import pytest
from corsi.adapters.benchmarks.registry import benchmark as registered
from corsi.substrate.evaluation.evaluator import Task

from launchpad_rsi.grading import LaunchpadGrader, parse_unified_diff_paths
from launchpad_rsi.registry import register_all


class FakeContext:
    def __init__(self, root: Path):
        self.root = root

    def write_json(self, relative, value):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        data = json.dumps(value, sort_keys=True, ensure_ascii=False).encode("utf-8")
        path.write_bytes(data)
        return {"path": relative, "sha256": hashlib.sha256(data).hexdigest()}


def workspace(tmp_path: Path) -> Path:
    root = tmp_path / "workspace"
    (root / "skills" / "review").mkdir(parents=True)
    (root / "AGENTS.md").write_text("Act as a reviewer.\n", encoding="utf-8")
    (root / "skills" / "review" / "SKILL.md").write_text("Cite checks.\n", encoding="utf-8")
    return root


def rows(tmp_path: Path):
    return {
        "train": [
            {
                "task_id": "t-train",
                "prompt": "Train: make the reviewer skill cite failing checks",
                "context": "repo context",
                "allowed_paths": ["skills/**"],
                "verify": [{"name": "cites-checks", "command": "grep -q 'failing checks' skills/review/SKILL.md"}],
                "expected": {"note": "private"},
            }
        ],
        "val": [
            {
                "task_id": "t-val",
                "prompt": "Val: make the reviewer skill cite failing checks",
                "context": "repo context",
                "allowed_paths": ["skills/**"],
                "verify": [{"name": "cites-checks", "command": "grep -q 'failing checks' skills/review/SKILL.md"}],
                "expected": {"note": "private"},
            }
        ],
        "test": [
            {
                "task_id": "t-test",
                "prompt": "Test: make the reviewer skill cite failing checks",
                "context": "repo context",
                "allowed_paths": ["skills/**"],
                "verify": [{"name": "cites-checks", "command": "grep -q 'failing checks' skills/review/SKILL.md"}],
                "expected": {"note": "private"},
            }
        ],
    }


def config_for(tmp_path: Path):
    paths = {}
    for split, items in rows(tmp_path).items():
        path = tmp_path / f"{split}.json"
        path.write_text(json.dumps(items), encoding="utf-8")
        paths[split] = str(path)
    return {
        "splits": paths,
        "counts": {"train": 1, "val": 1, "test": 1},
        "workspace": str(workspace(tmp_path)),
    }


def prepared(tmp_path: Path):
    config = LaunchpadGrader.normalize_config(config_for(tmp_path), base_dir=tmp_path)
    runtime = LaunchpadGrader.prepare(config, FakeContext(tmp_path))
    return config, runtime


def task_of(runtime, index=0):
    row = runtime["tasks"][index]
    return Task(row["task_id"], row["content_id"], row["split"], row["public_input"])


def evidence(task, answer, tokens=42):
    return {
        "status": "completed",
        "output": {
            "task_id": task.task_id,
            "content_id": task.content_id,
            "repetition": 0,
            "answer": answer,
            "usage": {"total_tokens": tokens},
        },
    }


def test_launchpad_benchmark_and_harness_are_registered():
    register_all()
    assert registered("launchpad").source == "local"
    from corsi.agents.registry import harness

    assert harness("launchpad").container_entry == harness("pi").container_entry


def test_prepare_freezes_tasks_and_private_answers(tmp_path):
    _, runtime = prepared(tmp_path)
    assert len(runtime["tasks"]) == 3
    assert runtime["conditions"]["grader_id"] == "launchpad:l1-l2-v2"
    assert runtime["private_artifacts"][0]["path"].endswith("launchpad-answers.json")
    assert runtime["tasks"][0]["split"] == "train"


def test_from_runtime_rejects_changed_metrics(tmp_path):
    config, runtime = prepared(tmp_path)
    broken = json.loads(json.dumps(runtime))
    broken["conditions"]["metrics"]["correct"]["direction"] = "minimize"
    with pytest.raises(ValueError, match="conditions changed"):
        LaunchpadGrader.from_runtime(config, dict(broken, directory=str(tmp_path)))


def test_unknown_task_field_is_rejected(tmp_path):
    config = config_for(tmp_path)
    items = rows(tmp_path)["train"]
    items[0]["trust_me"] = True
    Path(config["splits"]["train"]).write_text(json.dumps(items), encoding="utf-8")
    with pytest.raises(ValueError, match="Unknown task fields"):
        LaunchpadGrader.prepare(config, FakeContext(tmp_path))


def test_in_scope_patch_that_passes_verification_scores_one(tmp_path):
    config, runtime = prepared(tmp_path)
    grader = LaunchpadGrader.from_runtime(config, dict(runtime, directory=str(tmp_path)))
    task = task_of(runtime)
    answer = json.dumps(
        {"files": {"skills/review/SKILL.md": "Always cite failing checks.\n"}}
    )
    result = grader.grade(task, evidence(task, answer), timeout=10)
    assert result["scores"] == {"correct": 1, "tokens": 42}


def test_patch_that_fails_verification_scores_zero(tmp_path):
    config, runtime = prepared(tmp_path)
    grader = LaunchpadGrader.from_runtime(config, dict(runtime, directory=str(tmp_path)))
    task = task_of(runtime)
    answer = json.dumps({"files": {"skills/review/SKILL.md": "No citation here.\n"}})
    result = grader.grade(task, evidence(task, answer), timeout=10)
    assert result["scores"]["correct"] == 0


def test_out_of_scope_patch_fails_even_when_verification_passes(tmp_path):
    config, runtime = prepared(tmp_path)
    grader = LaunchpadGrader.from_runtime(config, dict(runtime, directory=str(tmp_path)))
    task = task_of(runtime)
    answer = json.dumps(
        {
            "files": {
                "skills/review/SKILL.md": "Always cite failing checks.\n",
                "src/main.ts": "export {};\n",
            }
        }
    )
    result = grader.grade(task, evidence(task, answer), timeout=10)
    assert result["scores"]["correct"] == 0


def test_agent_self_report_is_not_a_signal(tmp_path):
    config, runtime = prepared(tmp_path)
    grader = LaunchpadGrader.from_runtime(config, dict(runtime, directory=str(tmp_path)))
    task = task_of(runtime)
    answer = json.dumps({"exit_code": 0, "checks": [{"name": "unit", "ok": True}]})
    result = grader.grade(task, evidence(task, answer), timeout=10)
    assert result["scores"]["correct"] == 0


def test_verification_does_not_mutate_the_workspace(tmp_path):
    config, runtime = prepared(tmp_path)
    grader = LaunchpadGrader.from_runtime(config, dict(runtime, directory=str(tmp_path)))
    task = task_of(runtime)
    answer = json.dumps({"files": {"skills/review/SKILL.md": "Always cite failing checks.\n"}})
    grader.grade(task, evidence(task, answer), timeout=10)
    original = (Path(config["workspace"]) / "skills/review/SKILL.md").read_text()
    assert original == "Cite checks.\n"


def test_unified_diff_paths_cover_creates_and_deletions():
    patch = (
        "diff --git a/skills/a/SKILL.md b/skills/a/SKILL.md\n"
        "--- a/skills/a/SKILL.md\n+++ b/skills/a/SKILL.md\n"
        "@@ -1 +1 @@\n-old\n+new\n"
        "diff --git a/skills/b/SKILL.md b/skills/b/SKILL.md\n"
        "deleted file mode 100644\n--- a/skills/b/SKILL.md\n+++ /dev/null\n"
    )
    assert parse_unified_diff_paths(patch) == ["skills/a/SKILL.md", "skills/b/SKILL.md"]


def test_diff_that_escapes_the_workspace_is_rejected():
    with pytest.raises(ValueError):
        parse_unified_diff_paths("diff --git a/../x b/../x\n")
