"""Project a committed CO-RSI run into the LaunchPad evaluation report.

The projection is read-only and fail-closed: a task counts as graded only when
CO-RSI recorded ``status == "graded"`` for a complete evaluation. Anything else
is reported as evidence, never as a score.
"""

from __future__ import annotations

import json
from pathlib import Path

from corsi.substrate.storage.archive import Archive
from corsi.views.reporting import read_report

SCHEMA_VERSION = 1


def collect_report(run_dir: str | Path, *, exit_code: int = 0, stderr: str = "") -> dict:
    """Return a normalised report for a run directory, tolerating partial runs."""
    directory = Path(run_dir)
    try:
        raw = read_report(directory)
    except (OSError, ValueError) as exc:
        return dict(
            schema_version=SCHEMA_VERSION,
            status="unreadable",
            error=f"{type(exc).__name__}: {exc}",
            exit_code=exit_code,
            stderr=stderr[-8000:],
            attempts=[],
            evaluations=[],
            per_task=[],
            usage={},
        )
    per_task = _per_task(directory, raw)
    evaluations = [
        {
            key: row.get(key)
            for key in (
                "evaluation_id", "split", "complete", "coverage", "metrics", "failures",
                "planned", "valid", "failure_scored", "errors", "cancelled", "not_started",
            )
        }
        for row in raw.get("evaluations", [])
    ]
    return dict(
        schema_version=SCHEMA_VERSION,
        run_id=raw["run_id"],
        status=raw["status"],
        mode=raw.get("mode"),
        reason=raw.get("reason"),
        root_id=raw.get("root_id"),
        # CO-RSI's benchmark identity: two runs that report the same runtime_id scored the same
        # prepared task bank with the same grader, so their numbers are comparable.
        runtime_id=_runtime_id(raw),
        selected_version=raw.get("selected_version"),
        complete_read=raw.get("complete_read", False),
        warning=raw.get("warning"),
        attempts=[_attempt(row) for row in raw.get("attempts", [])],
        evaluations=evaluations,
        per_task=per_task,
        usage=raw.get("usage") or {},
        exit_code=exit_code,
        stderr=stderr[-8000:],
    )


def _runtime_id(raw: dict) -> str | None:
    """Read the prepared benchmark identity CO-RSI records on each evaluation."""
    for row in raw.get("evaluations", []):
        conditions = row.get("conditions")
        if isinstance(conditions, dict) and isinstance(conditions.get("runtime_id"), str):
            return conditions["runtime_id"]
    return None


def _attempt(row: dict) -> dict:
    terminal = row.get("terminal") or {}
    event = terminal.get("event") or {}
    decision = _decision(terminal)
    return dict(
        attempt=event.get("attempt_id") or row.get("attempt_id"),
        status=event.get("status"),
        stage=event.get("stage"),
        reason=event.get("reason"),
        decision=decision,
        parent=(event.get("parent") or {}).get("snapshot_id"),
        candidate=(event.get("candidate") or {}).get("snapshot_id"),
    )


def _decision(terminal: dict) -> dict | None:
    """Read the gate verdict RRSI records as JSON on the finished attempt."""
    event = terminal.get("event") or {}
    reason = event.get("reason")
    if not isinstance(reason, str):
        return None
    try:
        value = json.loads(reason)
    except json.JSONDecodeError:
        return None
    if not isinstance(value, dict) or "accepted" not in value:
        return None
    return {
        key: value.get(key)
        for key in ("accepted", "delta_score", "delta_cost", "quality_floor", "reason")
    }


def _per_task(directory: Path, raw: dict) -> list[dict]:
    from corsi.substrate.evaluation.evaluation_records import EvaluationRecorder

    if not (directory / "archive.jsonl").is_file():
        return []
    archive = Archive(directory, raw["run_id"], read_only=True)
    recorder = EvaluationRecorder(archive)
    rows = []
    for evaluation in raw.get("evaluations", []):
        try:
            facts = recorder.load(evaluation["evaluation_id"])
        except (OSError, ValueError):
            continue
        for fact in facts:
            if fact.get("kind") != "item":
                continue
            item = fact.get("item") or {}
            rows.append(
                dict(
                    evaluation_id=evaluation["evaluation_id"],
                    split=evaluation.get("split"),
                    task_id=item.get("task_id"),
                    repetition=item.get("repetition"),
                    status=item.get("status"),
                    score_source=item.get("score_source"),
                    scores=item.get("scores"),
                    changed_paths=_changed_paths(item),
                )
            )
    return rows


def _changed_paths(item: dict) -> list[str]:
    from .grading import _parse_answer, parse_unified_diff_paths

    for call in reversed(item.get("calls") or []):
        if call.get("stage") != "execute":
            continue
        answer = ((call.get("result") or {}).get("output") or {}).get("answer")
        parsed = _parse_answer(answer)
        if parsed is None:
            return []
        try:
            return sorted(parsed["files"]) if "files" in parsed else parse_unified_diff_paths(parsed["patch"])
        except ValueError:
            return []
    return []
