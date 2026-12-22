"""Wire native events and the legacy standalone entry point to file-backed scheduling."""

from __future__ import annotations

from typing import Any

from ....application.consolidation import maybe_consolidate as schedule
from ....assembly import local
from ....core.memory.consolidation import CONSOLIDATE_TIMEOUT_S
from ....ports.client import ClientConfig
from ....ports.memory import ConsolidationClient


def maybe_consolidate(
    client: ConsolidationClient,
    cfg: ClientConfig,
    *,
    mode: str = "capture",
    subject_id: str | None = None,
    engine_status: dict[str, Any] | None = None,
    now_ms: int | None = None,
    timeout: float = CONSOLIDATE_TIMEOUT_S,
) -> dict[str, Any]:
    return schedule(
        client,
        cfg,
        store=local.consolidation(cfg),
        mode=mode,
        subject_id=subject_id,
        engine_status=engine_status,
        now_ms=now_ms,
        timeout=timeout,
    )
