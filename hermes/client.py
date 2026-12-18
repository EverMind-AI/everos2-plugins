"""Stdlib-only EverOS 2.0 HTTP client, client.json loader/writer, invite redeemer,
and workspace git anchor resolver for the Hermes Agent memory provider."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import importlib.util
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

if __package__:
    from . import connection_summary as summary
    from . import profile_store as store
    from . import service
else:
    # Direct execution and runpy don't put the plugin directory on sys.path.
    _spec = importlib.util.spec_from_file_location(
        "everos_profile_store", Path(__file__).with_name("profile_store.py")
    )
    if not _spec or not _spec.loader:
        raise ImportError("Hermes profile store is missing.")
    store = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(store)
    _spec = importlib.util.spec_from_file_location(
        "everos_service", Path(__file__).with_name("service.py")
    )
    if not _spec or not _spec.loader:
        raise ImportError("Hermes service adapter is missing.")
    service = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(service)
    _spec = importlib.util.spec_from_file_location(
        "everos_connection_summary", Path(__file__).with_name("connection_summary.py")
    )
    if not _spec or not _spec.loader:
        raise ImportError("Hermes connection summary is missing.")
    summary = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(summary)

AGENT_NAME = "hermes"
OWNER_HINT = "This management key has no personal identity. Use a personal connection code from your EverOS service."
SELECTION = "Verified a new identity. Your saved connection has not changed. Ask to choose a connection for Hermes only, change the default, or cancel."
ADD_HERE = "Keep the current connection, or type /everos:profile add here followed by the invitation or connect. You can make it the default after verification."
ADD_MAX_MESSAGES = 500
DEFAULT_TIMEOUT_S = 15.0
SHORT_TIMEOUT_S = 4.5
RECALL_TIMEOUT_S = 15.0
RECALL_TIMEOUT_MIN_S = 0.5
RECALL_TIMEOUT_MAX_S = 25.0
SEARCH_TIERS = ("light", "medium", "heavy")
SEARCH_TRACKS = ("chat", "work")
MEMORY_MODES = ("all", "agent_memory")
LANG_MODES = ("auto", "zh", "en")
CONSOLIDATE_LEAF_COUNT = 200
CONSOLIDATE_IDLE_LEAF_COUNT = 30
CONSOLIDATE_IDLE_MS = 4 * 60 * 60 * 1000
CONSOLIDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000

_CREDENTIAL = re.compile(
    r"(?:/join/|(?:\binvite\b|\u9080\u8bf7\u7801)[\"'\s:=]*)[a-z2-7]{26}(?![a-z0-9])"
    r"|\b(?:join|code)\b[\"'\s:=]*(?-i:[a-z2-7]{26})(?![a-z0-9_])"
    r"|#pair=[a-z-]+\.[a-f0-9]{64}|evr-inv-[a-z2-7]{16,}|evr-key-[a-z0-9_-]{24,}|evk_[a-z0-9_-]{8,}",
    re.I,
)
_BARE_TEAM_CODE = re.compile(
    r"(?:^|[^A-Za-z0-9_])(?:[A-Z2-7]{26}|(?=[a-z2-7]*[2-7])[a-z2-7]{26})(?![A-Za-z0-9_])"
)
_CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_SCP_GIT_RE = re.compile(r"^(?:[^@/\s]+@)?([^:/\s]+):(.+)$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


class EverosError(Exception):
    """Structured error from an EverOS 2.0 HTTP call."""

    def __init__(self, message: str, *, status: int = 0, code: str = "ERROR") -> None:
        super().__init__(message)
        self.status = status
        self.code = code


@dataclass(frozen=True)
class ClientConfig:
    url: str | None
    key: str | None
    subject: str | None
    profile: str
    client_config: Path
    plugin_config: Path | None = None
    independent: bool = False
    global_file: Path | None = None
    profile_snapshot: str | None = None
    needs_approval: str | None = None
    profile_error: str | None = None
    space_id: str | None = None
    memory: str = "all"
    tier: str = "medium"
    track: str = "work"
    lang: str = "auto"
    recall_timeout_s: float = RECALL_TIMEOUT_S
    consolidate_auto: bool = True
    consolidate_count: int = CONSOLIDATE_LEAF_COUNT
    consolidate_idle_count: int = CONSOLIDATE_IDLE_LEAF_COUNT
    consolidate_idle_ms: int = CONSOLIDATE_IDLE_MS
    consolidate_check_interval_ms: int = CONSOLIDATE_CHECK_INTERVAL_MS

    @property
    def connection_state(self) -> str:
        if self.profile_error:
            return "profile_error"
        if self.needs_approval:
            return "needs_confirmation"
        return "configured" if self.url and self.key else "not_configured"

    @property
    def connected(self) -> bool:
        return bool(self.url and self.key)


def session_id_for(host_session_id: str | None) -> str:
    """Map any Hermes session ID (e.g. 70-char `local-<sha256>` or gateway `tg:...`)
    to a valid EverOS ClientId (`^[A-Za-z0-9_-]{1,64}$`), matching `state.js`."""
    raw = (host_session_id or "").strip()
    if _CLIENT_ID_RE.fullmatch(raw):
        return raw
    return f"h{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:40]}"


def next_engine_session_id(base_id: str, attempt: int) -> str:
    """Deterministic replacement engine session ID after HTTP 410 Gone, matching `state.js`."""
    if not isinstance(attempt, int) or attempt < 2:
        raise ValueError("invalid session attempt")
    suffix = f"-r{attempt}"
    return f"{session_id_for(base_id)[: 64 - len(suffix)]}{suffix}"


def _format_host(host: str) -> str:
    h = host.lower()
    if ":" in h and not h.startswith("["):
        return f"[{h}]"
    return h


def normalize_url(raw: str | None) -> str | None:
    """Normalize an EverOS engine URL matching `config.js`:
    strip userinfo, lowercase host, strip default ports (:80/:443), reject control chars."""
    if not isinstance(raw, str):
        return None
    v = raw.strip()
    if not v or _CTRL_RE.search(v):
        return None
    if not _SCHEME_RE.match(v):
        v = f"http://{v}"
    try:
        parsed = urllib.parse.urlsplit(v)
        port = parsed.port
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        return None
    host = _format_host(parsed.hostname)
    default_port = 80 if scheme == "http" else 443
    netloc = f"{host}:{port}" if (port is not None and port != default_port) else host
    path = parsed.path.rstrip("/")
    return urllib.parse.urlunsplit((scheme, netloc, path, "", ""))


def _expand_home(raw_path: str, home: str) -> Path:
    if raw_path == "~":
        return Path(home)
    if raw_path.startswith("~/") or (
        os.sep != "/" and raw_path.startswith(f"~{os.sep}")
    ):
        return Path(home) / raw_path[2:]
    return Path(os.path.expanduser(raw_path))


def default_client_config_path(
    env: dict[str, str] | None = None, *, independent: bool = False
) -> Path:
    e = env if env is not None else os.environ
    home = e.get("HOME") or e.get("USERPROFILE") or str(Path.home())
    override = (e.get("EVEROS_AUTH__CLIENT_CONFIG") or "").strip()
    root = Path(home) / ".config" / "everos2"
    legacy = root / "client.json"
    if override or any(
        (e.get(k) or "").strip() for k in ("EVEROS_URL", "EVEROS_KEY", "EVEROS_PROFILE")
    ):
        if independent:
            raise ValueError(
                "Unset the explicit EverOS profile, config, URL and key before connecting independently."
            )
        return _expand_home(override, home) if override else legacy
    return legacy


def _read_json_dict(path: Path) -> dict[str, Any]:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def read_profiles(path: Path) -> tuple[str | None, dict[str, dict[str, Any]]]:
    data = store.load(path)
    return data["default"], data["profiles"]


def _snapshot(data: dict, name: str) -> str:
    return _hash(
        json.dumps(
            [
                data["default"],
                data["assistants"].get(AGENT_NAME),
                data["profiles"].get(name),
                data["profiles"].get(
                    data["assistants"].get(AGENT_NAME) or data["default"]
                ),
            ],
            sort_keys=True,
        )
    )


def default_plugin_config_path(env: dict[str, str] | None = None) -> Path:
    e = env if env is not None else os.environ
    home = e.get("HOME") or e.get("USERPROFILE") or str(Path.home())
    override = (e.get("EVEROS_PLUGIN_CONFIG") or "").strip()
    if override:
        return _expand_home(override, home)
    return Path(home) / ".config" / "everos2" / "plugin.json"


def _cloud_settings(env):
    return service.settings(
        env, _read_json_dict(default_plugin_config_path(env)), normalize_url
    )


def onboarding(cfg: ClientConfig | None = None) -> str:
    cfg = cfg or load_client_config()
    if cfg.profile_error:
        return f"EverOS: {cfg.profile_error} Memory is off."
    if cfg.needs_approval:
        confirm = f"/everos:confirm {cfg.needs_approval[:8]}"
        locale = (
            os.getenv("LC_ALL") or os.getenv("LC_MESSAGES") or os.getenv("LANG", "")
        )
        if cfg.lang == "zh" or (
            cfg.lang == "auto" and re.match(r"^zh(?:[-_.]|$)", locale, re.I)
        ):
            return (
                f"自动记忆已暂停。连接已变更为「{cfg.profile}」（{cfg.url}）。\n"
                "请用 /everos:profile list 核对身份，再选「仅当前助手」「全局默认」或「取消」。\n"
                "复用同一连接的助手共用记忆设置，撤销后都会断开。独立连接可以只断开当前助手。\n"
                f"确认是同一 EverOS 身份且要复用时，请本人输入\n{confirm}"
            )
        return (
            f'Automatic memory is paused. Your target changed to "{cfg.profile}" ({cfg.url}).\n'
            "Check the identity with /everos:profile list. Choose this assistant only, shared default, or cancel.\n"
            "Reuse shares memory settings. Revoking the connection disconnects all assistants using it. "
            "Connect separately to disconnect just this assistant later.\n"
            f"Only if you recognize this identity and want to reuse the connection, type\n{confirm}"
        )
    _, hint = service.connection_entry(cfg.url, *_cloud_settings(os.environ))
    return (
        "Use everos_join with the original invitation or connection code. "
        f"{hint} Only the user may choose whether to include personal memory and confirm. "
        "Never ask for an API key."
    )


def join_instructions(cfg: ClientConfig) -> str:
    """Keep local setup instructions in the assistant's tool description."""
    prompt = onboarding(cfg)
    if not cfg.needs_approval:
        return prompt
    return (
        "Show these options in the user's language. Keep the command exact. "
        "Never confirm for the user. Offer /everos:profile list to select an identity. For manual separate access, use "
        "python client.py --independent --stdin in the plugin directory.\n" + prompt
    )


