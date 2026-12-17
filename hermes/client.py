"""Stdlib-only EverOS 2.0 HTTP client, client.json loader/writer, invite redeemer,
and workspace git anchor resolver for the Hermes Agent memory provider."""

from __future__ import annotations

import base64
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
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

if __package__:
    from . import profile_store as store
else:
    # Direct execution and runpy don't put the plugin directory on sys.path.
    _spec = importlib.util.spec_from_file_location(
        "everos_profile_store", Path(__file__).with_name("profile_store.py")
    )
    if not _spec or not _spec.loader:
        raise ImportError("Hermes profile store is missing.")
    store = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(store)

AGENT_NAME = "hermes"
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

_PRODUCTION_GATEWAY = "https://evermemos-gateway-v2.aws.evermind.ai"
_PRODUCTION_WEB = "https://everos.evermind.ai/everos2"
_CREDENTIAL = re.compile(
    r"(?:^|[^a-z0-9])[a-z2-7]{26}(?![a-z0-9])|#pair=[a-z-]+\.[a-f0-9]{64}|evr-inv-[a-z2-7]{16,}|evr-key-[a-z0-9_-]{24,}|evk_[a-z0-9_-]{8,}",
    re.I,
)
_INVITE_PREFIX = "evr-inv-"
_CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CODE_LOWER_RE = re.compile(r"evr-inv-[a-z2-7]+")
_CODE_ANY_RE = re.compile(r"evr-inv-[a-z2-7]+", re.I)
_BARE_SECRET_RE = re.compile(r"^[0-9a-f]{16,128}$", re.I)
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
    home = e.get("HOME") or str(Path.home())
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
    home = e.get("HOME") or str(Path.home())
    override = (e.get("EVEROS_PLUGIN_CONFIG") or "").strip()
    if override:
        return _expand_home(override, home)
    return Path(home) / ".config" / "everos2" / "plugin.json"


def _cloud_endpoint(value: str | None) -> str | None:
    if not isinstance(value, str) or re.search(r"[?#@\s]", value):
        return None
    url = normalize_url(value)
    if url and (
        url.startswith("https://")
        or urllib.parse.urlsplit(url).hostname in ("localhost", "127.0.0.1", "::1")
    ):
        return url
    return None


def _cloud_settings(env: dict[str, str]) -> tuple[str | None, str | None]:
    prefs = _read_json_dict(default_plugin_config_path(env))
    gateway = _cloud_endpoint(
        (env.get("EVEROS_CLOUD_URL") or "").strip()
        or prefs.get("cloud_url")
        or _PRODUCTION_GATEWAY
    )
    web = _cloud_endpoint(
        (env.get("EVEROS_CLOUD_WEB_URL") or "").strip()
        or prefs.get("cloud_web_url")
        or (_PRODUCTION_WEB if gateway == _PRODUCTION_GATEWAY else None)
    )
    return gateway, web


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
                f"\u53d1\u73b0 EverOS \u8fde\u63a5\u300c{cfg.profile}\u300d\uff08{cfg.url}\uff09\n"
                "\u590d\u7528\u8fde\u63a5\uff08\u63a8\u8350\uff09\u3000\u65e0\u9700\u91cd\u65b0\u767b\u5f55\uff0c\u64a4\u9500\u65f6\u5171\u7528\u7684\u52a9\u624b\u90fd\u4f1a\u65ad\u5f00\u3002\n"
                "\u72ec\u7acb\u8fde\u63a5\u3000\u91cd\u65b0\u6388\u6743\u540e\uff0c\u53ef\u53ea\u65ad\u5f00\u8fd9\u4e2a\u52a9\u624b\u3002\n"
                "\u540c\u4e00\u8d26\u53f7\u3001\u540c\u4e00\u7a7a\u95f4\uff0c\u4e24\u79cd\u65b9\u5f0f\u5171\u4eab\u8bb0\u5fc6\u3002\n"
                f"\u5982\u9700\u590d\u7528\uff0c\u8bf7\u672c\u4eba\u8f93\u5165\n{confirm}"
            )
        return (
            f'Saved EverOS connection "{cfg.profile}" ({cfg.url})\n'
            "Reuse (recommended) \u2014 no new sign-in. Revoking it disconnects "
            "all assistants using it.\n"
            "Connect separately \u2014 authorize again to disconnect just this assistant "
            "later.\n"
            "With the same account and space, both use the same memories.\n"
            f"To reuse, type this yourself\n{confirm}"
        )
    _, web = _cloud_settings(os.environ)
    return (
        f"Cloud: sign in at {web or 'your configured Cloud console'}, select a Memory Space "
        "and generate a connection code for Hermes. Already have a code? Use everos_join or "
        "run python client.py --stdin locally in the plugin directory. Self-hosted OSS: "
        "use the desktop app or your server's invite. Never ask for an API key."
    )


