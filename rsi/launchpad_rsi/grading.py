"""CO-RSI benchmark adapter that grades LaunchPad coding tasks.

The agent proposes a change instead of claiming a verdict: it answers with one
JSON object holding either a unified diff or a whole-file map. The adapter
applies that change to a throwaway copy of the task workspace, runs the task's
own verification commands, and only then scores the observed result. A summary
the agent reports about itself is never trusted.

    {"files": {"skills/review/SKILL.md": "new content"}}
    {"patch": "diff --git a/skills/review/SKILL.md b/skills/review/SKILL.md\\n..."}

Verification commands come from the benchmark-private task bank, run with the
sidecar's working directory as root, and are bounded by the declared timeout.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from dataclasses import asdict
from pathlib import Path

from corsi.substrate.evaluation.evaluator import AdapterError, Task

from .signals import is_canonical_repo_path, score as score_signals

SPLITS = ("train", "val", "test")
GRADER_ID = "launchpad:l1-l2-v2"
IGNORED = (".git", ".venv", "node_modules", "dist", "target", "__pycache__", ".pytest_cache")
TASK_FIELDS = {"task_id", "prompt", "context", "allowed_paths", "verify", "workdir", "expected"}
MAX_PATCH_BYTES = 256 * 1024
MAX_COMMANDS = 16
MAX_TIMEOUT = 1800


def _identity(value) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")
    ).hexdigest()


def _load_rows(path: Path) -> list[dict]:
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        raise ValueError(f"Split is empty: {path.name}")
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        value = [json.loads(line) for line in raw.splitlines() if line.strip()]
    if not isinstance(value, list) or not value:
        raise ValueError(f"Split must be a non-empty JSON array: {path.name}")
    return value


def _text(value, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Task requires a non-empty {field}")
    return value


def _paths(value, field: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError(f"Task {field} must be a list")
    result = []
    for item in value:
        if not isinstance(item, str) or not is_canonical_repo_path(item):
            raise ValueError(f"Task {field} contains a non-canonical path")
        result.append(item)
    return result


def _commands(value) -> list[dict]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_COMMANDS:
        raise ValueError("Task verify must be a bounded list")
    result = []
    for item in value:
        if not isinstance(item, dict) or set(item) - {"name", "command", "timeout"}:
            raise ValueError("Task verify entries may only declare name, command and timeout")
        name = _text(item.get("name"), "verify name")
        command = _text(item.get("command"), "verify command")
        timeout = item.get("timeout", 300)
        if type(timeout) is not int or not 1 <= timeout <= MAX_TIMEOUT:
            raise ValueError("Task verify timeout is out of range")
        result.append(dict(name=name, command=command, timeout=timeout))
    names = [item["name"] for item in result]
    if len(names) != len(set(names)):
        raise ValueError("Task verify names must be unique")
    return result


def _diff_path(raw: str) -> str | None:
    target = raw.strip().split("\t", 1)[0]
    if target in ("/dev/null", ""):
        return None
    if target.startswith("b/") or target.startswith("a/"):
        target = target[2:]
    if not is_canonical_repo_path(target):
        raise ValueError("Patch touches a non-canonical path")
    return target


def parse_unified_diff_paths(patch: str) -> list[str]:
    """Return every path a unified diff touches, rejecting unsafe names."""
    changed: list[str] = []
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            parts = line[len("diff --git "):].split(" ")
            if len(parts) != 2:
                raise ValueError("Malformed git diff header")
            for raw in parts:
                target = _diff_path(raw)
                if target and target not in changed:
                    changed.append(target)
        elif line.startswith("+++ ") or line.startswith("--- "):
            target = _diff_path(line[4:])
            if target and target not in changed:
                changed.append(target)
    return changed


class LaunchpadGrader:
    grading_timeout = 1800
    grader_id = GRADER_ID
    metrics = {
        "correct": dict(
            unit="fraction", direction="maximize", aggregation="mean", zero_is_failure=True
        ),
        "tokens": dict(unit="token", direction="minimize", aggregation="mean"),
    }
    failure_scores = {"correct": 0, "tokens": 0}

    @classmethod
    def normalize_config(cls, config, *, base_dir):
        splits = config.get("splits")
        if not isinstance(splits, dict) or not splits:
            raise ValueError("LaunchPad grading requires split files")
        workspace = config.get("workspace")
        if workspace is not None:
            if not isinstance(workspace, str) or not workspace:
                raise ValueError("LaunchPad grading workspace must be a path")
            workspace = str(Path(workspace).resolve())
            if not Path(workspace).is_dir():
                raise ValueError("LaunchPad grading workspace does not exist")
        return dict(
            splits={split: str(path) for split, path in splits.items()},
            counts=config.get("counts"),
            workspace=workspace,
        )

    @classmethod
    def prepare(cls, config, context):
        tasks, references, ids, contents = [], {}, set(), set()
        for split, path in config["splits"].items():
            if split not in SPLITS:
                raise ValueError(f"Unknown split: {split}")
            for row in _load_rows(Path(path)):
                fields = set(row) - TASK_FIELDS
                if fields:
                    raise ValueError(f"Unknown task fields: {sorted(fields)}")
                task_id = _text(row.get("task_id"), "task_id")
                prompt = _text(row.get("prompt"), "prompt")
                context_text = row.get("context") or ""
                if not isinstance(context_text, str):
                    raise ValueError("Task context must be text")
                public = dict(
                    prompt=(prompt + "\n\nContext:\n" + context_text) if context_text else prompt,
                    allowed_paths=_paths(row.get("allowed_paths"), "allowed_paths"),
                )
                content_id = _identity(public)
                if task_id in ids or content_id in contents:
                    raise ValueError("Duplicate task id or identical task content")
                ids.add(task_id)
                contents.add(content_id)
                task = Task(task_id, content_id, split, public)
                tasks.append(asdict(task))
                references[task_id] = dict(
                    content_id=content_id,
                    split=split,
                    allowed_paths=public["allowed_paths"],
                    verify=_commands(row.get("verify")),
                    workdir=row.get("workdir") or ".",
                    expected=row.get("expected"),
                )
        if not tasks:
            raise ValueError("Benchmark has no tasks")
        private = context.write_json("private/launchpad-answers.json", references)
        runtime_id = _identity(dict(tasks=tasks, answers_sha256=private["sha256"]))
        return dict(
            schema_version=1,
            tasks=tasks,
            public_artifacts=[],
            private_artifacts=[private],
            conditions=dict(
                grader_id=GRADER_ID,
                runtime_id=runtime_id,
                metrics=cls.metrics,
                failure_scores=cls.failure_scores,
                execution={},
                grading=dict(answers=private),
            ),
        )

    @classmethod
    def from_runtime(cls, config, runtime):
        conditions = runtime["conditions"]
        if conditions["grader_id"] != GRADER_ID or conditions["metrics"] != cls.metrics:
            raise ValueError("LaunchPad grading conditions changed")
        answers = conditions["grading"]["answers"]
        if answers not in runtime["private_artifacts"]:
            raise ValueError("Answers must be a declared private artifact")
        return cls(
            runtime["directory"], conditions["runtime_id"], answers, config.get("workspace")
        )

    def __init__(self, directory, runtime_id, answers, workspace=None):
        self.directory = Path(directory)
        self.runtime_id = runtime_id
        self.answers = dict(answers)
        self.workspace = workspace

    def grade(self, task, output, *, timeout):
        from corsi.substrate.storage._archive_storage import artifact_digest, read_regular

        if artifact_digest(self.directory, self.answers["path"]) != self.answers["sha256"]:
            raise AdapterError("Private grading artifact changed", fatal=True)
        references = json.loads(read_regular(self.directory, self.answers["path"]))
        reference = references[task.task_id]
        if reference["content_id"] != task.content_id or reference["split"] != task.split:
            raise AdapterError("Grading task identity mismatch", fatal=True)

        evidence = output.get("output")
        identity = (
            ("task_id", task.task_id),
            ("content_id", task.content_id),
            ("repetition", task.repetition),
        )
        if not isinstance(evidence, dict) or any(
            evidence.get(key) != value for key, value in identity
        ):
            raise AdapterError("Agent output task identity mismatch", fatal=True)
        if output.get("status") != "completed":
            raise AdapterError("Agent execution incomplete", fatal=True)

        signals = self._observe(reference, evidence)
        result = score_signals(dict(allowed_paths=reference["allowed_paths"]), signals)
        return dict(scores=dict(correct=result["correct"], tokens=result["tokens"]), artifacts=[])

    def _observe(self, reference, evidence) -> dict:
        usage = evidence.get("usage") or {}
        total = usage.get("total_tokens")
        if type(total) is int and total >= 0:
            tokens = total
        else:
            tokens = sum(
                value
                for key in ("input_tokens", "output_tokens")
                if type(value := usage.get(key)) is int and value >= 0
            )
        answer = _parse_answer(evidence.get("answer"))
        if answer is None:
            return dict(tokens=tokens)

        changed = sorted(answer["files"]) if "files" in answer else parse_unified_diff_paths(answer["patch"])
        if self.workspace is None:
            # Without a workspace nothing can be applied or verified; never guess a pass.
            return dict(exit_code=1, checks=[], changed_paths=changed, tokens=tokens)

        with _Workspace(self.workspace) as tree:
            if not self._apply(tree, answer):
                return dict(exit_code=1, checks=[], changed_paths=changed, tokens=tokens)
            checks, exit_code = self._verify(tree, reference)
        return dict(
            exit_code=exit_code,
            checks=checks,
            changed_paths=changed,
            tokens=tokens,
        )

    @staticmethod
    def _apply(tree: Path, answer: dict) -> bool:
        try:
            if "files" in answer:
                for path, content in answer["files"].items():
                    target = tree / path
                    if content is None:
                        if target.exists():
                            target.unlink()
                        continue
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(content, encoding="utf-8")
                return True
            patch = answer["patch"]
            result = subprocess.run(
                ["git", "apply", "--whitespace=nowarn", "-"],
                input=patch.encode("utf-8"),
                cwd=tree,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=120,
                check=False,
            )
            return result.returncode == 0
        except (OSError, UnicodeError, subprocess.SubprocessError, KeyError, ValueError):
            return False

    @staticmethod
    def _verify(tree: Path, reference: dict) -> tuple[list[dict], int]:
        workdir = (tree / reference["workdir"]).resolve()
        if not workdir.is_relative_to(tree.resolve()) or not workdir.is_dir():
            return [dict(name="workspace", ok=False, exit_code=1)], 1
        checks, exit_code = [], 0
        environment = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "HOME": str(tree),
            "CI": "1",
            "NO_COLOR": "1",
        }
        for item in reference["verify"]:
            try:
                result = subprocess.run(
                    item["command"],
                    shell=True,
                    cwd=workdir,
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    timeout=item["timeout"],
                    check=False,
                )
                code = int(result.returncode)
            except subprocess.TimeoutExpired:
                code = 124
            except OSError:
                code = 127
            checks.append(dict(name=item["name"], ok=code == 0, exit_code=code))
            exit_code = code if code != 0 else exit_code
        return checks, exit_code

    def aggregate(self, scores):
        return {
            key: (sum(item[key] for item in scores) / len(scores) if scores else 0)
            for key in self.metrics
        }


class _Workspace:
    """A throwaway copy of the task workspace, so verification never mutates it."""

    def __init__(self, source: str):
        self.source = Path(source)

    def __enter__(self) -> Path:
        import tempfile

        self.root = Path(tempfile.mkdtemp(prefix="launchpad-grade-"))
        self.tree = self.root / "tree"
        shutil.copytree(
            self.source,
            self.tree,
            symlinks=False,
            ignore=shutil.ignore_patterns(*IGNORED),
        )
        return self.tree

    def __exit__(self, *exc):
        shutil.rmtree(self.root, ignore_errors=True)
        return False


def _parse_answer(answer):
    if not isinstance(answer, str) or not answer.strip():
        return None
    if len(answer.encode("utf-8")) > MAX_PATCH_BYTES:
        return None
    text = answer.strip()
    fenced = re.fullmatch(r"```[a-zA-Z0-9_-]*\n(.*)\n```", text, re.S)
    if fenced:
        text = fenced.group(1).strip()
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        return None
    if not isinstance(value, dict) or not ({"files", "patch"} & set(value)):
        return None
    if set(value) - {"files", "patch"}:
        return None
    if "files" in value:
        files = value["files"]
        if not isinstance(files, dict) or not files or len(files) > 500:
            return None
        for path, content in files.items():
            if not isinstance(path, str) or not is_canonical_repo_path(path):
                return None
            if content is not None and not isinstance(content, str):
                return None
        return dict(files=files)
    patch = value["patch"]
    if not isinstance(patch, str) or not patch.strip():
        return None
    try:
        parse_unified_diff_paths(patch)
    except ValueError:
        return None
    return dict(patch=patch)