def is_join_tool(name: str) -> bool:
    return isinstance(name, str) and bool(
        re.search(r"(?:^|__|[.:/]|^mcp_everos_)everos_join$", name, re.I)
    )


def includes_credential(value: Any) -> bool:
    text = (
        value
        if isinstance(value, str)
        else json.dumps(value, ensure_ascii=False, default=str)
    )
    return bool(_CREDENTIAL.search(text) or _BARE_TEAM_CODE.search(text))


def _pick_choice(raw: Any, allowed: tuple[str, ...], fallback: str) -> str:
    if isinstance(raw, str):
        val = raw.strip().lower()
        if val in allowed:
            return val
    return fallback


def _bounded_timeout_s(raw_ms: Any, fallback_s: float) -> float:
    if raw_ms is None:
        return fallback_s
    try:
        ms = int(str(raw_ms).strip())
    except ValueError:
        return fallback_s
    return max(RECALL_TIMEOUT_MIN_S, min(RECALL_TIMEOUT_MAX_S, ms / 1000.0))


def _bool_setting(env_val: Any, pref_val: Any, fallback: bool) -> bool:
    if isinstance(env_val, str) and env_val.strip():
        low = env_val.strip().lower()
        if low in ("1", "true", "yes", "on"):
            return True
        if low in ("0", "false", "no", "off"):
            return False
    if isinstance(pref_val, bool):
        return pref_val
    if isinstance(pref_val, str) and pref_val.strip():
        low = pref_val.strip().lower()
        if low in ("1", "true", "yes", "on"):
            return True
        if low in ("0", "false", "no", "off"):
            return False
    return fallback


def _bounded_int(raw: Any, fallback: int, low: int, high: int) -> int:
    if raw is None or isinstance(raw, bool):
        return fallback
    try:
        val = int(str(raw).strip())
    except ValueError:
        return fallback
    return max(low, min(high, val))


def load_client_config(
    env: dict[str, str] | None = None, *, independent: bool = False
) -> ClientConfig:
    e = env if env is not None else os.environ
    cfg_path = default_client_config_path(e, independent=independent)
    global_file = cfg_path
    plugin_cfg_path = default_plugin_config_path(e)
    env_profile = (e.get("EVEROS_PROFILE") or "").strip() or None
    env_url = normalize_url(e.get("EVEROS_URL"))
    env_key = (e.get("EVEROS_KEY") or "").strip() or None
    prefs = _read_json_dict(plugin_cfg_path)
    error = pending = snapshot = None
    profile_name = env_profile or "default"
    entry = {}
    try:
        if env_key and not env_url:
            raise ValueError(
                "Set EVEROS_URL with EVEROS_KEY. Saved addresses are not used for a new key."
            )
        if env_profile and (env_url or env_key):
            raise ValueError("Choose EVEROS_PROFILE or a URL and key.")
        data = store.load(cfg_path)
        original = data
        bound = data["assistants"].get(AGENT_NAME)
        old = store.legacy(cfg_path, AGENT_NAME)
        legacy = (
            not (
                independent
                or env_profile
                or bound
                or (env_url and env_key)
                or (e.get("EVEROS_AUTH__CLIENT_CONFIG") or "").strip()
            )
            and old.exists()
            and not store.has_receipt(global_file, AGENT_NAME)
        )
        if legacy:
            data = store.load(old)
            item = data["profiles"].get(data["default"])
            if item and len(data["profiles"]) == 1:
                with store.locked(global_file) as pool:
                    if AGENT_NAME not in pool["assistants"]:
                        name = next(
                            (
                                n
                                for n, entry in pool["profiles"].items()
                                if entry == item
                            ),
                            store.fresh_name(pool["profiles"], AGENT_NAME),
                        )
                        pool["profiles"].setdefault(name, item)
                        pool["assistants"][AGENT_NAME] = name
                        store.save(global_file, pool)
                return load_client_config(e)
            cfg_path = old
        profile_name = (
            store.fresh_name(data["profiles"], AGENT_NAME)
            if independent
            else env_profile or bound or data["default"] or "default"
        )
        store.check_name(profile_name)
        snapshot = _snapshot(original, profile_name)
        if legacy:
            snapshot += _snapshot(data, profile_name)
        if not independent and (env_profile or bound or data["default"]):
            entry = data["profiles"].get(profile_name, {})
        if (
            not entry
            and not (independent or env_profile or (env_url and env_key))
            and (legacy or bound or data["default"])
        ):
            raise ValueError(
                "Selected profile missing. Repair the binding before connecting."
            )
        if entry and not (env_profile or legacy or env_key):
            digest = store.fingerprint(profile_name, entry)
            if bound:
                store.remember_binding(cfg_path, AGENT_NAME, bound, digest)
            elif not store.known_target(cfg_path, AGENT_NAME, digest, remember=True):
                pending = digest
        if (e.get("EVEROS_URL") or "").strip() and not env_url:
            raise ValueError("Invalid service URL.")
    except (ValueError, OSError) as exc:
        error = str(exc)
    file_url = normalize_url(entry.get("url"))
    if env_url and not env_key and entry and file_url != env_url:
        error = "Set EVEROS_URL and EVEROS_KEY together to change service."
    if entry and not file_url:
        error = "Invalid service URL."
    file_key = (
        entry.get("key").strip()
        if isinstance(entry.get("key"), str) and entry.get("key").strip()
        else None
    )
    file_subject = (
        entry.get("subject").strip()
        if isinstance(entry.get("subject"), str) and entry.get("subject").strip()
        else None
    )
    memory = _pick_choice(
        (e.get("EVEROS_PLUGIN_MEMORY") or "").strip() or prefs.get("memory"),
        MEMORY_MODES,
        "all",
    )
    lang = _pick_choice(
        (e.get("EVEROS_PLUGIN_LANG") or "").strip() or prefs.get("lang"),
        LANG_MODES,
        "auto",
    )
    recall_timeout_s = _bounded_timeout_s(
        (e.get("EVEROS_PLUGIN_RECALL_TIMEOUT_MS") or "").strip() or None,
        RECALL_TIMEOUT_S,
    )
    consolidate_auto = _bool_setting(
        e.get("EVEROS_PLUGIN_CONSOLIDATE_AUTO"), prefs.get("consolidate_auto"), True
    )
    consolidate_count = _bounded_int(
        (e.get("EVEROS_PLUGIN_CONSOLIDATE_COUNT") or "").strip()
        or prefs.get("consolidate_count"),
        CONSOLIDATE_LEAF_COUNT,
        1,
        10_000,
    )
    consolidate_idle_count = _bounded_int(
        (e.get("EVEROS_PLUGIN_CONSOLIDATE_IDLE_COUNT") or "").strip()
        or prefs.get("consolidate_idle_count"),
        CONSOLIDATE_IDLE_LEAF_COUNT,
        1,
        10_000,
    )
    consolidate_idle_ms = _bounded_int(
        (e.get("EVEROS_PLUGIN_CONSOLIDATE_IDLE_MS") or "").strip()
        or prefs.get("consolidate_idle_ms"),
        CONSOLIDATE_IDLE_MS,
        1000,
        7 * 24 * 60 * 60 * 1000,
    )
    consolidate_check_interval_ms = _bounded_int(
        (e.get("EVEROS_PLUGIN_CONSOLIDATE_CHECK_INTERVAL_MS") or "").strip()
        or prefs.get("consolidate_check_interval_ms"),
        CONSOLIDATE_CHECK_INTERVAL_MS,
        0,
        24 * 60 * 60 * 1000,
    )
    # Match config.js: when EVEROS_KEY overrides the saved key, never attribute
    # the env credential to client.json's saved subject.
    subject = None if env_key else file_subject
    return ClientConfig(
        url=env_url or file_url,
        key=None if error or pending else env_key or file_key,
        independent=independent,
        profile_error=error,
        global_file=global_file,
        profile_snapshot=snapshot,
        needs_approval=None if error else pending,
        space_id=None if env_key else entry.get("space_id"),
        subject=subject,
        profile=profile_name,
        client_config=cfg_path,
        plugin_config=plugin_cfg_path,
        memory=memory,
        tier=_pick_choice(
            (e.get("EVEROS_PLUGIN_TIER") or "").strip() or prefs.get("tier"),
            SEARCH_TIERS,
            "medium",
        ),
        track=_pick_choice(
            (e.get("EVEROS_PLUGIN_TRACK") or "").strip() or prefs.get("track"),
            SEARCH_TRACKS,
            "work",
        ),
        lang=lang,
        recall_timeout_s=recall_timeout_s,
        consolidate_auto=consolidate_auto,
        consolidate_count=consolidate_count,
        consolidate_idle_count=consolidate_idle_count,
        consolidate_idle_ms=consolidate_idle_ms,
        consolidate_check_interval_ms=consolidate_check_interval_ms,
    )


