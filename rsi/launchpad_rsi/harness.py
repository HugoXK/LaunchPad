"""LaunchPad Harness registered in CO-RSI's public registry.

The agent runtime, sandbox entry and worker are CO-RSI's own Pi implementation;
only the resource layout differs. A LaunchPad workspace is an ``AGENTS.md``
instruction file plus ``skills/**`` bundles, which is what the control plane
materializes from a role definition before the run starts.

Registration happens at import time, so the pinned CO-RSI checkout stays
untouched.
"""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path

SKIP = frozenset((".git", ".venv", "node_modules", "dist", "target", "__pycache__", ".pytest_cache"))
MANIFEST = str(Path(__file__).with_name("resources.yaml"))
INSTRUCTION = "AGENTS.md"
SKILL_ROOT = "skills"


def normalize_options(config, *, base_dir=None):
    from corsi.agents.pi import normalize_options as pi_normalize

    config = dict(config)
    workspace = config.pop("workspace", None)
    if not isinstance(workspace, str) or not workspace:
        raise ValueError("LaunchPad harness requires an absolute workspace")
    path = Path(workspace)
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("LaunchPad harness workspace must be an existing absolute directory")
    try:
        normalized = pi_normalize(config, base_dir=base_dir)
    except ValueError as exc:
        raise ValueError(f"launchpad target options: {exc}") from exc
    return dict(normalized, workspace=str(path.resolve()))


def execution_options(config):
    from corsi.agents.pi import execution_options as pi_execution_options

    return dict(pi_execution_options(config), workspace=config["workspace"])


def materialize(destination, *, workspace):
    """Copy the role workspace into the run's immutable source snapshot."""
    source = Path(workspace)
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    for entry in sorted(source.iterdir()):
        if entry.name in SKIP:
            continue
        target = destination / entry.name
        if entry.is_dir():
            shutil.copytree(
                entry, target, symlinks=False,
                ignore=shutil.ignore_patterns(*SKIP),
            )
        elif entry.is_file() and not entry.is_symlink():
            shutil.copyfile(entry, target)
    if not (destination / INSTRUCTION).is_file():
        raise ValueError(f"LaunchPad workspace is missing {INSTRUCTION}")
    return destination


def inventory(root):
    root = Path(root)
    return tuple(
        path.relative_to(root).as_posix()
        for path in sorted(root.rglob("*"))
        if path.is_file() and not path.is_symlink()
    )


def validate_resources(root):
    files = inventory(root)
    if INSTRUCTION not in files:
        raise ValueError(f"LaunchPad workspace is missing {INSTRUCTION}")
    validate_candidate({name: None for name in files}, {})


def validate_candidate(files, config):
    """Only the instruction file and skill bundles may change or exist."""
    for path in files:
        if path in (INSTRUCTION, "components.yaml"):
            continue
        if path.startswith(SKILL_ROOT + "/") and path.count("/") >= 2:
            continue
        raise ValueError("Unsupported LaunchPad resource: " + path)
    if INSTRUCTION in files and files[INSTRUCTION] is not None:
        content = files[INSTRUCTION]
        if isinstance(content, bytes) and not content.strip():
            raise ValueError(f"{INSTRUCTION} must not be empty")


def content_digest(root) -> str:
    root = Path(root)
    digest = hashlib.sha256()
    for name in inventory(root):
        digest.update(name.encode("utf-8") + b"\0")
        digest.update((root / name).read_bytes() + b"\0")
    return digest.hexdigest()
