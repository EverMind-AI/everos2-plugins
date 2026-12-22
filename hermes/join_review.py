"""Run the private invitation review page in a separate process."""

from __future__ import annotations

from pathlib import Path

# These standalone entry points are also loaded by path. Resolve sibling
# packages relative to this installation without changing the import path.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .adapters.hosts.hermes.join_review import Review as Review
from .adapters.hosts.hermes.join_review import local_page as local_page
from .adapters.hosts.hermes.join_review import main as main
from .adapters.hosts.hermes.profile_review import ProfileReview as ProfileReview

if __name__ == "__main__":
    main()