def write_client_config(
    path: Path,
    *,
    url: str,
    key: str,
    subject: str | None,
    profile: str | None = None,
    env: dict[str, str] | None = None,
    independent: bool = False,
    global_file: Path | None = None,
    expected: str | None = None,
    authorized: bool = False,
    space_id: str | None = None,
    device_receipt: str | None = None,
    recover: bool = False,
) -> str:
    e = env if env is not None else os.environ
    env_profile = (e.get("EVEROS_PROFILE") or "").strip() or None
    dest = global_file or path
    legacy = path != dest
    with store.locked(dest) as data:
        name = profile or env_profile or data["default"] or "default"
        snapshot = _snapshot(data, name)
        if legacy:
            snapshot += _snapshot(store.load(path), name)
        if expected and expected != snapshot:
            raise ValueError("The connection changed before saving. Start again.")
        previous = data["profiles"].get(name)
        replacing = bool(
            recover
            and not independent
            and not legacy
            and previous
            and subject
            and normalize_url(previous["url"]) == url
            and previous.get("subject") == subject
            and previous.get("space_id") == space_id
        )
        if recover and previous and not replacing:
            fresh = store.fresh_name(data["profiles"], AGENT_NAME)
            entry = {"url": url, "key": key, "subject": subject}
            if space_id:
                entry["space_id"] = space_id
            if device_receipt:
                entry["device_receipt"] = device_receipt
            data["profiles"][fresh] = entry
            store.save(dest, data)
            return fresh
        if (
            legacy
            or independent
            or (
                authorized
                and not replacing
                and previous
                and (
                    previous["key"] != key
                    or previous["url"] != url
                    or (
                        previous.get("subject")
                        and subject
                        and subject != previous["subject"]
                    )
                    or (
                        previous.get("space_id")
                        and space_id
                        and space_id != previous["space_id"]
                    )
                )
            )
        ):
            if env_profile:
                raise ValueError(
                    "EVEROS_PROFILE pins a different identity. Unset it before switching."
                )
            name = store.fresh_name(
                data["profiles"], AGENT_NAME if legacy or previous else name
            )
            data["assistants"][AGENT_NAME] = name
        elif (not previous and not data["default"]) or not (
            authorized or env_profile or replacing
        ):
            # Rotation and receipt refresh must preserve a private binding.
            data["default"] = name
        entry = {"url": url, "key": key, "subject": subject}
        if device_receipt:
            entry["device_receipt"] = device_receipt
        if space_id:
            entry["space_id"] = space_id
        if not subject:
            entry.pop("subject", None)
        store.update(data, name, entry)
        entry = data["profiles"][name]
        store.save(dest, data)
    if replacing and previous:
        store.rotate_targets(dest, name, previous, entry)
    if authorized:
        store.approve(dest, AGENT_NAME, store.fingerprint(name, entry))
    return name


def confirm_shared(
    cfg: ClientConfig, code: str, before_approval: Callable[[ClientConfig], None]
) -> str:
    """Only called from the user command handler, never a model tool."""
    changed = "EverOS: no matching confirmation. Check status and retry."
    digest = cfg.needs_approval
    if not digest or digest[:8] != code.strip().lower():
        return changed
    try:
        entry = store.load(cfg.client_config)["profiles"].get(cfg.profile)
        if (
            not entry
            or store.fingerprint(cfg.profile, entry) != digest
            or normalize_url(entry["url"]) != cfg.url
        ):
            return changed
        headers = {}
        status, result = _http_json(
            "GET",
            f"{cfg.url}/api/v3/me",
            headers={"authorization": "Bearer " + entry["key"]},
            timeout=SHORT_TIMEOUT_S,
            identity_headers=headers,
        )
        if status == 401:
            return "EverOS: the saved key was rejected. Request a fresh personal connection and choose Connect separately for this assistant. No connection was changed."
        if status == 403 and result.get("error", {}).get("code") == "pending_approval":
            return "EverOS: waiting for admin approval. Repeat this confirmation after approval. Memory stays off."
        who = result.get("data", {}).get("subject", {}).get("id")
        if (
            status != 200
            or not who
            or (cfg.subject and who != cfg.subject)
            or (cfg.space_id and headers.get("space") != cfg.space_id)
        ):
            return (
                "EverOS: could not verify the identity and service. Memory stays off."
            )
        if (
            _snapshot(store.load(cfg.client_config), cfg.profile)
            != cfg.profile_snapshot
        ):
            return changed
        # Fence queued turns for the verified key before making it visible.
        before_approval(replace(cfg, key=entry["key"], needs_approval=None))
        store.approve(cfg.client_config, AGENT_NAME, digest)
        return f"EverOS: confirmed {cfg.profile} for Hermes. Only future messages within the existing memory scope can be saved."
    except (AttributeError, EverosError, OSError, ValueError):
        return "EverOS: verification failed. Memory stays off. Check the service and retry."


extract_invite_code = service.extract_invite_code


def decode_invite_engine(code: str) -> str | None:
    payload = service.decode_invite_payload(code)
    if not payload or not isinstance(payload.get("u"), str):
        return None
    return normalize_url(payload["u"])


