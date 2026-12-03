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
    from .benchmark import register as register_benchmark

    register_benchmark()
    _REGISTERED = True
