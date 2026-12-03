"""Auto-register LaunchPad extensions for direct ``corsi`` invocations.

Put the ``rsi/`` directory on ``PYTHONPATH`` and the stock ``corsi`` CLI resolves
the ``launchpad`` benchmark exactly like the built-in ones.
"""

import launchpad_rsi  # noqa: F401
