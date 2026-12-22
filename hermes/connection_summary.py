"""Compatibility imports for the original connection_summary.py entry point."""

from pathlib import Path

# Also support the legacy runpy / script entry point outside a plugin package.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .adapters.hosts.hermes.connection_summary import (
    connection_summary as connection_summary,
)
from .adapters.hosts.hermes.connection_summary import display_name as display_name
from .adapters.hosts.hermes.connection_summary import (
    recording_notice as recording_notice,
)
from .adapters.hosts.hermes.connection_summary import use_chinese as use_chinese

__all__ = ["use_chinese", "display_name", "recording_notice", "connection_summary"]
