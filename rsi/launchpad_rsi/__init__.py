"""LaunchPad-side bridge to the CO-RSI evolution kernel.

Importing this package registers the LaunchPad benchmark and harness in CO-RSI's
public registries. No file inside the pinned CO-RSI checkout is edited.
"""

from .registry import register_all

__all__ = ["register_all"]
