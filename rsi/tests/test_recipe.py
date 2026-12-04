import json
from pathlib import Path

from corsi.kernel.recipe import load_recipe

from launchpad_rsi.recipe import build_recipe, write_recipe
from launchpad_rsi.scopeguard import check, classify
from launchpad_rsi.spec import normalize_spec


def bundle(tmp_path: Path) -> Path:
    root = tmp_path / "bundle"
    (root / "skills" / "review").mkdir(parents=True, exist_ok=True)
    (root / "AGENTS.md").write_text("Act as a reviewer.\n", encoding="utf-8")
    (root / "skills" / "review" / "SKILL.md").write_text("Cite checks.\n", encoding="utf-8")
    return root


def request(tmp_path: Path, **overrides):
    value = raw_request(tmp_path)
    value.update(overrides)
    return normalize_spec(value)


def raw_request(tmp_path: Path) -> dict:
    paths = {}
    for split in ("train", "val", "test"):
        path = tmp_path / f"{split}.json"
        path.write_text(json.dumps([{"task_id": split}]), encoding="utf-8")
        paths[split] = str(path)
    return dict(
        run_id="run-1",
        workspace=str(bundle(tmp_path)),
        splits=paths,
        scope=dict(editable=["AGENTS.md", "skills/**"]),
        loop=dict(max_attempts=2),
    )


def test_recipe_declares_the_launchpad_harness_and_benchmark(tmp_path):
    recipe = build_recipe(request(tmp_path), source=bundle(tmp_path))
    assert recipe["target"]["adapter"]["config"]["backend"] == "launchpad"
    assert recipe["target"]["adapter"]["config"]["workspace"] == str(bundle(tmp_path))
    assert recipe["evaluation"]["benchmark"]["module"] == "launchpad_rsi.grading"
    assert recipe["evaluation"]["benchmark"]["config"]["counts"] == {
        "train": 1,
        "val": 1,
        "test": 1,
    }


def test_recipe_maps_scope_onto_rrsi_components(tmp_path):
    recipe = build_recipe(request(tmp_path), source=bundle(tmp_path))
    config = recipe["orchestrator"]["config"]
    assert config["components"] == {
        "prompt": ["AGENTS.md"],
        "skills": ["skills/**"],
    }
    assert config["structural_components"] == ["skills"]
    assert recipe["scope"]["editable"] == ["AGENTS.md", "skills/**"]


def test_recipe_uses_the_model_driven_worker(tmp_path):
    recipe = build_recipe(request(tmp_path), source=bundle(tmp_path))
    client = recipe["worker"]["client"]
    assert client["name"] == "AgentClient"
    assert client["config"]["backend"] == "pi"


def test_generated_recipe_loads_in_the_pinned_kernel(tmp_path, monkeypatch):
    for key in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "MODEL_NAME"):
        monkeypatch.setenv(key, "test")
    path = write_recipe(
        request(tmp_path), tmp_path / "recipe.yaml", source=bundle(tmp_path)
    )
    resolved = load_recipe(path)
    assert resolved.config["orchestrator"]["use"] == "rrsi"
    assert resolved.config["target"]["adapter"]["config"]["backend"] == "launchpad"


def test_evaluate_recipe_is_a_frozen_measurement(tmp_path, monkeypatch):
    for key in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "MODEL_NAME"):
        monkeypatch.setenv(key, "test")
    value = raw_request(tmp_path)
    value["mode"] = "evaluate"
    value["splits"] = {"val": value["splits"]["val"]}
    value["loop"] = {"max_attempts": 0}
    spec = normalize_spec(value)
    path = write_recipe(spec, tmp_path / "recipe.yaml", source=bundle(tmp_path))
    resolved = load_recipe(path)
    assert resolved.config["orchestrator"]["use"] == "evaluation"
    assert resolved.config["loop"]["max_attempts"] == 0
    assert resolved.config["worker"] is None
    assert resolved.config["evaluation"]["benchmark"]["config"]["counts"] == {
        "train": 0,
        "val": 1,
        "test": 0,
    }


def test_candidate_scope_follows_corsi_rules(tmp_path):
    scope = request(tmp_path)["scope"]
    assert classify(scope, ["AGENTS.md", "skills/review/SKILL.md", "src/main.ts"]) == {
        "AGENTS.md": "editable",
        "skills/review/SKILL.md": "editable",
        "src/main.ts": "hidden",
    }
    assert check(scope, ["AGENTS.md", "skills/review/SKILL.md"])["ok"] is True
    verdict = check(scope, {"skills/review/SKILL.md": "modified", "src/main.ts": "added"})
    assert verdict["ok"] is False
    assert verdict["violations"] == [
        dict(path="src/main.ts", kind="added", access="hidden", rule=None)
    ]
