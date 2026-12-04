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


CHANGE_KINDS = ("added", "modified", "deleted")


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
        dict(
            path=item.path,
            kind=item.kind,
            access=str(item.access),
            # CO-RSI orders matched rules by permission priority, so the first is the deciding one.
            rule=item.matched_rules[0].pattern if item.matched_rules else None,
        )
        for item in view.violations(diff)
    ]
    return dict(ok=not violations, violations=violations)


def check_request(request) -> dict:
    """Validate a bridge request and return the same verdict as ``check``.

    The control plane sends ``{"scope": {...}, "changes": [{"path", "change"}]}``
    so it never has to carry a full run spec just to ask about Scope.
    """
    if not isinstance(request, dict):
        raise ValueError("scope request must be an object")
    scope = request.get("scope")
    changes = request.get("changes")
    if not isinstance(scope, dict):
        raise ValueError("scope request needs a scope object")
    if not isinstance(changes, list) or len(changes) > 5000:
        raise ValueError("scope request needs a bounded changes list")
    mapping = {}
    for row in changes:
        if not isinstance(row, dict):
            raise ValueError("scope change must be an object")
        path, kind = row.get("path"), row.get("change")
        if not isinstance(path, str) or not path:
            raise ValueError("scope change needs a path")
        if kind not in CHANGE_KINDS:
            raise ValueError(f"scope change kind must be one of {list(CHANGE_KINDS)}")
        if path in mapping:
            raise ValueError(f"duplicate scope change path: {path}")
        mapping[path] = kind
    return check(scope, mapping)


def project(scope: dict, files) -> dict:
    """Split a candidate file map into visible and hidden paths."""
    view = guard(scope)
    visible, hidden = {}, {}
    for path in files:
        access = str(view.resolve(path))
        (hidden if access == "hidden" else visible)[path] = access
    return dict(visible=visible, hidden=hidden)
