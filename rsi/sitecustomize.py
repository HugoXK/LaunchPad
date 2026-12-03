"""Auto-register LaunchPad extensions for direct ``corsi`` invocations.

Put the ``rsi/`` directory on ``PYTHONPATH`` and the stock ``corsi`` CLI resolves
the ``launchpad`` benchmark and harness exactly like the built-in ones.
"""

import launchpad_rsi

launchpad_rsi.register_all()
