"""One-use browser review for Hermes. The invitation lives only in this worker."""

from __future__ import annotations

import json
import os
import re
import secrets
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import client
from connection_summary import use_chinese
from profile_review import ProfileReview


class Review:
    def __init__(self, request: dict[str, Any]) -> None:
        self.cfg = client.load_client_config(independent=request["independent"])
        self.baseline = client._baseline(self.cfg)
        self.member: dict[str, Any] | None = request.get("member")
        if (
            bool(self.cfg.key) != bool(self.member)
            or (
                self.member
                and (request.get("switching") or request["target"] != self.cfg.url)
            )
            or self.cfg.needs_approval
            or self.cfg.profile_error
            or self.baseline != request["baseline"]
        ):
            raise ValueError("Connection changed")
        self.file = client._pair_path(self.cfg)
        self.target = request["target"]
        self.current = request.get("switching")
        if self.current and (
            not self.cfg.independent or client.load_client_config().url != self.current
        ):
            raise ValueError("Connection changed")
        self.endpoints = client._cloud_settings(os.environ)
        if tuple(request["endpoints"]) != self.endpoints:
            raise ValueError("Service changed")
        self.code = request["code"]
        self.invitation = request["invitation"]
        self.verifier = secrets.token_hex(32)
        self.challenge = client._hash(self.verifier)
        self.until = time.time() + 600

    def active(self) -> bool:
        current = client.load_client_config(independent=self.cfg.independent)
        if (
            time.time() < self.until
            and self.baseline == client._baseline(current)
            and self.endpoints == client._cloud_settings(os.environ)
            and client._read_json_dict(self.file).get("review") == self.challenge
        ):
            return True
        # Restoring the previous settings must never revive a refused request.
        self.close()
        return False

    def close(self) -> None:
        self.until = 0
        if client._read_json_dict(self.file).get("review") == self.challenge:
            self.file.unlink(missing_ok=True)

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
                    "仅切换 Hermes，其他助手保持不变。核实身份后可设为默认。\n"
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
                    "Switch Hermes only? Other assistants keep their connections. You can set a new default after verification.\n"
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
            f"EverOS: open this private link to review your invitation:\n"
            f"{origin}/plugins/join#pair=hermes.{self.challenge}\n"
            f"Check that your browser shows {match[:4]} {match[4:]}. "
            f"Only you can confirm. Do not forward this link. It expires in 10 minutes. {note}"
        )
        print(json.dumps(message), flush=True)

    def submit(self, decision: dict[str, Any]) -> str:
        if not self.active():
            return "failed"
        result = client.redeem_invite(
            raw_code=self.code, url=self.target, config=self.cfg, decision=decision
        )
        if not result.get("ok"):
            return "failed"
        return result["data"].get("status") or "joined"

    def switch(self) -> dict[str, str]:
        """A local choice permits a separate connection, never a membership grant."""
        if not self.current or not self.active():
            return {"status": "failed"}
        # Pin the approved deployment during the handoff. A preferences
        # edit must not redirect the original invitation to another service.
        env = dict(os.environ)
        gateway, web = self.endpoints
        if gateway:
            env["EVEROS_CLOUD_URL"] = gateway
        if web:
            env["EVEROS_CLOUD_WEB_URL"] = web
        result = client.redeem_invite(
            raw_code=self.code, url=self.target, config=self.cfg, review=True, env=env
        )
        if not result.get("ok"):
            return {"status": "failed"}
        if result.get("pending"):
            # Only a private review link built by this plugin is passed to
            # the next page. Never render the server's text or arbitrary HTML.
            for line in result["message"].splitlines():
                if re.fullmatch(r"https?://\S+#pair=hermes\.[0-9a-f]{64}", line):
                    return {"status": "review", "url": line}
            return {"status": "failed"}
        status = (result.get("data") or {}).get("status")
        return {
            "status": status if status in {"pending_approval", "joined"} else "failed"
        }

    def post(self, action: str, **fields: str) -> dict[str, Any]:
        status, response = client._http_json(
            "POST",
            f"{self.target}/plugins/join/{action}",
            body=fields,
            identity_headers={},
            timeout=8,
        )
        if action == "start" and status in (404, 405):
            return {"status": "legacy"}
        if status != 200:
            raise client.EverosError("Review unavailable", status=status)
        if not isinstance(response, dict) or not isinstance(response.get("data"), dict):
            raise client.EverosError("Invalid review response")
        return response["data"]

    @staticmethod
    def retryable(exc: client.EverosError) -> bool:
        return not exc.status or exc.status in (408, 429) or exc.status >= 500

    def finish(self, status: str) -> None:
        # An accepted invite can mint a key. Retry only its receipt.
        for attempt in range(3):
            try:
                self.post("finish", verifier=self.verifier, status=status)
                return
            except client.EverosError as exc:
                if not self.retryable(exc) or attempt == 2:
                    return
                time.sleep(1.5 * (attempt + 1))

    def run(self) -> None:
        if self.member:
            if self.active():
                local_page(self)
            return
        parsed = urlsplit(self.target)
        if self.current or (
            parsed.scheme != "https"
            and parsed.hostname
            not in {
                "127.0.0.1",
                "localhost",
                "::1",
            }
        ):
            local_page(self)
            return
        try:
            start = self.post(
                "start",
                challenge=self.challenge,
                invitation=self.invitation,
                assistant="hermes",
            )
        except client.EverosError as exc:
            messages = {
                403: "Review is unavailable at this service. Ask the administrator to check sign-in.",
                410: "This invitation is no longer available. Request a new invitation.",
                429: "Too many requests. Please try again later.",
            }
            print(
                json.dumps(
                    {
                        "ok": False,
                        "message": messages.get(
                            exc.status,
                            "Could not open the invitation. Check the service address and network.",
                        ),
                    }
                ),
                flush=True,
            )
            return
        if start["status"] == "legacy":
            local_page(self)
            return
        if start["status"] != "waiting":
            return
        self.present(self.target, legacy=False)
        delay = 1.5
        while self.active():
            time.sleep(delay)
            if not self.active():
                return
            try:
                choice = self.post("claim", verifier=self.verifier)
            except client.EverosError as exc:
                # A lost claim response leaves the form in submitting. Only
                # this verifier can close it, and we have not yet redeemed it.
                if exc.status == 409:
                    self.finish("failed")
                    return
                if not self.retryable(exc):
                    return
                delay = min(delay * 2, 12)
                continue
            delay = 1.5
            if choice.get("status") == "waiting":
                continue
            if choice.get("status") == "cancelled":
                return
            if choice.get("status") != "submitting" or not isinstance(
                choice.get("outside_projects"), bool
            ):
                self.finish("failed")
                return
            try:
                status = self.submit(choice)
            except (client.EverosError, ValueError, OSError):
                status = "failed"
            self.finish(status)
            return


