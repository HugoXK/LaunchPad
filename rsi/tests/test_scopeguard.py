import json
from pathlib import Path

import pytest

from launchpad_rsi.cli import main
from launchpad_rsi.scopeguard import check, check_request

SCOPE = {
    "editable": ["skills/**"],
    "readonly": ["AGENTS.md"],
    "no_access": ["src/**"],
}


def test_editable_change_passes_and_reports_no_rule_metadata():
    assert check(SCOPE, {"skills/triage/SKILL.md": "modified"}) == {"ok": True, "violations": []}


def test_priority_and_rule_are_reported_for_a_rejected_change():
    verdict = check(
        SCOPE,
        {"src/main.ts": "modified", "AGENTS.md": "modified", "docs/a.md": "added"},
    )
    assert verdict["ok"] is False
    assert {row["path"]: row for row in verdict["violations"]} == {
        "src/main.ts": {"path": "src/main.ts", "kind": "modified", "access": "no_access", "rule": "src/**"},
        "AGENTS.md": {"path": "AGENTS.md", "kind": "modified", "access": "readonly", "rule": "AGENTS.md"},
        "docs/a.md": {"path": "docs/a.md", "kind": "added", "access": "hidden", "rule": None},
    }


def test_request_shape_is_validated_before_reaching_the_guard():
    assert check_request({"scope": SCOPE, "changes": [{"path": "skills/a/SKILL.md", "change": "deleted"}]}) == {
        "ok": True,
        "violations": [],
    }
    with pytest.raises(ValueError, match="scope object"):
        check_request({"changes": []})
    with pytest.raises(ValueError, match="bounded changes"):
        check_request({"scope": SCOPE, "changes": "nope"})
    with pytest.raises(ValueError, match="change kind"):
        check_request({"scope": SCOPE, "changes": [{"path": "skills/a/SKILL.md", "change": "renamed"}]})
    with pytest.raises(ValueError, match="duplicate"):
        check_request(
            {"scope": SCOPE, "changes": [{"path": "skills/a", "change": "added"}, {"path": "skills/a", "change": "modified"}]}
        )


def test_cli_scope_request_needs_no_spec(tmp_path: Path):
    request = tmp_path / "request.json"
    request.write_text(
        json.dumps({"scope": SCOPE, "changes": [{"path": "src/main.ts", "change": "modified"}]}),
        encoding="utf-8",
    )
    assert main(["scope", "--request", str(request)]) == 0
