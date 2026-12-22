"""Bind each short commit to the identity and service that the applicant selected."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace

from ..core.connection.bindings import same_snapshot
from ..core.connection.selection import ConnectionFacts, decide_connection
from ..ports.client import ClientConfig
from ..ports.onboarding import Onboarding


class JoinBlockedError(Exception):
    """A local refusal, distinct from an exchange with an unknown outcome."""

    def __init__(self, reason: str, *, submitted: bool = False) -> None:
        super().__init__("Join blocked")
        self.reason = reason
        self.submitted = submitted


def service_revision(ports: Onboarding, env: dict[str, str], target: str) -> str:
    """Older service adapters can only attest to their configured and selected endpoints."""
    service = ports.service
    if service.review_revision is not None:
        return service.review_revision(env, target)
    return ports.local.digest(
        repr((service.configured_endpoints(env), service.login_endpoints(env, target)))
    )


@dataclass(frozen=True, repr=False)
class JoinTransaction:
    ports: Onboarding
    config: ClientConfig
    env: dict[str, str]
    target: str
    revision: str
    facts: ConnectionFacts

    def current(self) -> bool:
        latest = self.ports.local.profiles.inspect_client_config(
            self.env, independent=self.config.independent
        )
        return (
            not latest.needs_approval
            and not latest.profile_error
            and same_snapshot(latest, self.config)
            and service_revision(self.ports, self.env, self.target) == self.revision
        )

    @contextmanager
    def commit(self, *, reviewed: bool, submitted: bool = False) -> Iterator[None]:
        """Serialize the exchange or a local write, never a read or a prompt."""
        file = self.config.global_file or self.config.client_config
        with self.ports.local.exclusive(file, join=True):
            plan = decide_connection(
                replace(self.facts, reviewed=reviewed, current=self.current())
            )
            if plan.action != "COMMIT" or plan.target != self.target:
                raise JoinBlockedError(
                    "changed" if plan.target != self.target else plan.reason,
                    submitted=submitted,
                )
            yield

    @contextmanager
    def once(self, code: str) -> Iterator[None]:
        """A second attempt is refused immediately while the original verifies /me."""
        file = self.config.global_file or self.config.client_config
        claim = self.ports.local.digest(
            self.target + "\n" + (code if self.config.key else "")
        )
        with self.ports.local.exclusive(file, submission=claim):
            yield
