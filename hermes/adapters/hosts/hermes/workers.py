"""Run the standalone entry points and pass private input only through pipes."""

from __future__ import annotations

import json
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

from ....assembly import local
from ....ports.service import Record

_ROOT = Path(__file__).resolve().parents[3]


def launch_pair(
    file: Path,
    state: Record,
    independent: bool,
    env: dict[str, str],
    *,
    persist: Callable[[Path, Record], None] = local.save_pair,
) -> None:
    args = [sys.executable, str(_ROOT / "client.py"), "--resume-pair"]
    if independent:
        args.append("--independent")
    worker = subprocess.Popen(
        args,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    try:
        state["pid"] = worker.pid
        persist(file, state)
    finally:
        worker.stdin.close()


def review(request: Record, env: dict[str, str]) -> Record:
    args = [sys.executable, str(_ROOT / "join_review.py")]
    try:
        worker = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            text=True,
            start_new_session=True,
        )
        assert worker.stdin and worker.stdout
        with worker.stdin:
            json.dump(request, worker.stdin)
        with worker.stdout:
            message = worker.stdout.readline(65536).strip()
        if message:
            response = json.loads(message)
            if isinstance(response, str):
                return {
                    "ok": True,
                    "pending": True,
                    "data": {
                        "status": "awaiting_confirmation",
                        "submitted": False,
                        "session_recording": "not_verified",
                    },
                    "message": response,
                }
            if isinstance(response, dict) and isinstance(response.get("ok"), bool):
                return response
    except (ValueError, OSError):
        pass
    return {
        "ok": False,
        "message": "EverOS: could not open the invitation. Check the service and the invitation, or join manually in EverOS.",
    }
