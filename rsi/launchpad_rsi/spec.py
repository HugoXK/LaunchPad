"""Translate a LaunchPad evaluation request into a frozen CO-RSI Recipe.

The control plane owns tasks, credentials and the repository. This module turns
that request into the single JSON-like document CO-RSI understands, and never
runs anything: it validates the request, maps LaunchPad role resources onto
CO-RSI components, and writes ``recipe.yaml``.

Everything here is *authoring* only. The evaluation kernel, the scope guard, the
snapshots and every operator come from the pinned CO-RSI checkout.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from pathlib import Path

from corsi.agents.components import read_yaml, rules
from corsi.agents.registry import harness
from corsi.contracts.models import ScopeSpec
from corsi.substrate.storage.scope_guard import ScopeGuard

SPLITS = ("train", "val", "test")
DEFAULT_SCOPE = dict(
    editable=["AGENTS.md", "skills/**"],
    readonly=[],
    no_access=["components.yaml", ".git/**", "node_modules/**"],
)
DEFAULT_TARGET = dict(
    container_image="corsi-pi:1.6.0",
    timeout=300,
    max_calls=12,
    max_tokens=4096,
    reasoning_effort=None,
)
DEFAULT_WORKER = dict(
    container_image="corsi-pi:1.6.0",
    timeout=300,
    max_calls=16,
    max_tokens=8192,
)
DEFAULT_LOOP = dict(max_attempts=4, candidates_per_round=1, stage_timeout=300, max_retries=0)
MAX_ATTEMPTS = 200
MAX_TASKS = 5000
MAX_TOKENS = 10**9
MODES = ("evaluate", "evolve")


def _fail(message: str) -> None:
    raise ValueError("spec: " + message)


def _mapping(value, field: str) -> dict:
    if not isinstance(value, Mapping):
        _fail(f"{field} must be an object")
    return dict(value)


def _text(value, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        _fail(f"{field} must be a non-empty string")
    return value.strip()


def _integer(value, field: str, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        _fail(f"{field} must be an integer between {minimum} and {maximum}")
    return value


def _absolute(value, field: str) -> str:
    path = Path(_text(value, field))
    if not path.is_absolute():
        _fail(f"{field} must be an absolute path")
    return str(path)


def _patterns(value, field: str) -> list[str]:
    if not isinstance(value, list) or any(not isinstance(item, str) or not item for item in value):
        _fail(f"{field} must be a list of non-empty strings")
    if value:
        import warnings

        from corsi.substrate.storage.scope_guard import ScopeWarning

        # Reject the rules CO-RSI would reject later, with a message that names the field.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", ScopeWarning)
            ScopeGuard(ScopeSpec(list(value)))
    return list(value)


def load_spec(path: str | Path) -> dict:
    """Read and validate a spec file without touching the network or Docker."""
    raw = Path(path).read_text(encoding="utf-8")
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        _fail(f"invalid JSON at line {exc.lineno}: {exc.msg}")
    return normalize_spec(value)


def normalize_spec(value) -> dict:
    value = _mapping(value, "spec")
    known = {
        "schema_version", "run_id", "workspace", "splits", "scope", "target", "worker",
        "loop", "budget", "evaluation", "orchestrator", "mode",
    }
    unknown = set(value) - known
    if unknown:
        _fail(f"unknown fields: {sorted(unknown)}")
    schema = value.get("schema_version", 1)
    if schema != 1:
        _fail("unsupported schema_version")

    mode = _text(value.get("mode", "evolve"), "mode")
    if mode not in MODES:
        _fail(f"mode must be one of {list(MODES)}")
    split_files = _mapping(value.get("splits"), "splits")
    # A frozen evaluation measures one snapshot on the Validation port, so it needs only that
    # split; an evolution run needs Train and Validation to search and Test to report.
    if mode == "evaluate":
        if set(split_files) != {"val"}:
            _fail("evaluate mode needs exactly the val split")
    elif set(split_files) != set(SPLITS):
        _fail("splits must contain exactly train, val and test")
    splits = {name: _absolute(split_files[name], f"splits.{name}") for name in split_files}

    scope = dict(DEFAULT_SCOPE)
    supplied = value.get("scope")
    if supplied is not None:
        supplied = _mapping(supplied, "scope")
        if set(supplied) - set(DEFAULT_SCOPE):
            _fail(f"unknown scope fields: {sorted(set(supplied) - set(DEFAULT_SCOPE))}")
        scope.update(supplied)
    scope = {
        key: _patterns(scope[key], f"scope.{key}")
        for key in ("editable", "readonly", "no_access")
    }
    for left, right in (("editable", "readonly"), ("editable", "no_access"), ("readonly", "no_access")):
        overlap = set(scope[left]) & set(scope[right])
        if overlap:
            _fail(f"scope.{left} and scope.{right} overlap: {sorted(overlap)}")

    loop = dict(DEFAULT_LOOP)
    supplied_loop = _mapping(value.get("loop", {}) or {}, "loop")
    unknown_loop = set(supplied_loop) - set(DEFAULT_LOOP)
    if unknown_loop:
        _fail(f"unknown loop fields: {sorted(unknown_loop)}")
    if mode == "evaluate" and supplied_loop.get("max_attempts", 0) != 0:
        _fail("evaluate mode requires loop.max_attempts=0")
    loop.update(supplied_loop)
    if mode == "evaluate":
        loop["max_attempts"] = 0
    loop["max_attempts"] = _integer(loop["max_attempts"], "loop.max_attempts", 0, MAX_ATTEMPTS)
    loop["stage_timeout"] = _integer(loop["stage_timeout"], "loop.stage_timeout", 1, 86400)
    loop["max_retries"] = _integer(loop.get("max_retries", 0), "loop.max_retries", 0, 20)
    candidates = _integer(
        loop.get("candidates_per_round", 1), "loop.candidates_per_round", 1, 20
    )
    if loop["max_attempts"] and loop["max_attempts"] % candidates:
        _fail("loop.max_attempts must be a multiple of candidates_per_round")
    if loop["max_attempts"] and loop["max_attempts"] < 1:
        _fail("loop.max_attempts must be positive when evolution is enabled")
    loop["candidates_per_round"] = candidates

    budget = dict(value.get("budget") or {})
    if set(budget) - {"token_limit", "cost_limit", "currency", "cost_basis"}:
        _fail(f"unknown budget fields: {sorted(set(budget) - {'token_limit', 'cost_limit', 'currency', 'cost_basis'})}")
    if budget.get("token_limit") is not None:
        budget["token_limit"] = _integer(budget["token_limit"], "budget.token_limit", 1, MAX_TOKENS)

    evaluation = dict(value.get("evaluation") or {})
    if set(evaluation) - {"repetitions", "execution_timeout", "grading_timeout"}:
        _fail("unknown evaluation fields")
    evaluation["repetitions"] = _integer(evaluation.get("repetitions", 1), "evaluation.repetitions", 1, 10)
    for key in ("execution_timeout", "grading_timeout"):
        if key in evaluation:
            evaluation[key] = _integer(evaluation[key], f"evaluation.{key}", 1, 86400)

    target = dict(DEFAULT_TARGET)
    supplied_target = _mapping(value.get("target", {}) or {}, "target")
    unknown_target = set(supplied_target) - set(DEFAULT_TARGET)
    if unknown_target:
        _fail(f"unknown target fields: {sorted(unknown_target)}")
    target.update(supplied_target)
    worker = dict(DEFAULT_WORKER)
    supplied_worker = _mapping(value.get("worker", {}) or {}, "worker")
    unknown_worker = set(supplied_worker) - set(DEFAULT_WORKER)
    if unknown_worker:
        _fail(f"unknown worker fields: {sorted(unknown_worker)}")
    worker.update(supplied_worker)
    for name, block in (("target", target), ("worker", worker)):
        block["container_image"] = _text(block["container_image"], f"{name}.container_image")
        for key in ("timeout", "max_calls", "max_tokens"):
            block[key] = _integer(block[key], f"{name}.{key}", 1, 10**6)

    workspace = _absolute(value.get("workspace"), "workspace")
    if not Path(workspace).is_dir():
        _fail("workspace must be an existing directory")

    orchestrator = dict(value.get("orchestrator") or {})
    if set(orchestrator) - {"use", "components", "structural_components", "objective"}:
        _fail("unknown orchestrator fields")

    return dict(
        schema_version=1,
        mode=mode,
        run_id=_text(value.get("run_id"), "run_id"),
        workspace=workspace,
        splits=splits,
        scope=scope,
        target=target,
        worker=worker,
        loop=loop,
        budget=budget,
        evaluation=evaluation,
        orchestrator=orchestrator,
    )


def declared_resources(harness_name: str = "launchpad") -> dict:
    """Read the Harness's own resource manifest through CO-RSI's own parser."""
    manifest = harness(harness_name).resource_manifest
    value = read_yaml(Path(manifest).read_bytes())
    if not isinstance(value, dict) or harness_name not in value:
        raise ValueError(f"spec: resource manifest has no {harness_name} section")
    return rules(value[harness_name])


def components_for(editable: Iterable[str], declarations: Mapping) -> dict:
    """Map editable path patterns onto the component names CO-RSI knows."""
    result: dict[str, list[str]] = {}
    for pattern in editable:
        name = next(
            (name for name, paths in declarations.items() if pattern in paths),
            None,
        )
        if name is None:
            raise ValueError(f"spec: scope.editable '{pattern}' is not a declared resource")
        result.setdefault(name, []).append(pattern)
    return result


def structural_components(components: Mapping) -> list[str]:
    """Components whose patterns can add or remove whole files or bundles."""
    return sorted(name for name, paths in components.items() if any("*" in path for path in paths))