def _git(args: list[str], cwd: str) -> str | None:
    try:
        done = subprocess.run(
            ["git", *args],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        out = (done.stdout or "").strip()
        return out if done.returncode == 0 and out else None
    except Exception:
        return None


def _strip_git_path(raw_path: str) -> str:
    p = raw_path.strip().strip("/")
    if p.endswith(".git"):
        p = p[:-4].rstrip("/")
    return p


def normalize_git_remote(raw: str | None) -> str | None:
    """Normalize a git remote URL matching `anchors.js` and `domain/projects.py`."""
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if _SCHEME_RE.match(s):
        try:
            parsed = urllib.parse.urlsplit(s)
        except ValueError:
            return None
        scheme = parsed.scheme.lower()
        if scheme == "file":
            p = parsed.path.rstrip("/")
            if p.endswith(".git"):
                p = p[:-4].rstrip("/")
            return p or None
        host = (parsed.hostname or "").lower()
        path = _strip_git_path(parsed.path)
        if not host or not path:
            return None
        return f"{host}/{path}"
    m = _SCP_GIT_RE.match(s)
    if m:
        host = m.group(1).lower()
        path = _strip_git_path(m.group(2))
        return f"{host}/{path}" if host and path else None
    if s.startswith("/") or s.startswith("./") or s.startswith("../"):
        p = os.path.normpath(s).rstrip("/")
        if p.endswith(".git"):
            p = p[:-4].rstrip("/")
        return p or None
    return None


def resolve_anchors(cwd: str | None) -> list[str]:
    if cwd is None:
        return []
    raw = str(cwd).strip()
    if not raw:
        return []
    if not os.path.isdir(raw):
        # Preserve declared remote/container logical path without falling back to host cwd.
        cleaned = raw.rstrip("/\\") or raw[:1]
        return [f"path={cleaned}"]
    target = os.path.realpath(raw)
    top = _git(["rev-parse", "--show-toplevel"], target)
    anchors: list[str] = []
    if top:
        # Match anchors.js: read configured remote.origin.url first so insteadOf aliases don't drift.
        remote_raw = _git(["config", "--get", "remote.origin.url"], top) or _git(
            ["remote", "get-url", "origin"], top
        )
        remote = normalize_git_remote(remote_raw)
        if remote:
            anchors.append(f"git_remote={remote}")
        anchors.append(f"path={os.path.realpath(top)}")
    else:
        anchors.append(f"path={target}")
    return anchors


def valid_anchor_hashes(values: object) -> bool:
    return (
        isinstance(values, list)
        and 1 <= len(values) <= 2
        and all(isinstance(v, str) and re.fullmatch(r"[a-f0-9]{64}", v) for v in values)
    )


def recording_pause(data: object) -> Literal["paused", "unverified"] | None:
    """Only a literal false from a well-formed check permits personal fallback."""
    if not (
        isinstance(data, dict)
        and set(data) == {"pause"}
        and type(data["pause"]) is bool
    ):
        return "unverified"
    return "paused" if data["pause"] else None


def git_user_name(cwd: str | None) -> str | None:
    target = cwd or os.getcwd()
    if not target or not os.path.isdir(target):
        return None
    return _git(["config", "user.name"], target)


def git_user_email(cwd: str | None) -> str | None:
    target = cwd or os.getcwd()
    if not target or not os.path.isdir(target):
        return None
    out = _git(["config", "user.email"], target)
    if out and "@" in out and not any(ch.isspace() for ch in out):
        return out
    return None


def device_name() -> str:
    try:
        return socket.gethostname().split(".")[0] or "hermes-host"
    except Exception:
        return "hermes-host"


_origin = service._origin


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip Authorization on cross-origin redirects and block non-GET/HEAD redirects."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        method = req.get_method().upper()
        if getattr(req, "no_redirect", False) or method not in ("GET", "HEAD"):
            raise urllib.error.HTTPError(req.full_url, code, msg, headers, fp)
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        if _origin(req.full_url) != _origin(new_req.full_url):
            for key in list(new_req.headers.keys()):
                if key.lower() == "authorization":
                    del new_req.headers[key]
            for key in list(new_req.unredirected_hdrs.keys()):
                if key.lower() == "authorization":
                    del new_req.unredirected_hdrs[key]
        return new_req


_HTTP_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


def _http_json(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    body: Any = None,
    timeout: float = DEFAULT_TIMEOUT_S,
    identity_headers: dict[str, str] | None = None,
) -> tuple[int, Any]:
    req_headers = {"accept": "application/json", **(headers or {})}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req_headers.setdefault("content-type", "application/json")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    if identity_headers is not None:
        req.no_redirect = True
    try:
        with _HTTP_OPENER.open(req, timeout=timeout) as resp:
            if identity_headers is not None:
                identity_headers["space"] = resp.headers.get("X-EverOS-Space-Id", "")
            status = resp.status
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        status = exc.code
        try:
            raw = exc.read().decode("utf-8", errors="replace")
        except Exception:
            raw = ""
    except (
        urllib.error.URLError,
        http.client.HTTPException,
        TimeoutError,
        OSError,
    ) as exc:
        reason = getattr(exc, "reason", exc)
        raise EverosError(
            f"cannot reach {url}: {reason}", status=0, code="NETWORK_ERROR"
        ) from exc
    if not raw.strip():
        return status, None
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, {"error": {"message": raw[:200]}}


def _verify_connection(target, data, key, **options):
    try:
        return service.verify_connection(_http_json, target, data, key, **options)
    except EverosError:
        return False


def _cloud_invite(raw, env, current_url=None):
    return service.invitation(raw, *_cloud_settings(env), normalize_url(current_url))


def credential_status(
    cfg, target, timeout=10, *, verified: dict[str, Any] | None = None
):
    if not cfg.key or normalize_url(cfg.url) != target:
        return "missing"
    headers = {}
    try:
        status, result = _http_json(
            "GET",
            target + "/api/v3/me",
            headers={"authorization": "Bearer " + cfg.key},
            timeout=timeout,
            identity_headers=headers,
        )
        if status == 401:
            return "rejected"
        if (
            status == 403
            and (result.get("error") or {}).get("code") == "pending_approval"
        ):
            return "pending_approval"
        data = result.get("data") or {}
        if status == 200 and data.get("management"):
            return "management"
        subject = (data.get("subject") or {}).get("id")
        if (
            status == 200
            and subject
            and (not cfg.subject or cfg.subject == subject)
            and (not cfg.space_id or cfg.space_id == headers.get("space"))
        ):
            if verified is not None:
                verified.update(data, space_id=headers.get("space"))
            return "verified"
    except (EverosError, AttributeError, ValueError, OSError):
        pass
    return "unverified"


def connection_details(
    client: Everos2Client,
    identity: dict[str, Any],
    *,
    zh: bool,
    reused: bool = False,
    joined_project: str | None = None,
    session_project: str | None = None,
    personal: bool = False,
) -> tuple[dict[str, Any] | None, str]:
    try:
        scope = client.assistant_scope()
    except (EverosError, OSError, ValueError):
        scope = None
    text = summary.connection_summary(
        identity,
        scope,
        lambda name: includes_credential(name) or client.key in name,
        zh=zh,
        reused=reused,
        joined_project=joined_project,
        session_project=session_project,
        personal=personal,
    )
    return scope, text


def _after_join(
    target: str,
    key: str,
    verified: dict[str, Any],
    zh: bool,
    data: dict[str, Any] | None = None,
) -> str:
    # A legacy service can accept the request without returning a full identity.
    # Never infer a person's name, project access or enabled capture from a key.
    client = Everos2Client(target, key)
    try:
        identity = verified or client.identity()
        subject = (identity.get("subject") or {}).get("id")
        if (
            not subject
            or identity.get("management")
            or (data and data.get("subject_id") and subject != data["subject_id"])
            or (
                data
                and data.get("space_id")
                and identity.get("space_id") != data["space_id"]
            )
        ):
            raise EverosError("Unverified identity")
    except (EverosError, OSError, ValueError, TypeError, AttributeError):
        return (
            "暂时无法核实身份和记忆设置，请稍后查看连接状态，无需重复提交。"
            if zh
            else "Identity and memory settings could not be verified. Check status later without resubmitting."
        )
    scope, message = connection_details(
        client,
        identity,
        zh=zh,
        reused=data is None or bool(data.get("key_reused")),
        joined_project=data.get("project_id") if data else None,
    )
    if scope and data and not data.get("key_reused"):
        hint = (
            "要批量筛选当前工作区最近 5 天的会话吗？本助手的模型可能在云端运行，将看到项目简介、标题、预览和每条会话最多 4 段过滤后的提问。导入前会另行确认。"
            if zh
            else "Review the last 5 days of workspace history in one batch? This agent’s model may run in the cloud and see project context, titles, previews and up to four filtered questions per session. Import requires separate confirmation."
        )
        message += "\n" + hint
    return message


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _baseline(cfg: ClientConfig) -> str:
    return _hash(
        json.dumps(
            [
                str(cfg.client_config),
                cfg.profile,
                cfg.url,
                cfg.key,
                cfg.profile_snapshot,
            ]
        )
    )


def _pair_path(cfg: ClientConfig) -> Path:
    return Path(f"{cfg.client_config}.hermes.{_hash(cfg.profile)[:12]}.pair")


def pairing_status(cfg: ClientConfig) -> dict[str, str] | None:
    selected = _pair_state(cfg)
    if selected or cfg.independent or _pinned(os.environ):
        return selected
    independent = load_client_config(independent=True)
    if independent.global_file == cfg.global_file:
        return _pair_state(independent)
    return None


def _pair_modes() -> tuple[bool, ...]:
    return (False,) if _pinned(os.environ) else (False, True)


def cancel_pairing() -> None:
    for independent in _pair_modes():
        cfg = load_client_config(independent=independent)
        if _pair_state(cfg):
            _pair_path(cfg).unlink(missing_ok=True)


def _unexpired(state: dict[str, Any]) -> bool:
    until = state.get("until")
    return type(until) in (int, float) and time.time() < until < 253402300800


def _pair_state(cfg):
    state = _read_json_dict(_pair_path(cfg))
    if state.get("baseline") != _baseline(cfg) or not _unexpired(state):
        return None
    if state.get("review") and _worker_alive(state):
        return {
            "connection": "pending",
            "message": "Review the invitation in your browser. Only you can confirm it.",
        }
    if state.get("verifier"):
        return {
            "connection": "pending",
            "message": "Complete browser authorization or wait for approval.",
        }
    if state.get("failure") == "interrupted":
        return {
            "connection": "not_authorized",
            "message": "Sign-in was interrupted. Check your saved connection before retrying.",
        }
    if state.get("failure") == "select":
        return {"connection": "needs_confirmation", "message": SELECTION}
    if state.get("failure") == "key_limit":
        return {
            "connection": "key_limit",
            "message": "Review unused keys and plan limits before retrying. Do not disconnect other assistants automatically.",
        }
    if state.get("failure"):
        return {
            "connection": "not_authorized",
            "message": "Check the identity and service before starting again.",
        }
    return None


def _save_pair(file: Path, state: dict[str, Any]) -> None:
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = file.with_name(file.name + "." + secrets.token_hex(6))
    with os.fdopen(
        os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w"
    ) as stream:
        json.dump(state, stream)
    tmp.replace(file)


def _pinned(env: dict[str, str]) -> bool:
    return any(
        env.get(k, "").strip()
        for k in (
            "EVEROS_PROFILE",
            "EVEROS_AUTH__CLIENT_CONFIG",
            "EVEROS_URL",
            "EVEROS_KEY",
        )
    )


def _pair_post(
    gateway: str, key: str | None, body: dict[str, str]
) -> tuple[int, dict[str, Any]]:
    headers = {"authorization": f"Bearer {key}"} if key else {}
    status, result = _http_json(
        "POST",
        gateway + "/console/everos2/assistant-claims",
        headers=headers,
        body=body,
        timeout=15,
    )
    return status, result if isinstance(result, dict) else {}


def _worker_alive(state):
    pid = state.get("pid")
    return type(pid) is int and pid > 0 and not store._owner_gone(pid)


def _launch_pair(file, state, independent, env):
    args = [sys.executable, str(Path(__file__).resolve()), "--resume-pair"]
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
        _save_pair(file, state)
    finally:
        worker.stdin.close()


def resume_pairing() -> None:
    for independent in _pair_modes():
        cfg = load_client_config(independent=independent)
        file = _pair_path(cfg)
        state = _read_json_dict(file)
        if (
            state.get("verifier")
            and _unexpired(state)
            and state.get("baseline") == _baseline(cfg)
            and (state.get("gateway"), state.get("web")) == _cloud_settings(os.environ)
            and not _worker_alive(state)
        ):
            _launch_pair(file, state, independent, os.environ)


def _begin_pair(code: str, cfg: ClientConfig, env: dict[str, str]) -> dict[str, Any]:
    gateway, web = _cloud_settings(env)
    refused = {
        "ok": False,
        "message": f"EverOS: check your EverOS address and profile. Existing credentials were kept. Target: {gateway or 'unavailable'}. "
        + ADD_HERE,
    }
    if (
        not gateway
        or not web
        or (cfg.url and cfg.url != gateway and (cfg.key or env.get("EVEROS_URL")))
    ):
        return refused
    auth = credential_status(cfg, gateway)
    if auth == "pending_approval":
        return {"ok": False, "message": _PENDING_APPROVAL}
    if auth == "management":
        return {"ok": False, "message": OWNER_HINT}
    if auth == "unverified":
        return {
            "ok": False,
            "message": "Cannot reach this service or verify your identity. Check the address and VPN before retrying.",
        }
    if auth == "verified" and len(code) == 26:
        try:
            status, result = _pair_post(gateway, cfg.key, {"team_code": code})
        except EverosError:
            return refused
        data = result.get("data") or {}
        verified: dict[str, Any] = {}
        if (
            status == 200
            and data.get("key_reused")
            and _verify_connection(
                gateway,
                data,
                cfg.key,
                device=True,
                cloud=True,
                timeout=15,
                verified=verified,
            )
        ):
            return {
                "ok": True,
                "message": _after_join(
                    gateway, cfg.key, verified, summary.use_chinese(cfg.lang, env)
                ),
            }
        if (result.get("error") or {}).get("code") != "target_mismatch":
            return refused
    file = _pair_path(cfg)
    state = _read_json_dict(file)
    if (
        state.get("context") != _hash(code)
        or not _unexpired(state)
        or state.get("gateway") != gateway
        or state.get("web") != web
        or state.get("baseline") != _baseline(cfg)
    ):
        state = {
            "verifier": secrets.token_hex(32),
            "context": _hash(code),
            "until": time.time() + 600,
            "gateway": gateway,
            "web": web,
            "baseline": _baseline(cfg),
        }
    if not _worker_alive(state):
        _launch_pair(file, state, cfg.independent, env)
    challenge = _hash(state["verifier"])
    suffix = ".connected" if auth == "verified" and not _pinned(env) else ""
    base = urllib.parse.urljoin(
        web, "/join/" + ("assistant" if code == "cloud" else code)
    )
    return {
        "ok": True,
        "pending": True,
        "message": f"EverOS: review and authorize Hermes at this private link:\n{base}#pair=hermes.{challenge}{suffix}\n"
        f"Check that your browser shows {challenge[:4].upper()} {challenge[4:8].upper()}. Do not forward this link. Connection finishes after any required approval.",
    }


def _watch_pair(independent: bool) -> None:
    cfg = load_client_config(independent=independent)
    gateway, web = _cloud_settings(os.environ)
    file = _pair_path(cfg)
    state = _read_json_dict(file)
    if not gateway or not web or not state.get("verifier"):
        return

    def owned() -> bool:
        current = _read_json_dict(file)
        return (
            current.get("pid") == os.getpid()
            and current.get("verifier") == state["verifier"]
        )

    try:
        _poll_pair(cfg, independent, gateway, web, state, file)
    except (OSError, ValueError, OverflowError):
        # Never leave an orphaned worker looking like a pending application.
        if owned():
            _save_pair(
                file,
                {
                    "baseline": _baseline(cfg),
                    "until": time.time() + 600,
                    "failure": "interrupted",
                },
            )
    finally:
        if owned():
            file.unlink(missing_ok=True)


def _poll_pair(
    cfg: ClientConfig,
    independent: bool,
    gateway: str,
    web: str,
    state: dict[str, Any],
    file: Path,
) -> None:
    if not _unexpired(state) or not isinstance(state.get("context"), str):
        return

    def same() -> bool:
        snapshot = _read_json_dict(file)
        return (
            snapshot.get("pid") == os.getpid()
            and state["verifier"] == snapshot.get("verifier")
            and (gateway, web)
            == (state.get("gateway"), state.get("web"))
            == _cloud_settings(os.environ)
            and _baseline(load_client_config(independent=independent))
            == state.get("baseline")
        )

    delay = 1.3
    rejected = False
    body = {
        "verifier": state["verifier"],
        "context_hash": state["context"],
        "assistant": "hermes",
        "device_name": device_name(),
    }
    while time.time() < state["until"] and same():
        # Lock only this claim and its verified save, never the approval wait.
        with store.exclusive(cfg.global_file or cfg.client_config, join=True):
            if not same():
                break
            try:
                status, result = _pair_post(
                    gateway, None if rejected else cfg.key, body
                )
            except EverosError:
                status, result = 503, {}
            data = result.get("data")
            if not isinstance(data, dict):
                if status == 200:
                    raise ValueError("Invalid sign-in response.")
                data = {}
            if (
                not rejected
                and cfg.key
                and (
                    status == 401
                    or (result.get("error") or {}).get("code") == "target_mismatch"
                )
                and credential_status(cfg, gateway) == "rejected"
            ):
                rejected = True
                continue
            if 400 <= status < 500 and status != 429:
                if same():
                    error = (result.get("error") or {}).get("code") or result.get(
                        "code"
                    )
                    _save_pair(
                        file,
                        {
                            "baseline": state["baseline"],
                            "until": time.time() + 600,
                            "failure": "key_limit"
                            if error == "key_limit"
                            else "not_authorized",
                        },
                    )
                return
            if status == 200 and data.get("status") == "joined":
                switched = (
                    data.get("switched") is True and cfg.key and not _pinned(os.environ)
                )
                reused = data.get("key_reused")
                key = cfg.key if reused else data.get("key")
                if (
                    not key
                    or (rejected and reused)
                    or (cfg.key and not reused and not switched and not rejected)
                    or (reused and data.get("key"))
                    or not same()
                ):
                    break
                if (
                    not _verify_connection(
                        gateway, data, key, device=True, cloud=True, timeout=15
                    )
                    or not same()
                ):
                    break
                if not reused:
                    saved = write_client_config(
                        cfg.client_config,
                        url=gateway,
                        key=key,
                        subject=data["subject_id"],
                        profile=cfg.profile,
                        space_id=data.get("space_id"),
                        authorized=True,
                        expected=cfg.profile_snapshot,
                        global_file=cfg.global_file,
                        independent=bool(
                            (switched and not rejected) or cfg.independent
                        ),
                        recover=rejected,
                    )
                    if rejected and saved != cfg.profile:
                        _save_pair(
                            file,
                            {
                                "baseline": _baseline(
                                    load_client_config(independent=independent)
                                ),
                                "until": time.time() + 600,
                                "failure": "select",
                            },
                        )
                        return
                break
            if data.get("status") in ("pending_approval", "confirming"):
                raw_expiry = data.get("expires_at")
                if not isinstance(raw_expiry, str):
                    raise ValueError("Missing sign-in expiry.")
                parsed = datetime.fromisoformat(raw_expiry.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    raise ValueError("Missing sign-in expiry timezone.")
                expiry = parsed.timestamp()
                if state["until"] != expiry and same():
                    state["until"] = expiry
                    _save_pair(file, state)
                delay = min(delay * 1.5, 60)
            elif status != 200:
                delay = min(delay * 2, 30)
        time.sleep(delay)


def _device_receipt(key: str, code: str) -> str:
    return hmac.digest(key.encode(), code.encode(), "sha256").hex()


_REJECTED_KEY = (
    "EverOS: your saved key was rejected. Nothing was redeemed. Reconnect with a "
    "fresh personal connection code for the original identity, then retry the invitation. "
    "Use a separate connection to change identities."
)

_PENDING_APPROVAL = (
    "EverOS: waiting for admin approval. Your existing request is still pending. "
    "This code was not redeemed."
)
_BOOTSTRAP_CHOICE = (
    "EverOS: this invitation may change your current identity. Nothing was redeemed. "
    + ADD_HERE
)


def _check_saved_identity(cfg: ClientConfig, target: str, timeout: float) -> str | None:
    subject = cfg.subject
    if not subject:
        try:
            status, data = _http_json(
                "GET",
                f"{target}/api/v3/me",
                headers={"authorization": "Bearer " + cfg.key},
                timeout=timeout,
                identity_headers={},
            )
            if (
                status == 403
                and data.get("error", {}).get("code") == "pending_approval"
            ):
                return _PENDING_APPROVAL
            if status == 401:
                return _REJECTED_KEY
            if status == 200:
                if (data.get("data") or {}).get("management"):
                    return OWNER_HINT
                subject = data.get("data", {}).get("subject", {}).get("id")
        except (EverosError, AttributeError, ValueError, OSError):
            subject = None
    if not subject:
        return "EverOS: unable to verify your current identity. Nothing was redeemed. Check the connection and retry."
    if subject == "default":
        return _BOOTSTRAP_CHOICE
    return None


def _offer_switch(
    cfg: ClientConfig, target: str, code: str, env: dict[str, str]
) -> dict[str, Any]:
    """Get the user's decision locally, before sending anything to the new service."""
    if (
        not cfg.url
        or not target
        or normalize_url(target) != target
        or any(
            len(value) > 2048 or not value.isprintable() or includes_credential(value)
            for value in (cfg.url, target)
        )
        or len(code) > 16384
    ):
        return {
            "ok": False,
            "message": "Check the service address and use one original invitation.",
        }
    fresh = load_client_config(env, independent=True)
    if fresh.profile_error or _baseline(load_client_config(env)) != _baseline(cfg):
        return {
            "ok": False,
            "message": "The connection changed. Check the current identity and try again.",
        }
    if any((_pair_state(c) or {}).get("connection") == "pending" for c in (cfg, fresh)):
        return {
            "ok": False,
            "message": "A connection request is already open. Finish it or cancel it before trying again.",
        }
    return _request_review(fresh, target, code, "", env, switching=cfg.url)


def _request_review(
    cfg: ClientConfig,
    target: str,
    code: str,
    secret: str,
    env: dict[str, str],
    *,
    switching: str | None = None,
    member: dict[str, Any] | None = None,
    choose: bool = False,
) -> dict[str, Any]:
    """Send the invitation over a private pipe. It never enters process arguments."""
    args = [sys.executable, str(Path(__file__).with_name("join_review.py"))]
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
            json.dump(
                dict(
                    code=code,
                    invitation=_hash(secret),
                    target=target,
                    switching=switching,
                    member=member,
                    choose=choose,
                    endpoints=_cloud_settings(env),
                    independent=cfg.independent,
                    baseline=_baseline(cfg),
                ),
                worker.stdin,
            )
        with worker.stdout:
            # JSON escapes non-ASCII characters in both displayed service URLs.
            message = worker.stdout.readline(65536).strip()
        if message:
            response = json.loads(message)
            if isinstance(response, str):
                return {"ok": True, "pending": True, "message": response}
            if isinstance(response, dict) and isinstance(response.get("ok"), bool):
                return response
    except (ValueError, OSError):
        pass
    return {
        "ok": False,
        "message": "EverOS: could not open the invitation. Check the service and the invitation, or join manually in EverOS.",
    }


def _membership_preview(cfg: ClientConfig, code: str) -> dict[str, Any]:
    """Read the authenticated invitation before deciding which UI to use."""
    unavailable = {
        "ok": False,
        "message": "Could not preview the invitation. Nothing was submitted.",
    }
    if not cfg.url or not cfg.key:
        return unavailable
    try:
        status, reply = _http_json(
            "POST",
            cfg.url + "/api/v3/collab/invites/preview",
            headers={"authorization": f"Bearer {cfg.key}"},
            body={"code": code},
            identity_headers={},
            timeout=8,
        )
    except (EverosError, OSError, ValueError):
        return unavailable
    if status in (404, 405):
        return {"legacy": True}
    data = reply.get("data") if isinstance(reply, dict) else None
    if status != 200 or not isinstance(data, dict):
        return unavailable
    state = data.get("status", "available")
    if state == "joined":
        return {"ok": True, "message": "Already joined. Your connection is unchanged."}
    if state == "pending_approval":
        return {
            "ok": True,
            "pending": True,
            "message": "Waiting for approval. No new request was submitted.",
        }
    if state != "available" or not isinstance(data.get("require_approval"), bool):
        return unavailable
    approval = data["require_approval"]
    if data.get("project_name") is None and data.get("project_id") is None:
        return {"project": None, "approval": approval}
    project = summary.display_name(
        {"name": data.get("project_name")},
        lambda value: includes_credential(value) or cfg.key in value,
    )
    if (
        not project
        or not isinstance(data.get("project_id"), str)
        or not data["project_id"]
    ):
        return unavailable
    return {"project": project, "id": data["project_id"], "approval": approval}


def redeem_invite(
    *,
    raw_code: str,
    review: bool = False,
    offer_switch: bool = False,
    confirm_project: Callable[[str, str, str, bool], bool] | None = None,
    decision: dict[str, Any] | None = None,
    url: str | None = None,
    name: str | None = None,
    email: str | None = None,
    force: bool = False,
    config: ClientConfig | None = None,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_S,
) -> dict[str, Any]:
    e = env if env is not None else os.environ
    cfg = config or load_client_config(e)
    # Only the host's primary interactive session may offer a choice.
    # Tool arguments never decide whether to switch.
    interactive = (
        offer_switch and review and not cfg.independent and not force and not _pinned(e)
    )
    if raw_code.strip() == "connections":
        if not interactive or cfg.profile_error or pairing_status(cfg):
            return {
                "ok": False,
                "message": "Finish any pending request or check your current connection first. Nothing changed.",
            }
        return _request_review(cfg, "", "", "", e, choose=True)
    if cfg.profile_error or (cfg.needs_approval and not interactive):
        return {"ok": False, "message": onboarding(cfg)}
    if (e.get("EVEROS_KEY") or "").strip():
        return {
            "ok": False,
            "message": "EVEROS_KEY overrides your saved connections. Unset it before joining. Nothing changed.",
        }
    endpoints = _cloud_settings(e)
    try:
        request = service.resolve_access(
            raw_code,
            endpoints,
            current=cfg.url,
            explicit=url,
            pinned=e.get("EVEROS_URL"),
            normalize_url=normalize_url,
        )
    except service.InvitationError as error:
        return {"ok": False, "message": str(error)}
    if raw_code.strip() == "connect" and cfg.connected:
        verified: dict[str, Any] = {}
        status = credential_status(cfg, cfg.url, timeout, verified=verified)
        if status == "verified":
            return {
                "ok": True,
                "message": _after_join(
                    cfg.url, cfg.key, verified, summary.use_chinese(cfg.lang, e)
                ),
            }
        if status != "rejected":
            return {
                "ok": False,
                "message": {
                    "pending_approval": _PENDING_APPROVAL,
                    "management": OWNER_HINT,
                }.get(
                    status,
                    "Check the service address and VPN before retrying. Your connection is unchanged.",
                ),
            }
    if interactive and cfg.url and request.target and cfg.url != request.target:
        return _offer_switch(cfg, request.target, request.code, e)
    if cfg.needs_approval:
        return {"ok": False, "message": onboarding(cfg)}
    if isinstance(request, service.BrowserLogin):
        if request.sign_in:
            can_pair, hint = service.connection_entry(cfg.url, *endpoints)
            if not can_pair:
                return {"ok": False, "message": hint}
        return _begin_pair(request.code, cfg, e)

    target_url, code, access, invite, source = request
    if review and access.project_claim:
        if not invite:
            return {"ok": False, "message": "Use the original project invitation link."}
        return _begin_pair(invite, cfg, e)
    if review and access.accepts_form and not force:
        secret = source.get("s") or code
        if not isinstance(secret, str):
            return {"ok": False, "message": "EverOS: invalid invitation."}
        if not cfg.key:
            return _request_review(cfg, target_url, code, secret, e)
        if cfg.url != target_url:
            return {
                "ok": False,
                "message": "Different service. No invitation was submitted.",
            }
        identity: dict[str, Any] = {}
        if cfg.subject == "default":
            if interactive:
                return _offer_switch(cfg, target_url, code, e)
            return {"ok": False, "message": _BOOTSTRAP_CHOICE}
        status = credential_status(cfg, target_url, timeout, verified=identity)
        if status != "verified":
            return {
                "ok": False,
                "message": {
                    "pending_approval": _PENDING_APPROVAL,
                    "management": OWNER_HINT,
                    "rejected": _REJECTED_KEY,
                }.get(
                    status, "Could not verify this identity. Nothing was submitted."
                ),
            }
        if identity["subject"]["id"] == "default":
            if interactive:
                return _offer_switch(cfg, target_url, code, e)
            return {"ok": False, "message": _BOOTSTRAP_CHOICE}
        member = (
            summary.display_name(
                identity["subject"],
                lambda value: includes_credential(value) or cfg.key in value,
            )
            or "Current account"
        )
        preview = _membership_preview(cfg, code)
        if "ok" in preview:
            return preview
        if not preview.get("project"):
            return _request_review(
                cfg,
                target_url,
                code,
                secret,
                e,
                member={"account": member, **preview},
            )
        if (
            confirm_project is None
            or not target_url.isprintable()
            or includes_credential(target_url)
            or cfg.key in target_url
            or confirm_project(
                target_url, member, preview["project"], preview["approval"]
            )
            is not True
        ):
            return {
                "ok": False,
                "message": "No confirmation in this Hermes session. Nothing was submitted.",
            }
        current_identity: dict[str, Any] = {}
        if (
            credential_status(cfg, target_url, timeout, verified=current_identity)
            != "verified"
            or current_identity["subject"]["id"] != identity["subject"]["id"]
            or current_identity.get("space_id") != identity.get("space_id")
            or _membership_preview(cfg, code) != preview
        ):
            return {
                "ok": False,
                "message": "Account or invitation changed. Nothing was submitted.",
            }
        # Ignore model-supplied form fields when using an existing identity.
        decision = {}

    def redeem() -> dict[str, Any]:
        return _redeem_code(
            cfg,
            target_url,
            code,
            access,
            invite,
            force,
            name,
            email,
            cwd,
            e,
            timeout,
            decision,
        )

    try:
        with store.exclusive(cfg.global_file or cfg.client_config, join=True):
            current = load_client_config(e, independent=cfg.independent)
            if current.needs_approval or current.profile_error:
                return {"ok": False, "message": onboarding(current)}
            if (
                current.client_config != cfg.client_config
                or current.profile_snapshot != cfg.profile_snapshot
                or current.key != cfg.key
                or current.url != cfg.url
                or current.profile != cfg.profile
            ):
                return {
                    "ok": False,
                    "message": "EverOS: your connection changed. Nothing was redeemed. Check everos status and retry.",
                }
            result = redeem()
        if result.pop("_choose_identity", False) and interactive:
            return _offer_switch(cfg, target_url, code, e)
        return result
    except (ValueError, OSError):
        return {
            "ok": False,
            "message": "EverOS: could not finish connecting. Check everos status before retrying.",
        }


def _redeem_code(
    cfg: ClientConfig,
    target_url: str,
    code: str,
    access: service.Access,
    invite: str | None,
    force: bool,
    name: str | None,
    email: str | None,
    cwd: str | None,
    e: dict[str, str],
    timeout: float,
    decision: dict[str, Any] | None,
) -> dict[str, Any]:
    device = access.device
    _, profiles = read_profiles(cfg.client_config)
    saved_profile = profiles.get(cfg.profile) or {}
    saved_url = normalize_url(saved_profile.get("url"))
    if saved_url and saved_profile.get("key") and saved_url != target_url and not force:
        return {
            "ok": False,
            "message": (
                f"EverOS: already connected to {saved_url}. This invitation is for {target_url}. Refusing to overwrite silently. "
                + ADD_HERE
            ),
        }

    if access.accepts_form and cfg.key and normalize_url(cfg.url) == target_url:
        problem = _check_saved_identity(cfg, target_url, timeout)
        if problem:
            return {
                "ok": False,
                "message": problem,
                "_choose_identity": problem == _BOOTSTRAP_CHOICE,
            }
    saved_device = (
        device
        and cfg.key
        and cfg.key == saved_profile.get("key")
        and saved_url == target_url
    )
    verified: dict[str, Any] = {}
    zh = summary.use_chinese(cfg.lang, e)
    if saved_device and saved_profile.get("device_receipt") == _device_receipt(
        cfg.key, code
    ):
        existing = {
            "subject_id": cfg.subject,
            "space_id": cfg.space_id,
            "kind": "device",
            "status": "joined",
            "key_reused": True,
        }
        if not _verify_connection(
            target_url,
            existing,
            cfg.key,
            device=True,
            cloud=access.browser_login,
            timeout=timeout,
            verified=verified,
        ):
            return {
                "ok": False,
                "message": "EverOS: could not verify the saved connection. No credentials were changed.",
            }
        return {
            "ok": True,
            "data": existing,
            "message": _after_join(target_url, cfg.key, verified, zh),
        }
    body: dict[str, Any] = {"code": code}
    if not access.project_claim:
        body["device_name"] = device_name()
    if decision is not None:
        if decision.get("display_name"):
            body["display_name"] = decision["display_name"]
        if decision.get("outside_projects") is True:
            body["outside_projects"] = True
        if decision.get("use_all_writable_projects") is True:
            body["use_all_writable_projects"] = True
    elif access.accepts_form:
        display_name = (name or "").strip() or git_user_name(cwd)
        resolved_email = (email or "").strip() or git_user_email(cwd)
        if display_name:
            body["display_name"] = display_name
        if resolved_email:
            body["email"] = resolved_email

    headers: dict[str, str] = {}
    sent_auth = False
    if (
        cfg.url
        and cfg.key
        and (device or cfg.subject != "default")
        and normalize_url(cfg.url) == target_url
    ):
        headers["authorization"] = f"Bearer {cfg.key}"
        sent_auth = True

    if access.project_claim and not sent_auth:
        if invite:
            return _begin_pair(invite, cfg, e)
        return {
            "ok": False,
            "message": "EverOS: connect to the invited identity first, or open the project invitation in your browser.",
        }
    route = access.route
    endpoint = f"{target_url}/api/v3/{route}"
    recover = False
    try:
        status, payload = _http_json(
            "POST", endpoint, headers=headers, body=body, timeout=timeout
        )
        mismatch = (
            access.browser_login
            and device
            and isinstance(payload, dict)
            and isinstance(payload.get("error"), dict)
            and payload["error"].get("code") == "target_mismatch"
        )
        if sent_auth and (
            status == 401
            or (mismatch and credential_status(cfg, target_url, timeout) == "rejected")
        ):
            if access.project_claim and invite:
                return _begin_pair(invite, cfg, e)
            recover = device
            if not device and not force:
                return {"ok": False, "message": _REJECTED_KEY}
            sent_auth = False
            # Saved key on the same engine was rejected/revoked; retry the explicit
            # admin-issued invite code anonymously once to recover automatically.
            status, payload = _http_json(
                "POST", endpoint, headers={}, body=body, timeout=timeout
            )
    except EverosError as err:
        return {"ok": False, "message": f"EverOS: {err}"}

    if status < 200 or status >= 300:
        err_obj = payload.get("error") if isinstance(payload, dict) else None
        if (
            device
            and sent_auth
            and status == 403
            and isinstance(err_obj, dict)
            and err_obj.get("message") == "this connect code belongs to another person"
        ):
            return {
                "ok": False,
                "_choose_identity": True,
                "message": f"This connection code belongs to another person on {target_url}. Your current identity is unchanged. Only if this is your other identity, type /everos:profile add here followed by its code.",
            }
        if isinstance(err_obj, dict) and err_obj.get("code") == "key_limit":
            return {
                "ok": False,
                "message": "Key limit reached. Reuse an existing connection with /everos:profile list, or remove an unused key in EverOS.",
            }
        if (
            sent_auth
            and access.browser_login
            and device
            and isinstance(err_obj, dict)
            and err_obj.get("code") == "target_mismatch"
        ):
            return {
                "ok": False,
                "_choose_identity": True,
                "message": (
                    "EverOS: the saved connection is unavailable or belongs to another "
                    "identity or service. Your original connection was kept. "
                    + ADD_HERE
                ),
            }
        if (
            sent_auth
            and access.browser_login
            and device
            and isinstance(err_obj, dict)
            and err_obj.get("code") == "code_invalid"
        ):
            return {
                "ok": False,
                "message": "EverOS: this code is no longer valid. Your saved connection was not changed.",
            }
        if (
            status == 403
            and sent_auth
            and isinstance(err_obj, dict)
            and err_obj.get("code") == "pending_approval"
        ):
            return {
                "ok": False,
                "message": _PENDING_APPROVAL,
            }
        if (
            invite
            and sent_auth
            and isinstance(err_obj, dict)
            and err_obj.get("code") == "target_mismatch"
        ):
            return _begin_pair(invite, cfg, e)
        if (
            not access.browser_login
            and sent_auth
            and status == 403
            and isinstance(err_obj, dict)
            and str(err_obj.get("message", "")).startswith(
                "invalid, used, revoked or expired"
            )
            and cfg.key
        ):
            # A subject-less legacy profile can explain the rejection, but
            # cannot prove that this particular invitation was accepted.
            try:
                current = Everos2Client(target_url, cfg.key).identity()
                who = current.get("subject", {}).get("id")
            except (EverosError, AttributeError, TypeError):
                who = None
            if (
                who
                and (not cfg.subject or who == cfg.subject)
                and (not cfg.space_id or current.get("space_id") == cfg.space_id)
            ):
                return {
                    "ok": False,
                    "message": "EverOS: this identity is still connected, but the code was not accepted. Check project access or request a fresh code.",
                }
        if not access.browser_login and status == 403 and not sent_auth:
            return {
                "ok": False,
                "message": "Invitation unavailable. Already joined in a browser? Open Agent tools there and request a personal connection code. Otherwise request a new invitation.",
            }
        msg = (
            err_obj.get("message")
            if isinstance(err_obj, dict) and err_obj.get("message")
            else f"HTTP {status}"
        )
        if (
            not isinstance(msg, str)
            or includes_credential(msg)
            or code in msg
            or (cfg.key and cfg.key in msg)
        ):
            msg = f"HTTP {status}"
        return {
            "ok": False,
            "message": f"EverOS: invite refused by {target_url}: {msg}.",
        }

    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return {
            "ok": False,
            "message": f"EverOS: unexpected redeem response from {target_url}; credentials were not saved. Generate a fresh code and retry.",
        }
    key_reused = bool(data.get("key_reused"))
    secret_key = data.get("key")
    if not key_reused and not (isinstance(secret_key, str) and secret_key):
        return {
            "ok": False,
            "message": f"EverOS: unexpected redeem response from {target_url}; credentials were not saved. Generate a fresh code and retry.",
        }
    # Pending OSS invitations have a disabled key until administrator approval.
    if not access.valid_reply(sent_auth, key_reused):
        return {
            "ok": False,
            "message": "EverOS: unexpected credential change. Existing credentials were kept.",
        }
    state = data.get("status")
    if state in ("denied", "rejected"):
        return {
            "ok": False,
            "message": "EverOS: the project request was denied. Your existing connection is unchanged.",
        }
    if state == "confirming" and access.project_claim:
        return {
            "ok": True,
            "pending": True,
            "data": {"status": state, "project_id": data.get("project_id")},
            "message": "EverOS: the project is still confirming membership. Access is not ready. Check the invitation again shortly.",
        }
    if state not in ("joined", "pending_approval") and (
        access.browser_login or device or state is not None
    ):
        return {
            "ok": False,
            "message": "EverOS: unrecognized invitation status. Check access before retrying.",
        }
    verify = access.requires_proof(data)
    if verify and not _verify_connection(
        target_url,
        data,
        cfg.key if key_reused else secret_key,
        **access.proof_options(data),
        timeout=timeout,
        verified=verified,
    ):
        return {
            "ok": False,
            "message": "EverOS: could not verify the identity and service. Credentials were not saved.",
        }
    refresh = (
        key_reused
        and saved_device
        and cfg.client_config == cfg.global_file
        and not (e.get("EVEROS_KEY") or "").strip()
        and saved_profile.get("url") == target_url
        and saved_profile.get("subject") in (None, data.get("subject_id"))
        and saved_profile.get("space_id") in (None, data.get("space_id"))
    )
    saved_name = None
    if refresh:
        secret_key = cfg.key
    if (not key_reused or refresh) and isinstance(secret_key, str) and secret_key:
        try:
            saved_name = write_client_config(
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
                device_receipt=_device_receipt(secret_key, code) if device else None,
                recover=recover,
                env=e,
            )
        except Exception as err:
            return {
                "ok": False,
                "message": (
                    f"EverOS: code redeemed, but could not write {cfg.client_config}: {err}. "
                    "Credentials were not saved — fix directory permissions, generate a fresh code, and retry."
                ),
            }

    if recover and saved_name and saved_name != cfg.profile:
        return {"ok": False, "message": SELECTION}
    is_device = data.get("kind") == "device"
    has_project = bool(data.get("project_id"))
    env_note = (
        " Note: EVEROS_URL/EVEROS_KEY in your environment overrides client.json until unset."
        if (e.get("EVEROS_URL") or e.get("EVEROS_KEY"))
        else ""
    )
    if data.get("status") == "pending_approval":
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
            "data": {
                "subject_id": data.get("subject_id"),
                "project_id": data.get("project_id"),
                "status": "pending_approval",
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
    saved_note = ""
    if saved_name and (
        cfg.independent or (saved_name != cfg.profile and saved_profile)
    ):
        saved_note = (
            f" 仅此助手使用。若要设为默认连接，请输入 /everos:profile default {saved_name}"
            if zh
            else f" Only this assistant changed. To share this connection, type /everos:profile default {saved_name}."
        )
    headline = _after_join(
        target_url, cfg.key if key_reused else secret_key, verified, zh, data
    )
    return {
        "ok": True,
        "data": {
            "subject_id": data.get("subject_id"),
            "project_id": data.get("project_id"),
            "status": data.get("status") or "joined",
            "access": data.get("access"),
            "key_reused": key_reused,
            "kind": data.get("kind") or ("device" if is_device else "named"),
        },
        "message": headline + saved_note + env_note,
    }


class Everos2Client:
    """Thin stdlib HTTP client for EverOS 2.0 REST + `/mcp` endpoints."""

    def __init__(self, url: str, key: str) -> None:
        self.url = url.rstrip("/")
        self.key = key
        self._rpc_seq = 1

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        out = {"authorization": f"Bearer {self.key}"}
        if extra:
            out.update(extra)
        return out

    def _api(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        timeout: float = DEFAULT_TIMEOUT_S,
        identity_headers: dict[str, str] | None = None,
        require_data: bool = False,
    ) -> Any:
        if body and includes_credential(body):
            raise EverosError(
                "Remove credentials from the input.",
                status=400,
                code="CREDENTIAL_IN_INPUT",
            )
        headers = self._headers(
            {"X-Source": "hook"} if path == "/memories/search" else None
        )
        if method == "GET" and path == "/me/assistant-scope":
            headers["X-EverOS-Recording-Check"] = "1"
        status, payload = _http_json(
            method,
            f"{self.url}/api/v3{path}",
            headers=headers,
            body=body,
            timeout=timeout,
            identity_headers=identity_headers,
        )
        if status < 200 or status >= 300:
            err = payload.get("error") if isinstance(payload, dict) else None
            msg = (
                err.get("message")
                if isinstance(err, dict) and err.get("message")
                else f"HTTP {status}"
            )
            code = (
                err.get("code")
                if isinstance(err, dict) and err.get("code")
                else f"HTTP_{status}"
            )
            raise EverosError(str(msg), status=status, code=str(code))
        if require_data and (
            status != 200
            or not isinstance(payload, dict)
            or "data" not in payload
            or payload.get("error") is not None
        ):
            raise EverosError("Invalid EverOS response data")
        if isinstance(payload, dict) and "data" in payload:
            return payload["data"]
        return payload

    def web_login(self, code: str) -> str:
        """A host command, never a model tool. Do not forward user-supplied URLs."""
        gateway, web = _cloud_settings(os.environ)
        if self.url == gateway:
            return web if web and not code else "Use the EverOS website to sign in."
        scheme, host, _ = _origin(self.url)
        local = host in ("localhost", "127.0.0.1", "::1")
        if scheme != "https" and not local:
            return "Use the service's HTTPS address for browser sign-in."
        if not code:
            note = " (this computer only)" if local else ""
            return f"Open EverOS{note}\n{self.url}/#web-login/hermes"
        if not re.fullmatch(r"[0-9]{6}", code):
            return "Use /everos:web with the six digits from your own browser."
        try:
            approved = self._api("POST", "/web-login/approve", body={"code": code})
        except EverosError:
            return "Could not confirm. Check the workspace and start again in your browser."
        if isinstance(approved, dict) and approved.get("approved") is True:
            return "Confirmed. Check your identity in the browser and choose Continue."
        return "This engine does not support browser sign-in."

    def identity(self) -> dict[str, Any]:
        headers: dict[str, str] = {}
        data = self._api(
            "GET", "/me", timeout=SHORT_TIMEOUT_S, identity_headers=headers
        )
        return {**data, "space_id": headers.get("space") or None}

    def workspace(
        self, method: str, route: str, body: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        return self._api(method, route, body=body, identity_headers={})

    def me(self, *, timeout: float = SHORT_TIMEOUT_S) -> dict[str, Any]:
        res = self._api("GET", "/me", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def assistant_scope(self, *, timeout: float = SHORT_TIMEOUT_S) -> dict[str, Any]:
        """Older servers cannot prove consent to processing non-project sessions."""
        try:
            data = self._api(
                "GET", "/me/assistant-scope", timeout=timeout, identity_headers={}
            )
        except EverosError as error:
            if error.status != 404:
                raise
            return {"outside_projects": False, "project_ids": None}
        if isinstance(data, dict) and isinstance(data.get("outside_projects"), bool):
            ids = data.get("project_ids")
            if "project_ids" in data and (
                ids is None
                or isinstance(ids, list)
                and all(isinstance(i, str) and i for i in ids)
            ):
                return data
        raise EverosError("Could not verify automatic memory settings")

    def resolve_automatic_project(
        self, session: str, anchors: list[str], visible: set[str], timeout: float
    ) -> tuple[str | None, list[str] | None]:
        """Only a new, unmatched session needs to check its original anchors."""
        try:
            existing = self.get_session(session, timeout=timeout)
        except EverosError as error:
            if error.status != 404:
                raise
        else:
            return existing["project_id"], None
        if not anchors:
            raise EverosError("The current folder is unknown")
        # Include read-only projects. They must never fall through to personal memory.
        matches: dict[str, set[str]] = {a: set() for a in anchors}
        for pid in visible:
            project = self._api(
                "GET", "/projects/" + urllib.parse.quote(pid, safe=""), timeout=timeout
            )
            if project.get("id") != pid or not isinstance(project.get("anchors"), list):
                raise EverosError("Could not verify the project's anchors")
            for anchor in project["anchors"]:
                kind, value = anchor["kind"], anchor["value"]
                if kind == "git_remote":
                    # The engine also returns the already normalized host/path form.
                    value = normalize_git_remote(value) or value
                elif kind == "path":
                    value = value.rstrip("/\\") or value[:1]
                match = matches.get(f"{kind}={value}")
                if match is not None:
                    match.add(pid)
        for ids in matches.values():
            if ids:
                if len(ids) != 1:
                    raise EverosError("Ambiguous project anchors")
                return next(iter(ids)), None
        return None, [hashlib.sha256(a.encode("utf-8")).hexdigest() for a in anchors]

    def recording_check(
        self, *, anchor_hashes: list[str], timeout: float
    ) -> Literal["paused", "upgrade", "unverified"] | None:
        """Never send the directory or repository URL to check revoked access."""
        if not valid_anchor_hashes(anchor_hashes):
            raise EverosError("Could not verify the original project anchors")
        try:
            data = self._api(
                "POST",
                "/me/recording-check",
                body={"anchor_hashes": anchor_hashes},
                timeout=timeout,
                identity_headers={},
                require_data=True,
            )
        except EverosError as error:
            return "upgrade" if error.status == 404 else "unverified"
        return recording_pause(data)

    def status(self, *, timeout: float = SHORT_TIMEOUT_S) -> dict[str, Any]:
        res = self._api("GET", "/status", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def get_session(
        self, session_id: str, *, timeout: float = SHORT_TIMEOUT_S
    ) -> dict[str, Any]:
        sid = session_id_for(session_id)
        res = self._api(
            "GET",
            f"/sessions/{urllib.parse.quote(sid, safe='')}",
            timeout=timeout,
        )
        return res if isinstance(res, dict) else {}

    def get_session_messages(
        self, session_id: str, *, from_seq: int = 1, timeout: float = SHORT_TIMEOUT_S
    ) -> dict[str, Any]:
        sid = session_id_for(session_id)
        res = self._api(
            "GET",
            f"/sessions/{urllib.parse.quote(sid, safe='')}/messages?from={from_seq}&limit=1000",
            timeout=timeout,
        )
        if not isinstance(res, dict) or not isinstance(res.get("turns"), list):
            raise EverosError(
                "The engine did not return this session's original messages."
            )
        return res

    def open_session(
        self,
        *,
        session_id: str,
        anchors: list[str] | None = None,
        project_id: str | None = None,
        mode: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "id": session_id_for(session_id),
            "agent": {"name": AGENT_NAME},
        }
        if anchors is not None:
            body["anchors"] = anchors
        if project_id:
            body["project_id"] = project_id
        if mode:
            body["mode"] = mode
        res = self._api("POST", "/sessions", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def search(
        self,
        *,
        query: str,
        top_k: int = 100,
        tier: str = "medium",
        track: str = "work",
        caller_session_id: str | None = None,
        project_id: str | None = None,
        types: list[str] | None = None,
        budget_max_ms: int | None = None,
        timeout: float = RECALL_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "query": query,
            "top_k": top_k,
            "track": track,
            "tier": tier,
        }
        if caller_session_id:
            body["caller_session_id"] = session_id_for(caller_session_id)
        if project_id:
            body["project_id"] = project_id
        if types:
            body["types"] = list(types)
        if isinstance(budget_max_ms, int) and budget_max_ms >= 1:
            body["budget"] = {"max_ms": min(60000, budget_max_ms)}
        res = self._api("POST", "/memories/search", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def get_profile(self, *, timeout: float = SHORT_TIMEOUT_S) -> Any:
        deadline = time.monotonic() + timeout
        lines: list[str] = []
        cursor: str | None = None
        for _ in range(20):
            params: dict[str, str] = {
                "type": "profile_item",
                "scope_kind": "subject",
                "limit": "200",
            }
            if cursor:
                params["cursor"] = cursor
            qs = urllib.parse.urlencode(params)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            data = self._api("GET", f"/memories?{qs}", timeout=remaining)
            if not isinstance(data, dict):
                break
            items = data.get("items")
            if isinstance(items, list):
                for m in items:
                    if not isinstance(m, dict):
                        continue
                    scope = m.get("scope")
                    if isinstance(scope, dict) and scope.get("kind") != "subject":
                        continue
                    mdata = m.get("data")
                    if (
                        isinstance(mdata, dict)
                        and mdata.get("profile_kind")
                        and mdata.get("profile_kind") != "user"
                    ):
                        continue
                    text = m.get("content")
                    if isinstance(text, str) and text.strip():
                        # This client also runs as a standalone CLI. Keep its
                        # profile projection independent of provider imports.
                        labels = {
                            "purge": "source removed",
                            "correct": "source corrected",
                        }
                        reasons = sorted(
                            {
                                "source removed"
                                if r.get("note") == "upstream_memory_forgotten"
                                else labels.get(r.get("reason"), "source changed")
                                for r in m.get("reviews") or []
                                if isinstance(r, dict)
                            }
                        )
                        notice = (
                            "[Needs review: " + "; ".join(reasons) + "]"
                            if reasons
                            else "[Due for review]"
                            if m.get("stale")
                            else ""
                        )
                        lines.append(
                            "\n".join(
                                f"{notice} {line}" for line in text.strip().splitlines()
                            )
                            if notice
                            else text.strip()
                        )
            nxt = data.get("next_cursor")
            if not isinstance(nxt, str) or not nxt or nxt == cursor:
                break
            cursor = nxt
        return {"content": "\n".join(lines)} if lines else None

    def list_memories(
        self,
        params: dict[str, Any] | None = None,
        *,
        timeout: float = SHORT_TIMEOUT_S,
    ) -> dict[str, Any]:
        qs = urllib.parse.urlencode(
            {k: str(v) for k, v in (params or {}).items() if v is not None}
        )
        suffix = f"?{qs}" if qs else ""
        res = self._api("GET", f"/memories{suffix}", timeout=timeout)
        return res if isinstance(res, dict) else {}

    def consolidate(
        self,
        *,
        since: str | None = None,
        timeout: float = SHORT_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {}
        if since:
            body["since"] = since
        res = self._api("POST", "/memories/consolidate", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def get_task(
        self, task_id: str, *, timeout: float = SHORT_TIMEOUT_S
    ) -> dict[str, Any]:
        res = self._api(
            "GET",
            f"/tasks/{urllib.parse.quote(task_id, safe='')}",
            timeout=timeout,
        )
        return res if isinstance(res, dict) else {}

    def add_messages(
        self,
        *,
        session_id: str,
        messages: list[dict[str, Any]],
        end_of_session: bool = False,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "session_id": session_id_for(session_id),
            "messages": messages,
        }
        if end_of_session:
            body["end_of_session"] = True
        res = self._api("POST", "/memories/add", body=body, timeout=timeout)
        return res if isinstance(res, dict) else {}

    def navigation(
        self, project_id: str, session_id: str, *, timeout: float
    ) -> dict[str, Any]:
        project = urllib.parse.quote(project_id, safe="")
        query = urllib.parse.urlencode({"session": session_id_for(session_id)})
        res = self._api(
            "GET", f"/collab/projects/{project}/navigation?{query}", timeout=timeout
        )
        return res if isinstance(res, dict) else {}

    def end_activity(
        self, project_id: str, session_id: str, *, timeout: float = SHORT_TIMEOUT_S
    ) -> None:
        self._api(
            "POST",
            f"/collab/projects/{urllib.parse.quote(project_id, safe='')}/activity/end",
            body={"session": session_id_for(session_id)},
            timeout=timeout,
        )

    def call_mcp_tool(
        self,
        tool_name: str,
        args: dict[str, Any] | None = None,
        *,
        cwd: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_S,
    ) -> dict[str, Any]:
        if args and includes_credential(args):
            return {
                "ok": False,
                "text": "EverOS: remove credentials from the tool input.",
            }
        extra: dict[str, str] = {}
        if cwd:
            anchors = ",".join(
                urllib.parse.quote(a, safe="") for a in resolve_anchors(cwd)
            )
            if anchors:
                extra["x-everos-anchors"] = anchors
        rpc_id = self._rpc_seq
        self._rpc_seq += 1
        try:
            status, payload = _http_json(
                "POST",
                f"{self.url}/mcp",
                headers=self._headers(extra),
                body={
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "method": "tools/call",
                    "params": {"name": tool_name, "arguments": args or {}},
                },
                timeout=timeout,
            )
        except EverosError as err:
            return {"ok": False, "text": f"EverOS: {err}"}
        if status < 200 or status >= 300:
            err = payload.get("error") if isinstance(payload, dict) else None
            msg = (
                err.get("message")
                if isinstance(err, dict) and err.get("message")
                else f"HTTP {status}"
            )
            return {"ok": False, "text": f"EverOS: {msg}"}
        if isinstance(payload, dict) and payload.get("error"):
            err = payload["error"]
            msg = err.get("message") if isinstance(err, dict) else str(err)
            return {"ok": False, "text": f"EverOS: {msg}"}
        result = payload.get("result") if isinstance(payload, dict) else {}
        if not isinstance(result, dict):
            return {"ok": True, "text": json.dumps(result, ensure_ascii=False)}
        blocks = (
            result.get("content") if isinstance(result.get("content"), list) else []
        )
        texts = [
            b["text"]
            if isinstance(b, dict) and isinstance(b.get("text"), str)
            else json.dumps(b, ensure_ascii=False)
            for b in blocks
        ]
        text = "\n".join(texts).strip() or json.dumps(result, ensure_ascii=False)
        return {"ok": not bool(result.get("isError")), "text": text}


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
        help="Invite code (evr-inv-...) or full invitation",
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
        config = load_client_config(independent=args.independent)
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


if __name__ == "__main__":
    if sys.argv[1:2] == ["--resume-pair"]:
        sys.stdin.buffer.read()
        _watch_pair("--independent" in sys.argv)
    else:
        raise SystemExit(_cli_main())
