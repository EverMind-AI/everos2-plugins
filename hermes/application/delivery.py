"""Deliver an approved credential or keep the original application available for recovery."""

from __future__ import annotations

from ..core.connection.bindings import can_refresh_receipt
from ..core.connection.identity import valid_subject_id
from ..core.onboarding.applications import approved_target, fields
from ..core.project.access import project_access
from ..ports.client import ClientConfig
from ..ports.onboarding import (
    Access,
    Onboarding,
)
from ..ports.service import Record
from .join_transaction import JoinTransaction
from .verification import run_after_join


def run_deliver_credential(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    *,
    transaction: JoinTransaction,
    data: Record,
    entry: Record,
    target_url: str,
    code: str,
    proof: str | None,
    access: Access,
    preview: Record,
    sent_auth: bool,
    saved_device: bool,
    saved_profile: Record,
    recover: bool,
    timeout: float,
    e: dict[str, str],
    zh: bool,
) -> Record:
    device = access.device
    verified: Record = {}
    state = data.get("status")
    if state in ("denied", "rejected", "revoked", "expired"):
        if proof:
            with transaction.commit(reviewed=bool(preview), submitted=True):
                ports.local.applications.keep(cfg, entry, remove=True)
        terminal = "rejected" if state in ("denied", "rejected") else "revoked"
        return {
            "ok": False,
            "data": ports.service.public(entry, terminal),
            "message": ports.host.notice([{"status": terminal}], zh=zh),
        }

    # Older protocols can omit subject_id. A malformed assertion is never proof.
    if data.get("subject_id") is not None and not valid_subject_id(data["subject_id"]):
        return {
            "ok": False,
            "message": "Could not verify the returned identity. Check progress without resubmitting.",
        }
    key_reused = data.get("key_reused", False)
    secret_key = data.get("key")
    if (
        type(key_reused) is not bool
        or (key_reused and secret_key)
        or (not key_reused and not (isinstance(secret_key, str) and secret_key.strip()))
    ):
        return {
            "ok": False,
            "message": "Could not verify the returned credentials. Check progress without resubmitting.",
        }
    # Pending invitations using a provisional credential have a disabled key until administrator approval.
    if not access.valid_reply(sent_auth, key_reused):
        return {
            "ok": False,
            "message": "EverOS: unexpected credential change. Existing credentials were kept.",
        }

    if preview and not approved_target(entry, data, sent_auth=sent_auth):
        return {
            "ok": False,
            "message": "Invitation target or identity changed. Your existing access is unchanged.",
        }
    row = {**entry, **fields(data), "proof": proof}
    grant = access.grant_state(state)
    pending = grant == "pending_approval"
    if grant not in ("pending_approval", "joined"):
        return {
            "ok": False,
            "message": "Unknown invitation status. Check access before retrying.",
        }
    if not pending and (preview or access.requires_proof(data)):
        valid = ports.service.verify_exchange(
            access,
            target_url,
            data,
            cfg.key if key_reused else secret_key,
            timeout=timeout,
            verified=verified,
        )
        role = project_access(verified, data.get("project_id"))
        if not valid or (preview and data.get("project_id") and not role):
            if preview:
                with transaction.commit(reviewed=True, submitted=True):
                    ports.local.applications.keep(
                        cfg,
                        {
                            **row,
                            "candidate": None if key_reused else secret_key,
                            "last_status": "unverified",
                        },
                    )
            return {
                "ok": False,
                "message": "Could not verify identity or project access. Check status without resubmitting.",
            }
        if role:
            data["access"] = role
    with transaction.commit(reviewed=bool(preview), submitted=True):
        if proof:
            receipt = ports.local.applications.find(cfg, target_url, entry["context"])
            if not receipt or receipt.get("proof") != proof:
                return {
                    "ok": False,
                    "message": "The application changed. Check the original request.",
                }
        defer_write = pending and cfg.independent and not key_reused

        refresh = can_refresh_receipt(
            cfg,
            reused=key_reused,
            saved_device=saved_device,
            overridden=bool((e.get("EVEROS_KEY") or "").strip()),
            saved_profile=saved_profile,
            target=target_url,
            grant=data,
        )
        saved_name = None
        if refresh:
            secret_key = cfg.key
        if (
            not defer_write
            and (not key_reused or refresh)
            and isinstance(secret_key, str)
            and secret_key
        ):
            try:
                saved_name = ports.local.profiles.write_client_config(
                    cfg.client_config,
                    url=target_url,
                    key=secret_key,
                    subject=data.get("subject_id"),
                    profile=cfg.profile,
                    independent=cfg.independent,
                    expected=cfg.profile_snapshot,
                    global_file=cfg.global_file,
                    authorized=True,
                    space_id=data.get("space_id"),
                    device_receipt=ports.local.device_receipt(secret_key, code)
                    if device
                    else None,
                    recover=recover,
                    env=e,
                )
            except Exception:
                if preview:
                    ports.local.applications.keep(
                        cfg,
                        {
                            **row,
                            "candidate": None if key_reused else secret_key,
                            "last_status": "unverified",
                        },
                    )
                return {
                    "ok": False,
                    "message": "Could not save credentials. Check permissions and status without resubmitting.",
                }
        if recover and saved_name and saved_name != cfg.profile:
            return {"ok": False, "message": ports.host.hints["selection"]}
        is_device = data.get("kind") == "device"
        has_project = bool(data.get("project_id"))
        env_note = (
            " Note: EVEROS_URL/EVEROS_KEY in your environment overrides client.json until unset."
            if (e.get("EVEROS_URL") or e.get("EVEROS_KEY"))
            else ""
        )
        if pending:
            current = ports.local.profiles.inspect_client_config(
                e, independent=cfg.independent
            )
            if saved_name:
                if current.url != target_url or current.key != secret_key:
                    return {
                        "ok": False,
                        "message": "Your connection changed. Check access before continuing.",
                    }
            elif ports.local.applications.baseline(
                current
            ) != ports.local.applications.baseline(cfg):
                return {
                    "ok": False,
                    "message": "Your connection changed. Nothing was switched.",
                }
            ports.local.applications.keep(
                current,
                {
                    **row,
                    "candidate": secret_key if defer_write else None,
                    "last_status": "pending_approval",
                },
            )
            pending_detail = (
                (
                    "原有连接和记忆范围保持不变。"
                    if zh
                    else "Your existing access is unchanged."
                )
                if key_reused
                else (
                    "批准前不会自动记录。"
                    if zh
                    else "Automatic memory stays off until approval."
                )
            )
            target = " for the project" if has_project else ""
            return {
                "ok": True,
                "pending": True,
                "data": {
                    **ports.service.public(row, "pending_approval"),
                    "key_reused": key_reused,
                    "kind": data.get("kind") or "team_link",
                },
                "message": (
                    f"已提交{'项目' if has_project else ''}申请，正在等待管理员审批，无需重复提交。"
                    if zh
                    else f"EverOS: request sent{target}. Waiting for admin approval. No need to resubmit. "
                )
                + pending_detail
                + env_note,
            }
        if proof or (preview.get("introduce") and has_project):
            ports.local.applications.keep(
                cfg,
                row,
                remove=True,
                completed=row if preview.get("introduce") else None,
            )
    saved_note = ""
    if saved_name and (
        cfg.independent or (saved_name != cfg.profile and saved_profile)
    ):
        saved_note = " 仅此助手使用。" if zh else " Only this assistant changed."
    headline = run_after_join(
        ports, target_url, cfg.key if key_reused else secret_key, verified, zh, data
    )
    return {
        "ok": True,
        "data": {
            **ports.service.public(row, "joined", data.get("access")),
            "key_reused": key_reused,
            "kind": data.get("kind") or ("device" if is_device else "named"),
        },
        "message": headline + saved_note + env_note,
    }
