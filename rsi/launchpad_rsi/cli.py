from __future__ import annotations

import sys


def main() -> int:
    """Run the CO-RSI CLI with the LaunchPad extensions registered first."""
    from .registry import register_all

    register_all()
    from corsi.cli import main as corsi_main

    return int(corsi_main() or 0)


if __name__ == "__main__":
    sys.exit(main())
