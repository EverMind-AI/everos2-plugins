"""Compatibility API for pending receipts and progress summaries."""

from __future__ import annotations

from pathlib import Path

# These standalone entry points are also loaded by path. Resolve sibling
# packages relative to this installation without changing the import path.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .adapters.hosts.hermes.join_prompts import notice as notice
from .adapters.services.privacy import public as public
from .core.onboarding.applications import _TARGET as _TARGET
from .core.onboarding.applications import fields as fields
from .core.onboarding.applications import matches as matches
from .infra.applications import _completion as _completion
from .infra.applications import _records as _records
from .infra.applications import awaiting_introduction as awaiting_introduction
from .infra.applications import baseline as baseline
from .infra.applications import claim_introduction as claim_introduction
from .infra.applications import file_for as file_for
from .infra.applications import find as find
from .infra.applications import introductions as introductions
from .infra.applications import keep as keep
from .infra.applications import read as read
from .infra.applications import save as save
from .ports.service import Record as Record
