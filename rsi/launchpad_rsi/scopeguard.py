"""LaunchPad's view of CO-RSI's Scope rules.

The candidate store needs to answer one question before it writes anything:
"would CO-RSI let this change through?" Instead of re-deriving glob semantics,
the bridge asks CO-RSI's own ``ScopeGuard``.
"""

from __future__ import annotations

from corsi.contracts.models import FileChange, ScopeSpec
from corsi.substrate.storage.scope_guard import ScopeGuard


def guard(scope: dict) -> ScopeGuard:
    return ScopeGuard(
        ScopeSpec(
            tuple(scope.get("editable") or ()),
            tuple(scope.get("readonly") or ()),
            tuple(scope.get("no_access") or ()),
        )
    )


def classify(scope: dict, paths) -> dict[str, str]:
    view = guard(scope)
    return {path: str(view.resolve(path)) for path in paths}


def check(scope: dict, changed_paths, *, kind: str = "modified") -> dict:
    """Return a fail-closed verdict for a candidate's changed paths.

    ``changed_paths`` may be a mapping of path to change kind, or a plain
    iterable (treated as ``modified``).
    """
    if isinstance(changed_paths, dict):
        diff = [FileChange(path, changed_paths[path]) for path in sorted(changed_paths)]
    else:
        diff = [FileChange(path, kind) for path in changed_paths]
    view = guard(scope)
    violations = [
        dict(path=item.path, kind=item.kind, access=str(item.access))
        for item in view.violations(diff)
    ]
    return dict(ok=not violations, violations=violations)


def project(scope: dict, files) -> dict:
    """Split a candidate file map into visible and hidden paths."""
    view = guard(scope)
    visible, hidden = {}, {}
    for path in files:
        access = str(view.resolve(path))
        (hidden if access == "hidden" else visible)[path] = access
    return dict(visible=visible, hidden=hidden)
