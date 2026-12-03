"""Register LaunchPad extensions in CO-RSI's public registries.

CO-RSI resolves both the benchmark and the harness through module-level dicts at
call time, so a LaunchPad-side import is enough to add a new component without
editing the pinned upstream checkout.
"""

from __future__ import annotations

_REGISTERED = False


def register_all() -> None:
    global _REGISTERED
    if _REGISTERED:
        return
    from . import compat
    from .benchmark import register as register_benchmark
    from .harness import MANIFEST

    register_benchmark()
    _register_harness(MANIFEST)
    compat.install()
    _REGISTERED = True


def _register_harness(manifest: str) -> None:
    """Add a Pi-compatible Harness whose resources are LaunchPad role bundles."""
    from corsi.agents.registry import HARNESSES, Harness

    pi = HARNESSES["pi"]
    HARNESSES["launchpad"] = Harness(
        resources="launchpad_rsi.harness:materialize",
        resource_manifest=manifest,
        resource_key="launchpad",
        resource_categories=("prompt", "skills"),
        resource_inventory="launchpad_rsi.harness:inventory",
        task=pi.task,
        worker=pi.worker,
        candidate_check="launchpad_rsi.harness:validate_candidate",
        normalize="launchpad_rsi.harness:normalize_options",
        execution_options="launchpad_rsi.harness:execution_options",
        container_entry=pi.container_entry,
        container_validate="launchpad_rsi.harness:validate_resources",
        instruction_file="AGENTS.md",
        resource_target_options=("workspace",),
        no_access=("components.yaml", ".git/**", "node_modules/**"),
        task_kinds=("text",),
        model_api=True,
        wire_api="chat_completions",
        broker_worker=True,
        uses_max_turns=False,
        chat_sse_capability="pi_chat_sse",
        preserve_instruction=True,
        resource_profiles=("text",),
        evolution_profiles=("text",),
    )
