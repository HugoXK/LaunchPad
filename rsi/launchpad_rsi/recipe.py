"""Author the frozen Recipe CO-RSI executes for one LaunchPad evaluation.

A Recipe is CO-RSI's own durable input contract, so the bridge writes the file
CO-RSI would have written and lets ``corsi run`` normalise and validate it.
LaunchPad never re-implements the kernel.

Layout produced here:

* ``target``  – CO-RSI's ``AgentTarget`` bound to the registered ``launchpad``
  Harness, which materialises a role bundle (``AGENTS.md`` + ``skills/**``) and
  runs it in the pinned Pi container.
* ``worker``  – the model-driven operator agent (diagnose / optimize / critic),
  also Pi, with its own call budget.
* ``orchestrator`` – CO-RSI RRSI: rounds of candidate patches judged by the
  Validation split and admitted by ``rrsi_gate``.
* ``evaluation`` – the LaunchPad benchmark adapter, which applies each proposed
  patch and runs the task's own verification commands.
"""

from __future__ import annotations

from pathlib import Path

import yaml

from .spec import components_for, declared_resources, structural_components

BENCHMARK_MODULE = "launchpad_rsi.grading"
BENCHMARK_NAME = "LaunchpadGrader"
TARGET_ADAPTER = dict(
    module="corsi.adapters.targets.harness.agent",
    name="AgentTarget",
)
WORKER_CLIENT = dict(module="corsi.adapters.workers.client", name="AgentClient")
RRSI_OPERATORS = dict(
    select=dict(use="latest_accepted"),
    rollout=dict(use="full_or_random_sampler"),
    diagnose=dict(module="library.common.operators.diagnose.native_agent", name="NativeDiagnose"),
    optimize=dict(
        use="rrsi_patch",
        config=dict(
            objective=(
                "Improve the reusable LaunchPad role bundle from Train evidence; "
                "never hardcode task answers or test fixtures."
            )
        ),
    ),
    filter=dict(use="rrsi_critic", config=dict(required_entries={"AGENTS.md": True})),
    gate=dict(use="rrsi_gate"),
)
RRSI_DEFAULTS = dict(
    algorithm="rrsi",
    min_edits=1,
    max_edits=4,
    noise_band=None,
    noise_note="",
    calibration_repeats=2,
    calibration_z=2.0,
    beta0=0.1,
    beta1=40.0,
    w_s=100.0,
    w_c=15.0,
    w_n=0.0,
    stall_window=3,
    prune_window=4,
    exploration_slots=0,
    cost_metric="tokens",
    score_min=0.0,
    score_max=1.0,
    feedback_scope="val_aggregates",
)


def target_options(spec: dict) -> dict:
    block = spec["target"]
    options = dict(
        backend="launchpad",
        workspace=spec["workspace"],
        container_image=block["container_image"],
        timeout=block["timeout"],
        max_calls=block["max_calls"],
        max_tokens=block["max_tokens"],
        model_only_network=True,
        trusted_model_gateway=True,
        upstream_stream=True,
    )
    if block.get("reasoning_effort"):
        options["reasoning_effort"] = block["reasoning_effort"]
    return options


def worker_client(spec: dict) -> dict:
    block = spec["worker"]
    return dict(
        module=WORKER_CLIENT["module"],
        name=WORKER_CLIENT["name"],
        config=dict(
            backend="pi",
            container_image=block["container_image"],
            timeout=block["timeout"],
            max_calls=block["max_calls"],
            max_tokens=block["max_tokens"],
            model_only_network=True,
            trusted_model_gateway=True,
            upstream_stream=True,
        ),
    )


def orchestrator_config(spec: dict) -> dict:
    declarations = declared_resources()
    components = components_for(spec["scope"]["editable"], declarations)
    config = dict(RRSI_DEFAULTS)
    config.update(spec["orchestrator"].get("components") or {})
    if not spec["orchestrator"].get("components"):
        config["components"] = components
    config["structural_components"] = (
        spec["orchestrator"].get("structural_components")
        if "structural_components" in spec["orchestrator"]
        else structural_components(config["components"])
    )
    config["candidates_per_round"] = spec["loop"]["candidates_per_round"]
    return config


def build_recipe(spec: dict, *, source: str | Path) -> dict:
    """Return the complete Recipe document for one spec."""
    source_path = Path(source)
    if not source_path.is_dir():
        raise ValueError(f"recipe: target source does not exist: {source_path}")
    loop = spec["loop"]
    budget = dict(spec["budget"])
    evaluation = dict(spec["evaluation"])
    benchmark = dict(
        module=BENCHMARK_MODULE,
        name=BENCHMARK_NAME,
        config=dict(
            splits=dict(spec["splits"]),
            workspace=spec["workspace"],
            counts={
                split: _count(spec["splits"][split]) if split in spec["splits"] else 0
                for split in ("train", "val", "test")
            },
        ),
    )
    recipe = dict(
        schema_version=1,
        name="launchpad-" + spec["run_id"],
        target=dict(
            source=str(source_path.resolve()),
            include=["**"],
            exclude=[],
            adapter=dict(TARGET_ADAPTER, config=target_options(spec)),
        ),
        scope=dict(
            editable=list(spec["scope"]["editable"]),
            readonly=list(spec["scope"]["readonly"]),
            no_access=list(spec["scope"]["no_access"]),
        ),
        loop=dict(
            max_attempts=loop["max_attempts"],
            run_seed=0,
            stage_timeout=loop["stage_timeout"],
            max_retries=loop["max_retries"],
            budget=budget,
        ),
        evaluation=dict(
            **{key: value for key, value in evaluation.items()},
            benchmark=benchmark,
            primary_metric="correct",
        ),
    )
    if spec["mode"] == "evaluate":
        # Frozen measurement: CO-RSI evaluates the root snapshot on the Validation port and
        # needs neither a Worker nor any stage operator.
        recipe["orchestrator"] = dict(use="evaluation", config={}, operators={})
        return recipe
    operators = {key: _copy(value) for key, value in RRSI_OPERATORS.items()}
    operator_config = orchestrator_config(spec)
    if spec["orchestrator"].get("objective"):
        operators["optimize"]["config"]["objective"] = spec["orchestrator"]["objective"]
    recipe["worker"] = dict(
        client=worker_client(spec),
        provider="openai-compatible",
        model_name="environment-selected-agent",
    )
    recipe["orchestrator"] = dict(
        use=spec["orchestrator"].get("use", "rrsi"),
        config=operator_config,
        operators=operators,
    )
    return recipe


def write_recipe(spec: dict, destination: str | Path, *, source: str | Path) -> Path:
    """Write ``recipe.yaml`` next to the run directory."""
    recipe = build_recipe(spec, source=source)
    path = Path(destination)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.safe_dump(recipe, sort_keys=False, allow_unicode=True), encoding="utf-8"
    )
    return path


def _count(path: str) -> int:
    import json

    value = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(value, list) or not value:
        raise ValueError(f"recipe: split must be a non-empty JSON array: {path}")
    return len(value)


def _copy(value):
    import copy

    return copy.deepcopy(value)
