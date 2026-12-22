"""Handle the invitation review worker using an isolated page or a verified service form."""

from __future__ import annotations

import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ....application.invitation_review import InvitationReview
from ....assembly import local
from .assembly import native
from .connection_summary import use_chinese
from .profile_review import ProfileReview


def _failure(reason: str) -> None:
    messages = {
        "unavailable": "Review is unavailable at this service. Ask the administrator to check sign-in.",
        "expired": "This invitation is no longer available. Request a new invitation.",
        "busy": "Too many requests. Please try again later.",
    }
    print(
        json.dumps(
            {
                "ok": False,
                "message": messages.get(
                    reason,
                    "Could not open the invitation. Check the service address and network.",
                ),
            }
        ),
        flush=True,
    )


class Review(InvitationReview):
    def __init__(self, request: dict[str, Any]) -> None:
        super().__init__(native, request)

    def run(self) -> None:
        self.start(
            present=self.present, show_local=lambda: local_page(self), failed=_failure
        )

    def present(self, origin: str, *, legacy: bool) -> None:
        match = self.challenge[:8].upper()
        if self.current:
            link = f"{origin}/plugins/switch#pair=hermes.{self.challenge}"
            if use_chinese(self.cfg.lang):
                target = (
                    "此次邀请可能使用不同身份。"
                    if self.current == self.target
                    else f"邀请来自 {self.target}。"
                )
                message = (
                    f"当前服务为 {self.current}。\n{target}\n"
                    "仅切换 Hermes，其他助手保持不变。\n"
                    f"{link}\n请在本机核对 {match[:4]} {match[4:]} 后自行选择，链接十分钟内有效。"
                    "请勿转发。远程机器打不开此页时，请在目标服务的网页加入，获准后用本人的一次性个人连接码单独连接。"
                )
            else:
                target = (
                    "This invitation may use another identity on the same service."
                    if self.current == self.target
                    else f"Invitation for: {self.target}"
                )
                message = (
                    f"Current service: {self.current}\n{target}\n"
                    "Switch Hermes only? Other assistants keep their connections.\n"
                    f"{link}\nOn this computer, check {match[:4]} {match[4:]} and decide within 10 minutes. "
                    "Never forward this link. If the remote page is unreachable, join on the intended service in your browser. "
                    "After approval, connect Hermes separately with your personal connection code."
                )
            print(json.dumps(message), flush=True)
            return
        if self.member:
            note = (
                "请核对工作区、项目和身份，由你本人决定是否加入。页面未打开时，请点下方私密链接。"
                if use_chinese(self.cfg.lang)
                else "Review the workspace, project and account. Only you can confirm. "
                "If the page did not open, use this private link."
            )
            message = f"{note}\n{origin}/plugins/accept#pair=hermes.{self.challenge}"
            print(json.dumps(message), flush=True)
            return
        note = (
            "This address uses a temporary port on this computer for confirmation. "
            "It does not change the service. If remote, join manually in EverOS "
            "with the original invitation and use a personal connection code for Hermes."
            if legacy
            else "Personal memory outside projects is optional and off by default."
        )
        message = (
            "No application submitted. Do not promise this conversation will sync. "
            "Open the private page if possible. Otherwise direct the user to the everos_join result. "
            "Do not repeat the link.\n本人核验 / Verify\n"
            f"{origin}/plugins/join#pair=hermes.{self.challenge}\n"
            f"Check that your browser shows {match[:4]} {match[4:]}. "
            f"Only you can confirm. Do not forward this link. It expires in 10 minutes. {note}"
        )
        print(json.dumps(message), flush=True)


def local_page(review: Review | ProfileReview) -> None:
    """Restrict a local switch or legacy invitation to one submission."""
    html = (Path(__file__).resolve().parents[3] / "join.html").read_bytes()
    page = (
        "/plugins/connections"
        if isinstance(review, ProfileReview)
        else (
            "/plugins/switch"
            if review.current
            else "/plugins/accept"
            if review.member
            else "/plugins/join"
        )
    )

    def respond(
        confirm: bool, body: dict[str, Any], consume: Callable[[], None]
    ) -> dict[str, Any]:
        if isinstance(review, ProfileReview):
            if confirm:
                selection = review.choose(body)
                consume()
                return selection
            if set(body) != {"challenge"}:
                raise ValueError("Unexpected profile fields")
            return review.options()

        if not confirm:
            if review.member or review.current:
                if set(body) != {"challenge"}:
                    raise ValueError("Unexpected review fields")
                if review.member:
                    return dict(
                        status="waiting",
                        assistant="hermes",
                        server=review.target,
                        **review.member,
                    )
                return dict(
                    assistant="hermes", current=review.current, target=review.target
                )
            return dict(
                status="waiting",
                assistant="hermes",
                server=review.target,
                needs_name=True,
                legacy=True,
            )

        accept = body.get("accept")
        if not isinstance(accept, bool):
            raise ValueError("Expected confirmation")
        name = body.get("display_name")
        if review.current or review.member:
            if set(body) != {"challenge", "accept"}:
                raise ValueError("Unexpected confirmation fields")
        elif "outside_projects" in body or (
            accept
            and (not isinstance(name, str) or not name.strip() or len(name) > 256)
        ):
            raise ValueError("Invalid legacy confirmation")
        consume()
        if not accept:
            return {"status": "cancelled"}
        if review.member:
            return {"status": review.submit({})}
        if review.current:
            return review.switch()
        return {"status": review.submit({"display_name": name})}

    local.serve_review(
        page,
        html,
        review.challenge,
        active=review.active,
        present=lambda origin: review.present(origin, legacy=True),
        close=review.close,
        respond=respond,
    )


def main() -> None:
    request = json.load(sys.stdin)
    if request.get("choose"):
        try:
            local_page(ProfileReview(request["baseline"]))
        except (ValueError, OSError, TimeoutError):
            print(
                json.dumps(
                    {
                        "ok": False,
                        "message": "No verified choices available. Check your current connection first.",
                    }
                ),
                flush=True,
            )
        return
    Review(request).run()
