"""Teach CO-RSI's human-facing views LaunchPad's scoring protocol.

``corsi.views.reading.score_protocol`` is a hard-coded allowlist of built-in
benchmarks. A locally registered benchmark therefore fails the *presentation*
step even though the run itself completed. The allowlist lives in a view
module, not in the evaluation kernel, so extending it from the LaunchPad side
keeps the pinned checkout untouched.

Only the label and the one-line description are supplied; the metric key stays
``registered.primary_metric`` and every number still comes from the report.
"""

from __future__ import annotations

DESCRIPTION = "LaunchPad L1/L2 评分：改动在允许范围内且通过任务自带校验才记为正确"

_REGISTERED = False


def install() -> None:
    global _REGISTERED
    if _REGISTERED:
        return
    from corsi.views import reading

    original = reading.score_protocol

    def score_protocol(config):
        from corsi.adapters.benchmarks.registry import benchmark as registered

        try:
            name = config["benchmark"]["name"]
        except (KeyError, TypeError):
            return original(config)
        if name != "launchpad":
            return original(config)
        return registered(name).primary_metric, "Correct", DESCRIPTION

    score_protocol.__launchpad__ = True
    reading.score_protocol = score_protocol
    # ``corsi.views.catalog`` binds the function at import time; update it too
    # when it is already loaded.
    from sys import modules

    catalog = modules.get("corsi.views.catalog")
    if catalog is not None and getattr(catalog, "score_protocol", None) is original:
        catalog.score_protocol = score_protocol
    _REGISTERED = True