def join_instructions(cfg: ClientConfig) -> str:
    """Keep local setup instructions in the assistant's tool description."""
    prompt = onboarding(cfg)
    if not cfg.needs_approval:
        return prompt
    return (
        "Show these options in the user's language. Keep the command exact. "
        "Never confirm for the user. Only if they choose separate access, use "
        "python client.py --independent --stdin in the plugin directory.\n" + prompt
    )


def includes_credential(value: Any) -> bool:
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    return bool(_CREDENTIAL.search(text))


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
        )
        if legacy:
            data = store.load(old)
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
        if entry and not (env_profile or bound or legacy or env_key):
            digest = store.fingerprint(profile_name, entry)
            if not store.approved(cfg_path, AGENT_NAME, digest):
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
) -> None:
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
        if (
            legacy
            or independent
            or (
                authorized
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
            name = store.fresh_name(
                data["profiles"], AGENT_NAME if legacy or previous else name
            )
            data["assistants"][AGENT_NAME] = name
        elif not data["default"] or not (authorized or env_profile):
            data["default"] = name
        entry = {"url": url, "key": key, "subject": subject}
        if device_receipt:
            entry["device_receipt"] = device_receipt
        if space_id:
            entry["space_id"] = space_id
        store.update(data, name, entry)
        store.save(dest, data)
    if authorized:
        store.approve(dest, AGENT_NAME, store.fingerprint(name, entry))


def confirm_shared(cfg: ClientConfig, code: str) -> str:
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
        if status == 403 and result.get("error", {}).get("code") == "pending_approval":
            return "EverOS: waiting for admin approval. Repeat this confirmation after approval. Memory stays off."
        who = result.get("data", {}).get("subject", {}).get("id")
        if (
            status != 200
            or not who
            or (cfg.subject and who != cfg.subject)
            or (cfg.space_id and headers.get("space") != cfg.space_id)
        ):
            return "EverOS: could not verify the identity or space. Memory stays off."
        if (
            _snapshot(store.load(cfg.client_config), cfg.profile)
            != cfg.profile_snapshot
        ):
            return changed
        store.approve(cfg.client_config, AGENT_NAME, digest)
        return f"EverOS: confirmed {cfg.profile} for Hermes. Memory is available from the next message."
    except (AttributeError, EverosError, OSError, ValueError):
        return "EverOS: verification failed. Memory stays off. Check the service and retry."


def _decode_invite_payload(code: str) -> dict[str, Any] | None:
    c = (code or "").strip()
    if not c.lower().startswith(_INVITE_PREFIX):
        return None
    body = c[len(_INVITE_PREFIX) :].upper()
    pad = "=" * ((8 - len(body) % 8) % 8)
    try:
        raw = base64.b32decode(body + pad, casefold=True)
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def extract_invite_code(text: str | None) -> str | None:
    raw = (text or "").strip()
    if not raw:
        return None
    for regex in (_CODE_LOWER_RE, _CODE_ANY_RE):
        for match in regex.finditer(raw):
            candidate = match.group(0).lower()
            payload = _decode_invite_payload(candidate)
            if payload and payload.get("s"):
                return candidate
    m = _CODE_ANY_RE.search(raw)
    if m:
        return m.group(0).lower()
    if _BARE_SECRET_RE.fullmatch(raw):
        return raw
    return None


def decode_invite_engine(code: str) -> str | None:
    payload = _decode_invite_payload(code)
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


def _origin(url: str) -> tuple[str, str, int]:
    p = urllib.parse.urlsplit(url)
    scheme = p.scheme.lower()
    host = (p.hostname or "").lower()
    port = p.port if p.port is not None else (443 if scheme == "https" else 80)
    return (scheme, host, port)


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


def _verify_connection(
    target: str,
    data: dict[str, Any],
    key: str | None,
    *,
    device: bool,
    cloud: bool,
    timeout: float,
) -> bool:
    if not key or not data.get("subject_id") or (cloud and not data.get("space_id")):
        return False
    if device and (
        data.get("kind") != "device"
        or data.get("status") != "joined"
        or data.get("project_id")
    ):
        return False
    if (
        cloud
        and not device
        and (
            not data.get("project_id")
            or not data.get("key_reused")
            or data.get("key")
            or data.get("kind") == "device"
        )
    ):
        return False
    response_headers: dict[str, str] = {}
    try:
        status, result = _http_json(
            "GET",
            f"{target}/api/v3/me",
            headers={"authorization": f"Bearer {key}"},
            timeout=timeout,
            identity_headers=response_headers,
        )
    except EverosError:
        return False
    identity = result.get("data") if isinstance(result, dict) else None
    subject = identity.get("subject") if isinstance(identity, dict) else None
    return (
        status == 200
        and isinstance(subject, dict)
        and subject.get("id") == data["subject_id"]
        and (not cloud or response_headers.get("space") == data["space_id"])
    )


def _cloud_invite(
    raw: str, env: dict[str, str], current_url: str | None = None
) -> str | None:
    """Recognize trusted Cloud URLs without changing legacy code redemption."""
    if raw.strip() == "cloud":
        return "cloud"
    if re.fullmatch(r"[a-z2-7]{26}", raw.strip(), re.I):
        gateway, web = _cloud_settings(env)
        if (
            re.fullmatch(r"[a-f2-7]+", raw.strip(), re.I)
            and current_url
            and normalize_url(current_url) != gateway
        ):
            return None
        if not gateway or not web:
            raise ValueError("Incomplete Cloud configuration")
        return raw.strip().upper()
    urls = re.findall(r"""https?://[^\s<>"']+/join/[^\s<>"']+""", raw, re.I)
    if not urls:
        return None
    _, web = _cloud_settings(env)
    parsed = urllib.parse.urlsplit(re.sub(r"[),。，]+$", "", urls[0]))
    match = re.fullmatch(r"/join/([a-z2-7]{26}|evr-inv-[a-z2-7]+)", parsed.path, re.I)
    if (
        len(urls) != 1
        or not web
        or not match
        or parsed.fragment
        or parsed.query
        or parsed.username is not None
        or _origin(parsed.geturl()) != _origin(web)
    ):
        raise ValueError("Untrusted invitation")
    code = match[1]
    return code.upper() if len(code) == 26 else code.lower()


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
    state = _read_json_dict(_pair_path(cfg))
    if state.get("baseline") != _baseline(cfg) or state.get("until", 0) <= time.time():
        return None
    if state.get("verifier"):
        return {
            "connection": "pending",
            "message": "Complete browser authorization or wait for approval.",
        }
    if state.get("failure") == "key_limit":
        return {
            "connection": "key_limit",
            "message": "Review unused keys and plan limits before retrying. Do not disconnect other assistants automatically.",
        }
    if state.get("failure"):
        return {
            "connection": "not_authorized",
            "message": "Check the account and space before starting again.",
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


def _begin_pair(code: str, cfg: ClientConfig, env: dict[str, str]) -> dict[str, Any]:
    gateway, web = _cloud_settings(env)
    refused = {
        "ok": False,
        "message": "EverOS: check your Cloud site and profile. Existing credentials were kept.",
    }
    if (
        not gateway
        or not web
        or (cfg.url and cfg.url != gateway and (cfg.key or env.get("EVEROS_URL")))
    ):
        return refused
    if cfg.key and len(code) == 26:
        try:
            status, result = _pair_post(gateway, cfg.key, {"team_code": code})
        except EverosError:
            return refused
        data = result.get("data") or {}
        if (
            status == 200
            and data.get("key_reused")
            and _verify_connection(
                gateway, data, cfg.key, device=True, cloud=True, timeout=15
            )
        ):
            return {
                "ok": True,
                "message": "EverOS: already a member of this team. Verified and reused the existing connection.",
            }
        if (result.get("error") or {}).get("code") != "target_mismatch":
            return refused
    file = _pair_path(cfg)
    state = _read_json_dict(file)
    if (
        state.get("context") != _hash(code)
        or state.get("until", 0) <= time.time()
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
    independent = cfg.independent
    args = [sys.executable, str(Path(__file__).resolve()), "--resume-pair"]
    if independent:
        args.append("--independent")
    # Only a public challenge reaches the assistant. The local verifier is
    # never an argument, a log field or part of a browser redirect.
    worker = subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    state["pid"] = worker.pid
    _save_pair(file, state)
    challenge = _hash(state["verifier"])
    suffix = ".connected" if cfg.key and not _pinned(env) else ""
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

    def same() -> bool:
        snapshot = _read_json_dict(file)
        return (
            snapshot.get("pid") == os.getpid()
            and state["verifier"] == snapshot.get("verifier")
            and (gateway, web)
            == (state["gateway"], state["web"])
            == _cloud_settings(os.environ)
            and _baseline(load_client_config(independent=independent))
            == state["baseline"]
        )

    delay = 1.3
    body = {
        "verifier": state["verifier"],
        "context_hash": state["context"],
        "assistant": "hermes",
        "device_name": device_name(),
    }
    while time.time() < state["until"] and same():
        try:
            status, result = _pair_post(gateway, cfg.key, body)
        except EverosError:
            status, result = 503, {}
        data = result.get("data") or {}
        if 400 <= status < 500 and status != 429:
            if same():
                error = (result.get("error") or {}).get("code") or result.get("code")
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
                or (cfg.key and not reused and not switched)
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
                write_client_config(
                    cfg.client_config,
                    url=gateway,
                    key=key,
                    subject=data["subject_id"],
                    profile=cfg.profile,
                    space_id=data.get("space_id"),
                    authorized=True,
                    expected=cfg.profile_snapshot,
                    global_file=cfg.global_file,
                    independent=bool(switched or cfg.independent),
                )
            break
        if data.get("status") in ("pending_approval", "confirming"):
            expiry = datetime.fromisoformat(
                data["expires_at"].replace("Z", "+00:00")
            ).timestamp()
            if state["until"] != expiry and same():
                state["until"] = expiry
                _save_pair(file, state)
            delay = min(delay * 1.5, 60)
        elif status != 200:
            delay = min(delay * 2, 30)
        time.sleep(delay)
    if _read_json_dict(file).get("pid") == os.getpid():
        file.unlink(missing_ok=True)


def _device_receipt(key: str, code: str) -> str:
    return hmac.digest(key.encode(), code.encode(), "sha256").hex()


_PENDING_APPROVAL = (
    "EverOS: waiting for admin approval. Your existing request is still pending. "
    "This code was not redeemed."
)


def _check_oss_identity(cfg: ClientConfig, target: str, timeout: float) -> str | None:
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
            if status == 200:
                subject = data.get("data", {}).get("subject", {}).get("id")
        except (EverosError, AttributeError, ValueError, OSError):
            subject = None
    if not subject:
        return "EverOS: unable to verify your current identity. Nothing was redeemed. Check the connection and retry."
    if subject == "default":
        return (
            "EverOS: this invitation may change your OSS identity. Nothing was redeemed. "
            "Keep this connection or explicitly choose an independent connection (--independent)."
        )
    return None


def redeem_invite(
    *,
    raw_code: str,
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
    if cfg.needs_approval or cfg.profile_error:
        return {"ok": False, "message": onboarding(cfg)}
    try:
        invite = _cloud_invite(raw_code or "", e, cfg.url)
    except ValueError:
        return {
            "ok": False,
            "message": "EverOS: use the original invitation from the configured Cloud site.",
        }
    if invite and url and normalize_url(url) != _cloud_settings(e)[0]:
        return {"ok": False, "message": "EverOS: service addresses do not match."}
    if invite and (invite == "cloud" or len(invite) == 26):
        return _begin_pair(invite, cfg, e)
    code = invite or extract_invite_code(raw_code)
    if not code:
        return {
            "ok": False,
            "message": "EverOS: no invite code (evr-inv-...) found. Paste the invite code or the full invitation message.",
        }
    source = _decode_invite_payload(code) or {}
    embedded = decode_invite_engine(code)
    if invite and (
        source.get("k") != "project"
        or not embedded
        or embedded != _cloud_settings(e)[0]
    ):
        return {
            "ok": False,
            "message": "EverOS: project invitation does not match your Cloud service.",
        }
    explicit = normalize_url(url)
    target_url = explicit or embedded or cfg.url
    if (
        (url and not explicit)
        or (source.get("u") and not embedded)
        or (embedded and explicit and embedded != explicit)
        or (
            (e.get("EVEROS_URL") or "").strip()
            and normalize_url(e["EVEROS_URL"]) != target_url
        )
        or ((e.get("EVEROS_KEY") or "").strip() and cfg.url != target_url)
    ):
        return {
            "ok": False,
            "message": "EverOS: service addresses do not match. Existing credentials were kept.",
        }
    if not target_url:
        return {
            "ok": False,
            "message": "EverOS: this invite code does not carry an engine address; ask your admin for an invite code that includes the engine URL.",
        }
    _, profiles = read_profiles(cfg.client_config)
    saved_profile = profiles.get(cfg.profile) or {}
    saved_url = normalize_url(saved_profile.get("url"))
    if saved_url and saved_profile.get("key") and saved_url != target_url and not force:
        return {
            "ok": False,
            "message": (
                f'EverOS: profile "{cfg.profile}" in {cfg.client_config} is already connected to {saved_url}, '
                f"while this invite is for {target_url}. Refusing to overwrite silently. "
                f"Ask the user to confirm switching from {saved_url} to {target_url}; once they confirm, "
                f'back up {cfg.client_config} (for example: mv "{cfg.client_config}" "{cfg.client_config}.bak") '
                "and retry everos_join, or set EVEROS_PROFILE=<name> to keep both engines."
            ),
        }

    gateway, _ = _cloud_settings(e)
    if not gateway or (target_url == _PRODUCTION_GATEWAY and gateway != target_url):
        return {
            "ok": False,
            "message": "EverOS: check your local Cloud settings before connecting.",
        }
    cloud = gateway == target_url
    device = source.get("k") == "device"
    if not cloud and not device and cfg.key and normalize_url(cfg.url) == target_url:
        problem = _check_oss_identity(cfg, target_url, timeout)
        if problem:
            return {"ok": False, "message": problem}
    saved_device = (
        cloud
        and device
        and cfg.key
        and cfg.key == saved_profile.get("key")
        and saved_url == target_url
    )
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
            target_url, existing, cfg.key, device=True, cloud=True, timeout=timeout
        ):
            return {
                "ok": False,
                "message": "EverOS: could not verify the saved connection. No credentials were changed.",
            }
        return {
            "ok": True,
            "data": existing,
            "message": "EverOS: already connected. Verified and reused your existing credentials.",
        }
    body: dict[str, Any] = {"code": code}
    if not cloud or device:
        body["device_name"] = device_name()
    if not cloud and not device:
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

    if cloud and not device and not sent_auth:
        if invite:
            return _begin_pair(invite, cfg, e)
        return {
            "ok": False,
            "message": "EverOS: connect to the target space first, or open the project invitation in your browser.",
        }
    route = "collab/invites/redeem"
    if cloud:
        route = "connect/redeem" if device else "invites/redeem"
    endpoint = f"{target_url}/api/v3/{route}"
    try:
        status, payload = _http_json(
            "POST", endpoint, headers=headers, body=body, timeout=timeout
        )
        if not cloud and status == 401 and sent_auth:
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
            sent_auth
            and cloud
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
    if (key_reused and not sent_auth) or (cloud and sent_auth and not key_reused):
        return {
            "ok": False,
            "message": "EverOS: unexpected credential change. Existing credentials were kept.",
        }
    verify = cloud or device or data.get("kind") == "device" or data.get("space_id")
    if verify and not _verify_connection(
        target_url,
        data,
        cfg.key if key_reused else secret_key,
        cloud=cloud or bool(data.get("space_id")),
        device=device or (not cloud and data.get("kind") == "device"),
        timeout=timeout,
    ):
        return {
            "ok": False,
            "message": "EverOS: could not verify the subject or space. Credentials were not saved.",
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
    if refresh:
        secret_key = cfg.key
    if (not key_reused or refresh) and isinstance(secret_key, str) and secret_key:
        try:
            write_client_config(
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
                device_receipt=_device_receipt(secret_key, code)
                if cloud and device
                else None,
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

    who = data.get("subject_id") or ""
    account = f" as {who}" if who and not re.fullmatch(r"[0-9a-fA-F-]{24,}", who) else ""
    is_device = data.get("kind") == "device"
    has_project = bool(data.get("project_id"))
    project = data.get("project_id") or ""
    where = "the project" if re.fullmatch(r"[0-9a-fA-F-]{24,}", project) else f"project {project}"
    env_note = (
        " Note: EVEROS_URL/EVEROS_KEY in your environment overrides client.json until unset."
        if (e.get("EVEROS_URL") or e.get("EVEROS_KEY"))
        else ""
    )
    if data.get("status") == "pending_approval":
        pending_detail = (
            "Your current connection still works."
            if key_reused
            else "Memory stays off until an admin approves your request."
        )
        target = f" for {where}" if has_project else ""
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
                f"EverOS: request sent{target}. Waiting for admin approval. "
                f"{pending_detail}{env_note}"
            ),
        }
    saved_note = " Your existing credentials were reused." if key_reused else ""
    if is_device:
        headline = (
            f"EverOS: already connected to {target_url}{account}."
            if key_reused
            else f"EverOS: connected to {target_url}{account}."
        )
    elif has_project:
        headline = f"EverOS: joined {where}{account} ({data.get('access') or 'member'})."
    else:
        headline = "EverOS: joined the workspace."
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
        "message": (
            f"{headline}{saved_note} EverOS will remember new work starting with your next message.{env_note}"
            "\n\nTo pick up earlier work, ask “Preview this workspace’s last 5 days of sessions in EverOS.” "
            "Choose up to 7 days. You can review where each session goes. "
            "No history is uploaded until you confirm."
        ),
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
    ) -> Any:
        if body and includes_credential(body):
            raise EverosError(
                "Remove credentials from the input.",
                status=400,
                code="CREDENTIAL_IN_INPUT",
            )
        status, payload = _http_json(
            method,
            f"{self.url}/api/v3{path}",
            headers=self._headers(
                {"X-Source": "hook"} if path == "/memories/search" else None
            ),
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
        if isinstance(payload, dict) and "data" in payload:
            return payload["data"]
        return payload

    def web_login(self, code: str) -> str:
        """A host command, never a model tool. Do not forward user-supplied URLs."""
        gateway, web = _cloud_settings(os.environ)
        if self.url == gateway:
            return (
                web if web and not code else "Use the EverOS Cloud website to sign in."
            )
        scheme, host, _ = _origin(self.url)
        local = host in ("localhost", "127.0.0.1", "::1")
        if scheme != "https" and not local:
            return "Use the team's HTTPS address for browser sign-in."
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
            return "Confirmed. Check the account in your browser and choose Continue."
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
            data = self._api("GET", f"/memories?{qs}", timeout=timeout)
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
        _watch_pair("--independent" in sys.argv)
    else:
        raise SystemExit(_cli_main())
