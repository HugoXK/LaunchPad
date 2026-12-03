"""CO-RSI benchmark adapter that grades LaunchPad coding tasks.

The agent answers with one JSON object describing what it observed and changed:

    {"exit_code": 0, "checks": [{"name": "unit", "ok": true}],
     "changed_paths": ["src/a.ts"], "tokens": 1234}

The adapter never trusts a summary the agent did not observe: missing or
malformed fields fail closed through :func:`launchpad_rsi.signals.score`.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict
from pathlib import Path

from corsi.substrate.evaluation.evaluator import AdapterError, Task

from .signals import score as score_signals

SPLITS = ("train", "val", "test")
GRADER_ID = "launchpad:l1-l2-v1"


def _identity(value) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")
    ).hexdigest()


def _load_rows(path: Path) -> list[dict]:
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        raise ValueError(f"Split is empty: {path.name}")
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        value = [json.loads(line) for line in raw.splitlines() if line.strip()]
    if not isinstance(value, list) or not value:
        raise ValueError(f"Split must be a non-empty JSON array: {path.name}")
    return value


class LaunchpadGrader:
    grading_timeout = 600
    grader_id = GRADER_ID
    metrics = {
        "correct": dict(
            unit="fraction", direction="maximize", aggregation="mean", zero_is_failure=True
        ),
        "tokens": dict(unit="token", direction="minimize", aggregation="mean"),
    }
    failure_scores = {"correct": 0, "tokens": 0}

    @classmethod
    def normalize_config(cls, config, *, base_dir):
        splits = config.get("splits")
        if not isinstance(splits, dict) or not splits:
            raise ValueError("LaunchPad grading requires split files")
        return dict(
            splits={split: str(path) for split, path in splits.items()},
            counts=config.get("counts"),
        )

    @classmethod
    def prepare(cls, config, context):
        tasks, references, ids, contents = [], {}, set(), set()
        for split, path in config["splits"].items():
            if split not in SPLITS:
                raise ValueError(f"Unknown split: {split}")
            for row in _load_rows(Path(path)):
                fields = set(row) - {"task_id", "prompt", "context", "allowed_paths", "expected"}
                if fields:
                    raise ValueError(f"Unknown task fields: {sorted(fields)}")
                task_id = row.get("task_id")
                prompt = row.get("prompt")
                if not isinstance(task_id, str) or not task_id:
                    raise ValueError("Task requires a non-empty task_id")
                if not isinstance(prompt, str) or not prompt.strip():
                    raise ValueError("Task requires a non-empty prompt")
                context_text = row.get("context") or ""
                if not isinstance(context_text, str):
                    raise ValueError("Task context must be text")
                public = dict(
                    prompt=(prompt + "\n\nContext:\n" + context_text) if context_text else prompt,
                    allowed_paths=list(row.get("allowed_paths") or []),
                )
                content_id = _identity(public)
                if task_id in ids or content_id in contents:
                    raise ValueError("Duplicate task id or identical task content")
                ids.add(task_id)
                contents.add(content_id)
                task = Task(task_id, content_id, split, public)
                tasks.append(asdict(task))
                references[task_id] = dict(
                    content_id=content_id,
                    split=split,
                    allowed_paths=public["allowed_paths"],
                    expected=row.get("expected"),
                )
        if not tasks:
            raise ValueError("Benchmark has no tasks")
        private = context.write_json("private/launchpad-answers.json", references)
        runtime_id = _identity(dict(tasks=tasks, answers_sha256=private["sha256"]))
        return dict(
            schema_version=1,
            tasks=tasks,
            public_artifacts=[],
            private_artifacts=[private],
            conditions=dict(
                grader_id=GRADER_ID,
                runtime_id=runtime_id,
                metrics=cls.metrics,
                failure_scores=cls.failure_scores,
                execution={},
                grading=dict(answers=private),
            ),
        )

    @classmethod
    def from_runtime(cls, config, runtime):
        conditions = runtime["conditions"]
        if conditions["grader_id"] != GRADER_ID or conditions["metrics"] != cls.metrics:
            raise ValueError("LaunchPad grading conditions changed")
        answers = conditions["grading"]["answers"]
        if answers not in runtime["private_artifacts"]:
            raise ValueError("Answers must be a declared private artifact")
        return cls(runtime["directory"], conditions["runtime_id"], answers)

    def __init__(self, directory, runtime_id, answers):
        self.directory = Path(directory)
        self.runtime_id = runtime_id
        self.answers = dict(answers)

    def grade(self, task, output, *, timeout):
        from corsi.substrate.storage._archive_storage import artifact_digest, read_regular

        if artifact_digest(self.directory, self.answers["path"]) != self.answers["sha256"]:
            raise AdapterError("Private grading artifact changed", fatal=True)
        references = json.loads(read_regular(self.directory, self.answers["path"]))
        reference = references[task.task_id]
        if reference["content_id"] != task.content_id or reference["split"] != task.split:
            raise AdapterError("Grading task identity mismatch", fatal=True)

        evidence = output.get("output")
        identity = (
            ("task_id", task.task_id),
            ("content_id", task.content_id),
            ("repetition", task.repetition),
        )
        if not isinstance(evidence, dict) or any(
            evidence.get(key) != value for key, value in identity
        ):
            raise AdapterError("Agent output task identity mismatch", fatal=True)
        if output.get("status") != "completed":
            raise AdapterError("Agent execution incomplete", fatal=True)

        signals = self._parse_signals(evidence.get("answer"))
        if "tokens" not in signals:
            usage = evidence.get("usage") or {}
            if isinstance(usage.get("total_tokens"), int):
                signals["tokens"] = usage["total_tokens"]
        result = score_signals(dict(allowed_paths=reference["allowed_paths"]), signals)
        return dict(scores=dict(correct=result["correct"], tokens=result["tokens"]), artifacts=[])

    @staticmethod
    def _parse_signals(answer) -> dict:
        if not isinstance(answer, str) or not answer.strip():
            return {}
        try:
            value = json.loads(answer)
        except json.JSONDecodeError:
            return {}
        return value if isinstance(value, dict) else {}

    def aggregate(self, scores):
        return {
            key: (sum(item[key] for item in scores) / len(scores) if scores else 0)
            for key in self.metrics
        }
