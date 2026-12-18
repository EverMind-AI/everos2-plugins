"""One-time selection of a saved Hermes connection in the user's own browser."""

from __future__ import annotations

import json
import secrets
import time

import client
import profile_store as store
import profiles
from connection_summary import use_chinese


class ProfileReview:
    def __init__(self, baseline: str) -> None:
        cfg = client.load_client_config()
        self.baseline = baseline
        self.path = cfg.global_file or cfg.client_config
        self.pool = store.load(self.path)
        self.until = time.monotonic() + 600
        self.challenge = secrets.token_hex(32)
        self.zh = use_chinese(cfg.lang)
        self.rows: list[tuple[str, str, str]] = []
        for name, entry in self.pool["profiles"].items():
            if client.includes_credential(name) or not name.isprintable():
                continue
            label = profiles._label(name, entry)
            if cfg.profile == name and not cfg.needs_approval:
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
        cfg = client.load_client_config()
        return (
            self.until > time.monotonic()
            and self.baseline == client._baseline(cfg)
            and not client.pairing_status(cfg)
            and store.load(self.path) == self.pool
        )

    def close(self) -> None:
        self.until = 0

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
        if body.get("accept") is False and set(body) == {"challenge", "accept"}:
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
        command = f"{action} {name}" + (" confirm" if action == "forget" else "")
        return {"message": profiles.manage_profiles(command, expected=self.pool)}