def local_page(review: Review | ProfileReview) -> None:
    """Restrict a local switch or legacy invitation to one submission."""
    html = Path(__file__).with_name("join.html").read_bytes()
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
    used = False

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

        def reply(self, data: bytes, mime: str) -> None:
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            )
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if (
                self.path == page
                and self.headers.get("Host") == host
                and review.active()
            ):
                self.reply(html, "text/html;charset=utf-8")
            else:
                self.send_error(403)

        def do_POST(self) -> None:
            nonlocal used
            if (
                self.headers.get("Host") != host
                or self.headers.get("Origin") != origin
                or self.headers.get("Sec-Fetch-Site") != "same-origin"
                or self.headers.get("Content-Type") != "application/json"
                or used
                or not review.active()
            ):
                self.send_error(403)
                return
            try:
                length = int(self.headers.get("Content-Length", 0))
                if not 0 < length <= 2048:
                    raise ValueError()
                body = json.loads(self.rfile.read(length))
                if (
                    not isinstance(body, dict)
                    or not isinstance(body.get("challenge"), str)
                    or not body["challenge"].isascii()
                    or not secrets.compare_digest(body["challenge"], review.challenge)
                    or not review.active()
                ):
                    raise ValueError()
            except ValueError:
                self.send_error(403)
                return
            data: dict[str, Any]
            if isinstance(review, ProfileReview):
                if self.path == page + "/review" and set(body) == {"challenge"}:
                    data = review.options()
                elif self.path == page + "/confirm":
                    try:
                        data = review.choose(body)
                    except ValueError:
                        self.send_error(403)
                        return
                    used = True
                else:
                    self.send_error(403)
                    return
            elif review.member:
                if self.path == page + "/review" and set(body) == {"challenge"}:
                    data = dict(
                        status="waiting",
                        assistant="hermes",
                        server=review.target,
                        **review.member,
                    )
                elif (
                    self.path == page + "/confirm"
                    and set(body) == {"challenge", "accept"}
                    and isinstance(body["accept"], bool)
                ):
                    used = True
                    data = {
                        "status": review.submit({}) if body["accept"] else "cancelled"
                    }
                else:
                    self.send_error(403)
                    return
            elif self.path == page + "/review" and review.current:
                if set(body) != {"challenge"}:
                    self.send_error(403)
                    return
                data = dict(
                    assistant="hermes", current=review.current, target=review.target
                )
            elif self.path == page + "/confirm" and review.current:
                if set(body) != {"challenge", "accept"} or not isinstance(
                    body["accept"], bool
                ):
                    self.send_error(403)
                    return
                used = True
                data = review.switch() if body["accept"] else {"status": "cancelled"}
            elif self.path == page + "/review":
                data = dict(
                    status="waiting",
                    assistant="hermes",
                    server=review.target,
                    needs_name=True,
                    legacy=True,
                )
            elif self.path == page + "/confirm":
                name = body.get("display_name")
                accept = body.get("accept")
                if (
                    not isinstance(accept, bool)
                    or "outside_projects" in body
                    or (
                        accept
                        and (
                            not isinstance(name, str)
                            or not name.strip()
                            or len(name) > 256
                        )
                    )
                ):
                    self.send_error(403)
                    return
                used = True
                data = {
                    "status": review.submit({"display_name": name})
                    if accept
                    else "cancelled"
                }
            else:
                self.send_error(403)
                return
            if used:
                review.close()
            self.reply(json.dumps({"data": data}).encode(), "application/json")

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        host = f"127.0.0.1:{server.server_port}"
        origin = "http://" + host
        server.timeout = 1
        Handler.timeout = 5
        review.present(origin, legacy=True)
        while not used and review.active():
            server.handle_request()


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
    review = Review(request)
    client._save_pair(
        review.file,
        dict(
            baseline=review.baseline,
            review=review.challenge,
            until=review.until,
            pid=os.getpid(),
        ),
    )
    try:
        review.run()
    finally:
        review.close()


if __name__ == "__main__":
    main()
