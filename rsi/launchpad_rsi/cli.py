from __future__ import annotations

import json
import sys
from pathlib import Path


def _value(argv: list[str], flag: str) -> str | None:
    if flag in argv:
        index = argv.index(flag)
        if index + 1 >= len(argv):
            raise SystemExit(f"{flag} requires a value")
        return argv[index + 1]
    return None


def main(argv: list[str] | None = None) -> int:
    """Run the CO-RSI CLI with the LaunchPad extensions registered first."""
    from .registry import register_all

    register_all()
    arguments = list(sys.argv[1:] if argv is None else argv)
    command = arguments[0] if arguments else None
    if command in ("run", "plan", "report", "scope", "gate"):
        return _bridge(command, arguments[1:])
    from corsi.cli import main as corsi_main

    return int(corsi_main(arguments) or 0)


def _bridge(command: str, arguments: list[str]) -> int:
    from .runner import resume_spec, run_spec
    from .scopeguard import check, check_request
    from .spec import load_spec
    from .recipe import write_recipe

    if command == "gate":
        # A promotion gate has no run spec: it compares two finished measurements.
        from .gate import decide

        request = _value(arguments, "--request")
        if request is None:
            raise SystemExit("gate requires --request")
        verdict = decide(json.loads(Path(request).read_text(encoding="utf-8")))
        print(json.dumps(verdict, ensure_ascii=False, indent=2))
        return 0

    if command == "scope":
        # A candidate check needs only a Scope and a diff, never a whole run spec.
        request = _value(arguments, "--request")
        if request is not None:
            verdict = check_request(json.loads(Path(request).read_text(encoding="utf-8")))
            print(json.dumps(verdict, ensure_ascii=False, indent=2))
            return 0
        changed = _value(arguments, "--changed")
        spec_path = _value(arguments, "--spec")
        if changed is None or spec_path is None:
            raise SystemExit("scope requires --request, or --spec with --changed")
        print(json.dumps(check(load_spec(spec_path)["scope"], [p for p in changed.split(",") if p]), indent=2))
        return 0

    spec_path = _value(arguments, "--spec")
    output = _value(arguments, "--output")
    if command == "report":
        if output is None:
            raise SystemExit("report requires --output")
        print(json.dumps(resume_spec(output), ensure_ascii=False, indent=2))
        return 0
    if spec_path is None:
        raise SystemExit(f"{command} requires --spec")
    spec = load_spec(spec_path)
    if output is None:
        raise SystemExit(f"{command} requires --output")
    source = _value(arguments, "--source")
    if command == "plan":
        path = write_recipe(
            spec,
            Path(output),
            source=Path(source) if source else Path(spec["workspace"]),
        )
        print(path)
        return 0
    report = run_spec(spec_path, output, source=source)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report.get("exit_code") == 0 and report.get("status") == "stopped" else 1


if __name__ == "__main__":
    sys.exit(main())
