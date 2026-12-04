"""Cross-run admission decided by CO-RSI's RRSI gate.

An evolution run gates a candidate inside its own search state. LaunchPad's promotion
gate compares two *separate* evaluation runs, so it supplies the kernel with the two
measurements and the A/A band as ``delta``; the accept/reject answer comes from
``RRSIGate``'s ``judge``, not from a second implementation of the cost-growth rule.
"""

from __future__ import annotations

import math


def _number(value, name: str) -> float:
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")
    return float(value)


def _measurement(value, name: str) -> dict:
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be an object")
    return {
        "score": _number(value.get("score"), f"{name}.score"),
        "cost": _number(value.get("cost"), f"{name}.cost"),
        "cost_unit": "tokens",
    }


def decide(request) -> dict:
    """Return the kernel's gate verdict for a parent/candidate pair.

    ``delta`` is the improvement a candidate must clear: LaunchPad passes
    ``max(min_delta, measured A/A band)``. ``judge`` also owns the relative-cost rule,
    so a candidate that buys accuracy with runaway token growth is still rejected here.
    """
    if not isinstance(request, dict):
        raise ValueError("gate request must be an object")
    parent = _measurement(request.get("parent"), "parent")
    candidate = _measurement(request.get("candidate"), "candidate")
    delta = _number(request.get("delta"), "delta")
    if not 0 <= delta <= 1:
        raise ValueError("delta must be within [0,1]")
    novelty = request.get("novelty", 0)
    if type(novelty) is not int or novelty < 0:
        raise ValueError("novelty must be a nonnegative integer")

    from library.algorithms.rrsi.config import normalize_search
    from library.algorithms.rrsi.operators._rrsi import judge

    supplied = dict(request.get("config") or {})
    supplied.setdefault("feedback_scope", "val_aggregates")
    config = dict(normalize_search(supplied))
    # A zero-cost parent has no relative cost basis. That is missing evidence, not a pass.
    if parent["cost"] <= 0 or candidate["cost"] <= 0:
        return {
            "accepted": False,
            "reason": "cost_unavailable",
            "branch": "unavailable",
            "delta_score": candidate["score"] - parent["score"],
            "delta_cost": None,
            "floor_ok": False,
            "cost_ok": False,
            "novelty": novelty,
            "parent": parent,
            "candidate": candidate,
            "required_delta": delta,
        }
    result = judge(candidate, parent, parent["score"], delta, novelty, config)
    # The A/A band is LaunchPad's cross-run rule: an improvement at or below the band is
    # never promoted, even when the kernel's shaped cost rule would tolerate it.
    accepted = bool(result["accepted"] and result["branch"] == "gain")
    return {
        **result,
        "accepted": accepted,
        "reason": result["reason"] if accepted or result["reason"] != "accepted" else "within_band",
        "parent": parent,
        "candidate": candidate,
        "required_delta": delta,
    }
