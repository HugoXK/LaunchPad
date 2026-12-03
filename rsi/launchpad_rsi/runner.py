"""Run one spec through the pinned CO-RSI kernel and return its report.

The bridge never imports the kernel into the control plane process and never
executes a candidate itself: it writes the Recipe, starts ``corsi run`` as a
subprocess, and projects the committed facts.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from .recipe import write_recipe
from .report import collect_report
from .spec import load_spec


class RunResult(dict):
    """A dict report that also exposes the run directory for the caller."""

    @property
    def run_dir(self) -> str:
        return self["run_dir"]


BOOTSTRAP = (
    "import sys\n"
    "from launchpad_rsi import register_all\n"
    "register_all()\n"
    "from corsi.cli import main\n"
    "sys.exit(main(sys.argv[1:]))\n"
)


def _environment() -> dict:
    import os

    package_root = str(Path(__file__).resolve().parent.parent)
    current = os.environ.get("PYTHONPATH", "")
    entries = [package_root, *[item for item in current.split(os.pathsep) if item]]
    return dict(os.environ, PYTHONPATH=os.pathsep.join(dict.fromkeys(entries)))


def run_spec(
    spec_path: str | Path,
    output: str | Path,
    *,
    source: str | Path | None = None,
    timeout: float | None = None,
) -> dict:
    spec = load_spec(spec_path)
    directory = Path(output)
    if directory.exists() and any(directory.iterdir()):
        raise ValueError(f"run: output directory must be empty: {directory}")
    directory.mkdir(parents=True, exist_ok=True)
    source_dir = Path(source) if source is not None else Path(spec["workspace"])
    with tempfile.TemporaryDirectory(prefix="launchpad-recipe-") as scratch:
        recipe = write_recipe(spec, Path(scratch) / "recipe.yaml", source=source_dir)
        completed = subprocess.run(
            [
                sys.executable,
                "-c",
                BOOTSTRAP,
                "run",
                "--recipe",
                str(recipe),
                "--output",
                str(directory),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
            env=_environment(),
        )
    report = collect_report(directory, exit_code=completed.returncode, stderr=completed.stderr)
    report["run_dir"] = str(directory)
    report["stdout"] = completed.stdout
    return RunResult(report)


def resume_spec(output: str | Path) -> dict:
    """Read an existing run without executing anything."""
    return collect_report(Path(output))


def clean(output: str | Path) -> None:
    shutil.rmtree(Path(output), ignore_errors=True)
