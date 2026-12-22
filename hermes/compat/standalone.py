"""A private package per installation for script, runpy and by-path imports.

A script's __name__ is often "__main__" or "<run_path>" and may not exist
in sys.modules. Reusing it caches the first installation's code for others.
The namespace package resolves sibling imports without executing the provider
or adding an installation directory to the interpreter's search path.
"""

from __future__ import annotations

import os
import sys
from hashlib import sha256
from importlib.machinery import ModuleSpec
from importlib.util import module_from_spec
from pathlib import Path

root = Path(__file__).resolve().parents[1]
PACKAGE = "_everos_hermes_" + sha256(os.fsencode(root)).hexdigest()
if PACKAGE not in sys.modules:
    spec = ModuleSpec(PACKAGE, loader=None, is_package=True)
    spec.submodule_search_locations = [str(root)]
    sys.modules.setdefault(PACKAGE, module_from_spec(spec))
