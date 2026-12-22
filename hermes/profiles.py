"""Compatibility API for local profile choices."""

from __future__ import annotations

from pathlib import Path

# These standalone entry points are also loaded by path. Resolve sibling
# packages relative to this installation without changing the import path.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .adapters.hosts.hermes.connection_summary import use_chinese as use_chinese
from .adapters.hosts.hermes.profiles import USAGE as USAGE
from .adapters.hosts.hermes.profiles import _choices as _choices
from .adapters.hosts.hermes.profiles import _label as _label
from .adapters.hosts.hermes.profiles import _verify_default as _verify_default
from .adapters.hosts.hermes.profiles import manage_profiles as manage_profiles
