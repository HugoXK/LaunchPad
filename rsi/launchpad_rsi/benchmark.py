"""Register the LaunchPad coding benchmark in CO-RSI's public registry."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from corsi.adapters.benchmarks.registry import BENCHMARKS, Benchmark

SPLITS = ("train", "val", "test")


@dataclass(frozen=True)
class LaunchpadBenchmark(Benchmark):
    """Local coding benchmark whose split files are produced by LaunchPad.

    The task bank stays in LaunchPad; the files are plain JSON arrays with
    ``task_id``, ``prompt``, ``context``, ``allowed_paths``, ``verify``,
    ``workdir`` and ``expected``.
    """

    def validate(self, config):
        if config.get("source") != "local":
            raise ValueError("launchpad benchmark requires source: local")
        if config.get("scoring") != "launchpad_l1_l2":
            raise ValueError("launchpad benchmark requires scoring: launchpad_l1_l2")
        options = config.get("options")
        if not isinstance(options, dict) or not isinstance(options.get("splits"), dict):
            raise ValueError("launchpad benchmark requires options.splits")
        if not options["splits"]:
            raise ValueError("launchpad benchmark requires at least one split file")
        for split in options["splits"]:
            if split not in SPLITS:
                raise ValueError(f"Unknown split: {split}")
        workspace = options.get("workspace")
        if workspace is not None and (not isinstance(workspace, str) or not workspace):
            raise ValueError("launchpad benchmark workspace must be a path")
        counts = config.get("counts")
        if not isinstance(counts, dict) or set(counts) != set(SPLITS):
            raise ValueError("launchpad benchmark needs train/val/test counts")
        if any(type(value) is not int or value < 0 for value in counts.values()):
            raise ValueError("launchpad benchmark counts must be non-negative integers")

    def resolve_input_paths(self, config, base_dir):
        options = config["options"]
        options["splits"] = {
            split: str((Path(base_dir) / path).resolve()) if not Path(path).is_absolute() else path
            for split, path in options["splits"].items()
        }
        if options.get("workspace") and not Path(options["workspace"]).is_absolute():
            options["workspace"] = str((Path(base_dir) / options["workspace"]).resolve())

    def definition(self):
        return dict(benchmark="launchpad", kind="local_coding", files={})

    def data_plan(self, config, *, cancelled=lambda: False):
        return dict(
            kind="embedded",
            benchmark="launchpad",
            counts=dict(config["counts"]),
            files={},
        )

    def prepare(self, destination, cache, options, *, offline=False, cancelled=lambda: False):
        # Tasks are read from the resolved split paths; nothing is downloaded.
        Path(destination).mkdir(parents=True, exist_ok=True)
        return None

    def adapter(self, options):
        return dict(
            module="launchpad_rsi.grading",
            name="LaunchpadGrader",
            config=dict(
                splits=options["splits"],
                counts=options["counts"],
                workspace=options.get("workspace"),
            ),
        )


def register() -> None:
    BENCHMARKS["launchpad"] = LaunchpadBenchmark(
        data=None,
        module="launchpad_rsi.grading",
        graders={"launchpad_l1_l2": "LaunchpadGrader"},
        source="local",
        local_module=None,
        supports_full_pool=False,
        task_kind="text",
        primary_metric="correct",
        option_keys=("splits", "workspace"),
    )
