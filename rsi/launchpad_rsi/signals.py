"""Deterministic L1/L2 scoring shared by the LaunchPad benchmark adapter.

CO-RSI owns the benchmark protocol, the splits and the admission gate. This
module only turns one execution into a numeric result, and it fails closed:
missing or malformed evidence never becomes a pass.
"""

from __future__ import annotations

import math
import re
from typing import Any


class SignalError(ValueError):
    """Raised when the execution evidence cannot be graded at all."""


def is_canonical_repo_path(path: str) -> bool:
    if not path or path.startswith("/") or "\\" in path or "\0" in path:
        return False
    return all(segment not in ("", ".", "..") for segment in path.split("/"))


def _match_segments(parts: list[str], pattern: list[str], i: int, j: int) -> bool:
    if j == len(pattern):
        return i == len(parts)
    segment = pattern[j]
    if segment == "**":
        return any(_match_segments(parts, pattern, nxt, j + 1) for nxt in range(i, len(parts) + 1))
    if i >= len(parts):
        return False
    if not _match_segment(parts[i], segment):
        return False
    return _match_segments(parts, pattern, i + 1, j + 1)


def _match_segment(value: str, pattern: str) -> bool:
    if pattern == "*":
        return True
    if "*" not in pattern:
        return value == pattern
    expression = "^" + "[^/]*".join(re.escape(chunk) for chunk in pattern.split("*")) + "$"
    return re.match(expression, value) is not None


def matches_path_pattern(path: str, pattern: str) -> bool:
    return _match_segments(
        path.split("/"), [segment for segment in pattern.split("/") if segment], 0, 0
    )


def _number(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise SignalError(f"{field} is missing or not a finite number")
    return float(value)


def _checks(value: Any) -> list[dict[str, Any]]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise SignalError("checks must be a list")
    result = []
    for item in value:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"]:
            raise SignalError("checks must contain named records")
        result.append(item)
    return result


def _paths(value: Any, field: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise SignalError(f"{field} must be a list")
    result = []
    for item in value:
        if not isinstance(item, str) or not item or not is_canonical_repo_path(item):
            raise SignalError(f"{field} contains a non-canonical path")
        result.append(item)
    return result


def score(spec: dict[str, Any], signals: dict[str, Any]) -> dict[str, Any]:
    """Return ``{correct, tokens, reason}``; only a fully observed pass scores 1."""
    try:
        exit_code = _number(signals.get("exit_code"), "exit_code")
        checks = _checks(signals.get("checks"))
        changed = _paths(signals.get("changed_paths"), "changed_paths")
        allowed = _paths(spec.get("allowed_paths"), "allowed_paths")
        tokens = _number(signals.get("tokens"), "tokens")
    except SignalError:
        return {"correct": 0, "tokens": 0, "reason": "missing_signal"}
    if tokens < 0:
        return {"correct": 0, "tokens": 0, "reason": "missing_signal"}

    if exit_code != 0:
        return {"correct": 0, "tokens": int(tokens), "reason": "nonzero_exit"}
    if any(item.get("ok") is not True for item in checks):
        return {"correct": 0, "tokens": int(tokens), "reason": "check_failed"}

    if allowed:
        if not changed:
            return {"correct": 0, "tokens": int(tokens), "reason": "missing_signal"}
        if any(
            not any(matches_path_pattern(path, pattern) for pattern in allowed) for path in changed
        ):
            return {"correct": 0, "tokens": int(tokens), "reason": "scope_violation"}
    elif changed:
        return {"correct": 0, "tokens": int(tokens), "reason": "scope_violation"}

    return {"correct": 1, "tokens": int(tokens), "reason": "ok"}
