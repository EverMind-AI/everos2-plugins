"""Manual Hermes join helper. Standard input can keep personal codes out of command arguments."""

from __future__ import annotations

import os

from ....assembly import local, service
from .join_prompts import onboarding
from .workflows import redeem_invite


def _cli_main(argv: list[str] | None = None) -> int:
    import argparse
    import sys

    parser = argparse.ArgumentParser(description="EverOS Hermes client helper")
    parser.add_argument(
        "--stdin", action="store_true", help="Read a code privately from standard input"
    )
    parser.add_argument(
        "--independent",
        action="store_true",
        help="Connect Hermes separately from a legacy shared profile",
    )
    parser.add_argument("--url", help="Expected engine address")
    parser.add_argument(
        "--join",
        "--code",
        dest="join_code",
        help=f"Invite code ({service.invite_example}) or full invitation",
    )
    parser.add_argument(
        "--name", dest="name", default=None, help="Optional display name"
    )
    parser.add_argument(
        "--email", dest="email", default=None, help="Optional email address"
    )
    parser.add_argument("code", nargs="?", default=None, help="Positional invite code")
    args = parser.parse_args(argv)
    raw_code = args.join_code or args.code
    if args.stdin:
        import getpass

        if raw_code:
            parser.error("Supply one connection code only.")
        raw_code = (
            getpass.getpass("Paste a single code (hidden): ")
            if sys.stdin.isatty()
            else sys.stdin.read().strip()
        )
    if not raw_code:
        parser.print_usage(sys.stderr)
        print(onboarding(), file=sys.stderr)
        return 2
    try:
        config = local.profiles.inspect_client_config(independent=args.independent)
    except ValueError as exc:
        parser.error(str(exc))
    res = redeem_invite(
        review=True,
        raw_code=raw_code,
        url=args.url,
        name=args.name,
        email=args.email,
        cwd=os.getcwd(),
        config=config,
    )
    stream = sys.stdout if res.get("ok") else sys.stderr
    stream.write(f"{res.get('message', '')}\n")
    return 0 if res.get("ok") else 1
