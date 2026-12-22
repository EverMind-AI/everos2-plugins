"""Local receipt digests let the client compare proof without saving the original code."""

from __future__ import annotations

import hashlib
import hmac
import json
from pathlib import Path
from typing import Any


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _device_receipt(key: str, code: str) -> str:
    return hmac.digest(key.encode(), code.encode(), "sha256").hex()


def _read_json_dict(path: Path) -> dict[str, Any]:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except (OSError, ValueError):
        return {}
