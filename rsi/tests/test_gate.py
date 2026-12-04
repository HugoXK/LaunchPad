import json
from pathlib import Path

import pytest

from launchpad_rsi.cli import main
from launchpad_rsi.gate import decide


def request(**overrides):
    value = {
        "parent": {"score": 0.5, "cost": 1000},
        "candidate": {"score": 0.7, "cost": 1100},
        "delta": 0.1,
        "novelty": 0,
    }
    value.update(overrides)
    return value


def test_a_gain_above_the_band_is_accepted_with_the_kernel_cost_rule():
    verdict = decide(request())
    assert verdict["accepted"] is True
    assert verdict["branch"] == "gain"
    assert verdict["reason"] == "accepted"
    assert round(verdict["delta_score"], 6) == 0.2
    assert verdict["cost_ok"] is True


def test_an_improvement_inside_the_band_never_passes_even_when_cost_is_flat():
    verdict = decide(request(candidate={"score": 0.55, "cost": 1000}))
    assert verdict["branch"] == "within_band"
    assert verdict["accepted"] is False


def test_a_zero_cost_side_is_missing_evidence_not_a_pass():
    verdict = decide(request(parent={"score": 0.5, "cost": 0}))
    assert verdict["accepted"] is False
    assert verdict["reason"] == "cost_unavailable"


def test_the_request_is_validated_before_the_kernel_sees_it():
    with pytest.raises(ValueError, match="delta"):
        decide(request(delta=-0.1))
    with pytest.raises(ValueError, match="novelty"):
        decide(request(novelty=-1))
    with pytest.raises(ValueError, match="parent"):
        decide(request(parent={"score": "high", "cost": 1}))


def test_cli_gate_needs_no_spec(tmp_path: Path):
    path = tmp_path / "request.json"
    path.write_text(json.dumps(request()), encoding="utf-8")
    assert main(["gate", "--request", str(path)]) == 0
