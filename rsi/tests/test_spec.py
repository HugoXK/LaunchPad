import json
from pathlib import Path

import pytest

from launchpad_rsi.spec import load_spec, normalize_spec


def splits(tmp_path: Path) -> dict:
    paths = {}
    for split in ("train", "val", "test"):
        path = tmp_path / f"{split}.json"
        path.write_text(json.dumps([{"task_id": split}]), encoding="utf-8")
        paths[split] = str(path)
    return paths


def request(tmp_path: Path, **overrides):
    workspace = tmp_path / "bundle"
    (workspace / "skills" / "review").mkdir(parents=True)
    (workspace / "AGENTS.md").write_text("Act.\n", encoding="utf-8")
    (workspace / "skills" / "review" / "SKILL.md").write_text("Cite.\n", encoding="utf-8")
    value = dict(
        run_id="run-1",
        workspace=str(workspace),
        splits=splits(tmp_path),
        scope=dict(editable=["AGENTS.md", "skills/**"]),
        loop=dict(max_attempts=2),
    )
    value.update(overrides)
    return value


def test_defaults_are_applied(tmp_path):
    spec = normalize_spec(request(tmp_path))
    assert spec["target"]["container_image"].startswith("corsi-pi:")
    assert spec["worker"]["container_image"].startswith("corsi-pi:")
    assert spec["scope"]["no_access"] == ["components.yaml", ".git/**", "node_modules/**"]
    assert spec["loop"]["candidates_per_round"] == 1


def test_relative_workspace_is_rejected(tmp_path):
    value = request(tmp_path)
    value["workspace"] = "bundle"
    with pytest.raises(ValueError, match="workspace must be an absolute path"):
        normalize_spec(value)


def test_unknown_field_is_rejected(tmp_path):
    value = request(tmp_path, trust_me=True)
    with pytest.raises(ValueError, match="unknown fields"):
        normalize_spec(value)


def test_splits_must_be_complete(tmp_path):
    value = request(tmp_path)
    value["splits"].pop("test")
    with pytest.raises(ValueError, match="exactly train, val and test"):
        normalize_spec(value)


def test_scope_categories_must_not_overlap(tmp_path):
    value = request(tmp_path)
    value["scope"] = dict(editable=["skills/**"], no_access=["skills/**"])
    with pytest.raises(ValueError, match="overlap"):
        normalize_spec(value)


def test_attempts_must_be_a_multiple_of_candidate_batch(tmp_path):
    value = request(tmp_path)
    value["loop"] = dict(max_attempts=3, candidates_per_round=2)
    with pytest.raises(ValueError, match="multiple"):
        normalize_spec(value)


def test_spec_file_is_read_as_json(tmp_path):
    path = tmp_path / "spec.json"
    path.write_text(json.dumps(request(tmp_path)), encoding="utf-8")
    assert load_spec(path)["run_id"] == "run-1"


def test_evaluate_mode_needs_only_the_validation_split(tmp_path):
    value = request(tmp_path, mode="evaluate")
    value["splits"] = {"val": value["splits"]["val"]}
    value["loop"] = {}
    spec = normalize_spec(value)
    assert spec["mode"] == "evaluate"
    assert spec["loop"]["max_attempts"] == 0
    assert list(spec["splits"]) == ["val"]


def test_evaluate_mode_rejects_a_search_loop(tmp_path):
    value = request(tmp_path, mode="evaluate")
    value["splits"] = {"val": value["splits"]["val"]}
    value["loop"] = {"max_attempts": 4}
    with pytest.raises(ValueError, match="evaluate mode requires loop.max_attempts=0"):
        normalize_spec(value)


def test_evaluate_mode_rejects_extra_splits(tmp_path):
    value = request(tmp_path, mode="evaluate")
    with pytest.raises(ValueError, match="exactly the val split"):
        normalize_spec(value)


def test_unknown_mode_is_rejected(tmp_path):
    with pytest.raises(ValueError, match="mode must be one of"):
        normalize_spec(request(tmp_path, mode="chat"))
