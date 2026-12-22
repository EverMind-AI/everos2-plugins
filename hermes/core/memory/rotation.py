"""Derive the next engine retry only from a replacement of this exact session."""

from __future__ import annotations

import re

from ..connection.sessions import next_engine_session_id


def next_attempt(base: str, esid: str) -> int:
    m = re.search(r"-r(\d+)$", esid)
    if (
        m
        and int(m.group(1)) >= 2
        and next_engine_session_id(base, int(m.group(1))) == esid
    ):
        return int(m.group(1)) + 1
    return 2
