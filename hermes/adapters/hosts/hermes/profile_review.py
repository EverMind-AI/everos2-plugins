"""One-use local review for selecting a saved connection."""

from __future__ import annotations

import json
import secrets
import threading
import time

from ....assembly import local
from ....ports.profiles import ProfileStore
from .connection_summary import use_chinese
from .profiles import _label, _private_name, manage_profiles
from .workflows import pairing_status


class ProfileReview:
    def __init__(
        self, baseline: str, *, profiles: ProfileStore = local.profiles
    ) -> None:
        self.profiles = profiles
        cfg = profiles.inspect_client_config()
        self.baseline = baseline
        self.path = cfg.global_file or cfg.client_config
        self.pool = profiles.profile_pool(self.path)
        self.until = time.monotonic() + 600
        self._used = False
        self._claim_lock = threading.Lock()
        self.challenge = secrets.token_hex(32)
        self.zh = use_chinese(cfg.lang)
        self.rows: list[tuple[str, str, str]] = []
        for name, entry in self.pool["profiles"].items():
            if _private_name(name, entry) or not name.isprintable():
                continue
            label = _label(name, entry)
            if (
                cfg.client_config == self.path
                and cfg.profile == name
                and not cfg.needs_approval
            ):
                label += "（当前）" if self.zh else " (current)"
            if name == self.pool["default"]:
                label += "（默认）" if self.zh else " (default)"
            for action, text in (
                ("here", "仅当前助手" if self.zh else "Only Hermes"),
                ("default", "设为默认" if self.zh else "Set as default"),
                ("forget", "仅从本机移除" if self.zh else "Remove locally"),
            ):
                self.rows.append((action, name, f"{text} · {label}"))
        if not self.rows or not self.active():
            raise ValueError("No choices")

    def active(self) -> bool:
        cfg = self.profiles.inspect_client_config()
        return (
            self.until > time.monotonic()
            and not cfg.profile_error
            and self.baseline == local.applications.baseline(cfg)
            and (pairing_status(cfg) or {}).get("connection")
            not in ("pending", "unverified")
            and self.profiles.profile_pool(self.path) == self.pool
        )

    def close(self) -> None:
        self.until = 0

    def _claim(self) -> None:
        """Consume exactly one choice before verification, without locking over I/O."""
        with self._claim_lock:
            if self._used or self.until <= time.monotonic():
                raise ValueError("The review changed or expired.")
            self._used = True

    def present(self, origin: str, *, legacy: bool) -> None:
        link = f"{origin}/plugins/connections#pair=hermes.{self.challenge}"
        code = self.challenge[:4].upper() + " " + self.challenge[4:8].upper()
        hint = (
            f"请在本机核对 {code} 后自行选择。此链接仅供本人使用，十分钟内有效。"
            if self.zh
            else f"Check {code} on this computer before choosing. Keep this link private. It expires in 10 minutes."
        )
        print(json.dumps(f"{hint}\n{link}"), flush=True)

    def options(self) -> dict:
        return {
            "assistant": "hermes",
            "zh": self.zh,
            "label": "选择连接" if self.zh else "Choose a connection",
            "question": (
                "仅当前助手只影响 Hermes。全局默认也会改变跟随默认连接的助手。移除仅清除本机配置，不撤销凭据。"
                if self.zh
                else "Switch only Hermes, or change the default for all assistants following it. Local removal does not revoke the key."
            ),
            "choices": [label for _, _, label in self.rows],
            "remove": [action == "forget" for action, _, _ in self.rows],
        }

    def choose(self, body: dict) -> dict:
        challenge = body.get("challenge")
        if (
            not isinstance(challenge, str)
            or not challenge.isascii()
            or not secrets.compare_digest(challenge, self.challenge)
            or not self.active()
        ):
            raise ValueError("The review changed or expired.")
        if body.get("accept") is False and set(body) == {"challenge", "accept"}:
            self._claim()
            self.close()
            return {"status": "cancelled"}
        index = body.get("index")
        if (
            set(body) != {"challenge", "accept", "index", "remove"}
            or body.get("accept") is not True
            or type(index) is not int
            or not 0 <= index < len(self.rows)
        ):
            raise ValueError("Invalid option")
        action, name, _ = self.rows[index]
        if body["remove"] is not (action == "forget"):
            raise ValueError("Removal requires confirmation")
        self._claim()
        command = f"{action} {name}" + (" confirm" if action == "forget" else "")
        try:
            return {
                "message": manage_profiles(
                    command,
                    expected=self.pool,
                    active=self.active,
                    profiles=self.profiles,
                )
            }
        finally:
            self.close()
