"""Keep private receipt tags inside the protocol and persistence adapters."""

from __future__ import annotations

from dataclasses import dataclass

from ..ports.client import ClientConfig
from ..ports.service import Record
from . import applications

_MARKERS = ("paired", "deployment", "provider")


@dataclass(frozen=True, slots=True, repr=False)
class _Binding:
    _fields: tuple[tuple[str, object], ...]


def approval_receipt(record: Record) -> Record:
    if "approval_binding" in record:
        raise ValueError("Invalid saved approval binding.")
    tags = tuple((key, record[key]) for key in _MARKERS if key in record)
    if not tags:
        return record
    return {
        **{k: v for k, v in record.items() if k not in _MARKERS},
        "approval_binding": _Binding(tags),
    }


def stored_receipt(record: Record) -> Record:
    if "approval_binding" not in record:
        return record
    fields = dict(record)
    binding = fields.pop("approval_binding")
    if not isinstance(binding, _Binding) or any(key in fields for key in _MARKERS):
        raise ValueError("Conflicting approval binding.")
    fields.update(binding._fields)
    return fields


class ApprovalStore:
    """The original receipt is reconstituted before the existing locked write."""

    baseline = staticmethod(applications.baseline)
    matches_baseline = staticmethod(applications.matches_baseline)
    introductions = staticmethod(applications.introductions)
    awaiting_introduction = staticmethod(applications.awaiting_introduction)
    claim_introduction = staticmethod(applications.claim_introduction)
    claim_welcome = staticmethod(applications.claim_welcome)

    @staticmethod
    def read(cfg: ClientConfig) -> list[Record]:
        return [approval_receipt(row) for row in applications.read(cfg)]

    @staticmethod
    def find(cfg: ClientConfig, target: str, context: str) -> Record | None:
        row = applications.find(cfg, target, context)
        return approval_receipt(row) if row is not None else None

    @staticmethod
    def reserve_check(cfg: ClientConfig, entry: Record) -> Record | None:
        row = applications.reserve_check(cfg, stored_receipt(entry))
        return approval_receipt(row) if row is not None else None

    @staticmethod
    def save_check(cfg: ClientConfig, entry: Record, *, release: bool = False) -> bool:
        return applications.save_check(cfg, stored_receipt(entry), release=release)

    @staticmethod
    def keep(
        cfg: ClientConfig,
        entry: Record,
        *,
        remove: bool = False,
        completed: Record | None = None,
        checking: bool = False,
    ) -> None:
        applications.keep(
            cfg,
            stored_receipt(entry),
            remove=remove,
            completed=completed,
            checking=checking,
        )
