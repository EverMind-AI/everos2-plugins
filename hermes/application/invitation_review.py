"""Keep one invitation bound to the original service, verifier and profile snapshot."""

from __future__ import annotations

import os
import secrets
import time
from collections.abc import Callable
from typing import Any

from ..ports.client import EverosError
from ..ports.onboarding import Onboarding
from .interaction import service_revision
from .join import run_redeem_invite


class InvitationReview:
    def __init__(self, ports: Onboarding, request: dict[str, Any]) -> None:
        self.ports = ports
        self.cfg = self.ports.local.profiles.inspect_client_config(
            independent=request["independent"]
        )
        self.baseline = self.ports.local.applications.baseline(self.cfg)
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
        self.file = self.ports.local.pair_path(self.cfg)
        self.target = request["target"]
        self.current = request.get("switching")
        self.source_baseline = request.get("source_baseline")
        if self.current:
            source = self.ports.local.profiles.inspect_client_config()
            if (
                not self.cfg.independent
                or source.url != self.current
                or source.profile_error
                or self.source_baseline is not None
                and self.source_baseline
                != self.ports.local.applications.baseline(source)
            ):
                raise ValueError("Connection changed")
            self.source_baseline = self.ports.local.applications.baseline(source)
        self.endpoints = self.ports.service.login_endpoints(os.environ, self.target)
        self.revision = service_revision(self.ports, dict(os.environ), self.target)
        # A worker may be started by an older host that only bound the endpoints.
        if (
            tuple(request["endpoints"]) != self.endpoints
            or request.get("revision", self.revision) != self.revision
        ):
            raise ValueError("Service changed")
        self.code = request["code"]
        self.invitation = request["invitation"]
        self.application = request.get("application") or {}
        self.verifier = secrets.token_hex(32)
        self.challenge = self.ports.local.digest(self.verifier)
        self.until = time.time() + 600

    def _same_service(self) -> bool:
        try:
            return self.revision == service_revision(
                self.ports, dict(os.environ), self.target
            )
        except ValueError:
            return False

    def active(self) -> bool:
        current = self.ports.local.profiles.inspect_client_config(
            independent=self.cfg.independent
        )
        if (
            time.time() < self.until
            and not current.profile_error
            and not current.needs_approval
            and self.baseline == self.ports.local.applications.baseline(current)
            and (
                not self.current
                or self.source_baseline
                == self.ports.local.applications.baseline(
                    self.ports.local.profiles.inspect_client_config()
                )
            )
            and self._same_service()
            and self._owns_review()
        ):
            return True
        # Restoring the previous settings must never revive a refused request.
        self.close()
        return False

    def _owns_review(self) -> bool:
        try:
            return self.ports.local.read_pair(self.file).get("review") == self.challenge
        except (ValueError, OSError):
            return False

    def close(self) -> None:
        self.until = 0
        if self._owns_review():
            self.ports.local.remove_pair(self.file)

    def submit(self, decision: dict[str, Any]) -> str:
        if not self.active():
            return "failed"
        result = run_redeem_invite(
            self.ports,
            raw_code=self.code,
            url=self.target,
            config=self.cfg,
            decision=decision,
        )
        if not result.get("ok"):
            return "failed"
        return (result.get("data") or {}).get("status") or "failed"

    def switch(self) -> dict[str, str]:
        """A local choice permits a separate connection, never a membership grant."""
        if not self.current or not self.active():
            return {"status": "failed"}
        # The endpoints were bound to the request by active(). A configuration
        # change must invalidate it rather than repinning the new destination.
        result = run_redeem_invite(
            self.ports,
            raw_code=self.code,
            url=self.target,
            config=self.cfg,
            review=True,
            env=dict(os.environ),
            **self.application,
        )
        if not result.get("ok"):
            return {"status": "failed"}
        if (result.get("data") or {}).get("status") == "pending_approval":
            return {"status": "pending_approval"}
        if result.get("pending"):
            # Only a private review link built by this plugin is passed to
            # the next page. Never render the server's text or arbitrary HTML.
            link = self.ports.service.review_link(
                result["message"], self.ports.host.name
            )
            if link:
                return {"status": "review", "url": link}
            return {"status": "failed"}
        status = (result.get("data") or {}).get("status")
        return {
            "status": status if status in {"pending_approval", "joined"} else "failed"
        }

    def post(self, action: str, **fields: str) -> dict[str, Any]:
        return self.ports.service.review_invitation(self.target, action, **fields)

    def retryable(self, exc: EverosError) -> bool:
        return self.ports.service.review_problem(exc) in ("busy", "temporary")

    def finish(self, status: str) -> None:
        # An accepted invite can mint a key. Retry only its receipt.
        for attempt in range(3):
            try:
                self.post("finish", verifier=self.verifier, status=status)
                return
            except EverosError as exc:
                if not self.retryable(exc) or attempt == 2:
                    return
                time.sleep(1.5 * (attempt + 1))

    def start(
        self,
        *,
        present: Callable[..., None],
        show_local: Callable[[], None],
        failed: Callable[[str], None],
    ) -> None:
        self.ports.local.save_pair(
            self.file,
            dict(
                baseline=self.baseline,
                review=self.challenge,
                until=self.until,
                pid=os.getpid(),
            ),
        )
        try:
            self._review(present, show_local, failed)
        finally:
            self.close()

    def _review(
        self,
        present: Callable[..., None],
        show_local: Callable[[], None],
        failed: Callable[[str], None],
    ) -> None:
        if self.member:
            if self.active():
                show_local()
            return
        if self.current or not self.ports.service.supports_remote_review(self.target):
            show_local()
            return
        try:
            start = self.post(
                "start",
                challenge=self.challenge,
                invitation=self.invitation,
                assistant=self.ports.host.name,
            )
        except EverosError as exc:
            failed(self.ports.service.review_problem(exc))
            return
        if start["status"] == "legacy":
            show_local()
            return
        if start["status"] != "waiting":
            return
        present(self.target, legacy=False)
        delay = 1.5
        while self.active():
            time.sleep(delay)
            if not self.active():
                return
            try:
                choice = self.post("claim", verifier=self.verifier)
            except EverosError as exc:
                # A lost claim response leaves the form in submitting. Only
                # this verifier can close it, and we have not yet redeemed it.
                if self.ports.service.review_problem(exc) == "conflict":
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
            except (EverosError, ValueError, OSError):
                status = "failed"
            self.finish(status)
            return
