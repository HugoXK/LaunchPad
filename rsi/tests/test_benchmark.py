import hashlib
import json
from pathlib import Path

import pytest
from corsi.adapters.benchmarks.registry import benchmark as registered
from corsi.substrate.evaluation.evaluator import Task

from launchpad_rsi.grading import LaunchpadGrader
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


def config_for(tmp_path: Path):
    train = tmp_path / "train.json"
    val = tmp_path / "val.json"
    test = tmp_path / "test.json"
    paths = {"train": train, "val": val, "test": test}
    for split, path in paths.items():
        row = {
            "task_id": f"t-{split}",
            "prompt": f"Fix the {split} task",
            "context": "repo context",
            "allowed_paths": ["skills/**"],
            "expected": {"note": "private"},
        }
        path.write_text(json.dumps([row]), encoding="utf-8")
    return {
        "splits": {split: str(path) for split, path in paths.items()},
        "counts": {"train": 1, "val": 1, "test": 1},
    }


def prepared(tmp_path: Path):
    config = config_for(tmp_path)
    runtime = LaunchpadGrader.prepare(config, FakeContext(tmp_path))
    return config, runtime


def test_launchpad_benchmark_is_registered():
    register_all()
    assert registered("launchpad").source == "local"


def test_prepare_freezes_tasks_and_private_answers(tmp_path):
    _, runtime = prepared(tmp_path)
    assert len(runtime["tasks"]) == 3
    assert runtime["conditions"]["grader_id"] == "launchpad:l1-l2-v1"
    assert runtime["private_artifacts"][0]["path"].endswith("launchpad-answers.json")
    assert runtime["tasks"][0]["split"] == "train"
    assert "repo context" in runtime["tasks"][0]["public_input"]["prompt"]


def test_from_runtime_rejects_changed_metrics(tmp_path):
    _, runtime = prepared(tmp_path)
    broken = json.loads(json.dumps(runtime))
    broken["conditions"]["metrics"]["correct"]["direction"] = "minimize"
    with pytest.raises(ValueError, match="conditions changed"):
        LaunchpadGrader.from_runtime({}, broken)


def test_grade_uses_agent_signals(tmp_path):
    config, runtime = prepared(tmp_path)
    grader = LaunchpadGrader.from_runtime(config, dict(runtime, directory=str(tmp_path)))
    task_row = runtime["tasks"][0]
    task = Task(
        task_row["task_id"], task_row["content_id"], task_row["split"], task_row["public_input"]
    )
    answer = json.dumps(
        {
            "exit_code": 0,
            "checks": [{"name": "unit", "ok": True}],
            "changed_paths": ["skills/review/SKILL.md"],
            "tokens": 42,
        }
    )
    result = grader.grade(
        task,
        {
            "status": "completed",
            "output": {
                "task_id": task.task_id,
                "content_id": task.content_id,
                "repetition": 0,
                "answer": answer,
                "usage": {"total_tokens": 42},
            },
        },
        timeout=10,
    )
    assert result["scores"] == {"correct": 1, "tokens": 42}
