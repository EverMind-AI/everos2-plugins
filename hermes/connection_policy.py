"""Compatibility imports for the original connection_policy.py entry point."""

from pathlib import Path

# Also support the legacy runpy / script entry point outside a plugin package.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .core.memory.scope import recording_block as recording_block
from .core.memory.scope import writable as writable

__all__ = ["writable", "recording_block"]
