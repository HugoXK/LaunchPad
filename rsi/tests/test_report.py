import json
from pathlib import Path

from launchpad_rsi.report import _decision, collect_report


def test_unreadable_run_is_fail_closed(tmp_path):
    report = collect_report(tmp_path, exit_code=2, stderr="boom")
    assert report["status"] == "unreadable"
    assert report["exit_code"] == 2
    assert report["per_task"] == []
    assert report["evaluations"] == []
    assert report["stderr"] == "boom"


def test_gate_decision_is_read_from_the_finished_attempt():
    terminal = {
        "event": {
            "attempt_id": "attempt-1",
            "status": "rejected",
            "stage": "gate",
            "reason": json.dumps(
                {"accepted": False, "delta_score": -0.02, "delta_cost": 12.5}
            ),
        }
    }
    decision = _decision(terminal)
    assert decision == {
        "accepted": False,
        "delta_score": -0.02,
        "delta_cost": 12.5,
        "quality_floor": None,
        "reason": None,
    }


def test_plain_text_reason_is_not_mistaken_for_a_decision():
    assert _decision({"event": {"reason": "no actual diff"}}) is None
    assert _decision({"event": {}}) is None
