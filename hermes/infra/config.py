"""Load snapshots and commit only the chosen binding under the existing cross-process lock."""

from __future__ import annotations

import os
from collections.abc import Callable, Mapping
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..compat.legacy_profiles import migrate_single_profile
from ..core.connection.addresses import normalize_url
from ..core.connection.bindings import profile_choice, same_snapshot
from ..core.connection.identity import valid_saved_identity
from ..ports.client import (
    AGENT_NAME,
    CONSOLIDATE_CHECK_INTERVAL_MS,
    CONSOLIDATE_IDLE_LEAF_COUNT,
    CONSOLIDATE_IDLE_MS,
    CONSOLIDATE_LEAF_COUNT,
    LANG_MODES,
    MEMORY_MODES,
    RECALL_TIMEOUT_MAX_S,
    RECALL_TIMEOUT_MIN_S,
    RECALL_TIMEOUT_S,
    SEARCH_TIERS,
    SEARCH_TRACKS,
    ClientConfig,
)
from ..ports.profiles import ProfileDecision
from . import applications
from . import profile_store as store
from .pairing import pair_path
from .profile_store import _pending_snapshot as _pending_snapshot
from .profile_store import _snapshot as _snapshot
from .profile_store import approve_shared as approve_shared
from .profile_store import has_legacy_profile as has_legacy_profile
from .profile_store import profile_pool as profile_pool
from .profile_store import read_profiles as read_profiles
from .profile_store import write_client_config as write_client_config
from .receipts import _read_json_dict as _read_json_dict

profile_fingerprint = store.fingerprint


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


def commit_profile_choice(
    cfg: ClientConfig,
    pool: Mapping[str, Any],
    decision: ProfileDecision,
    *,
    active: Callable[[], bool] | None = None,
) -> bool:
    """Apply one explicit, verified choice if the review is still current."""
    if decision.action != "COMMIT" or cfg.independent:
        return False
    host = AGENT_NAME
    path = cfg.global_file or cfg.client_config
    name = decision.target
    with store.locked(path) as data:
        target = data["profiles"].get(name)
        if (
            not target
            or data != pool
            or not same_snapshot(inspect_client_config(), cfg)
            or decision
            != profile_choice(
                decision.reason,
                name,
                host=host,
                bindings=data["assistants"],
                default=data["default"],
                legacy=has_legacy_profile(path),
                verified=True,
            )
            or (active is not None and not active())
        ):
            return False
        fingerprint = store.fingerprint(name, target)
        if decision.reason == "forget":
            # Removal must not authorize the next shared identity, even for
            # an installation that has not yet written its first receipt.
            if (
                cfg.client_config == path
                and cfg.profile == name
                and not cfg.needs_approval
            ):
                store.approve(path, host, fingerprint)
            del data["profiles"][name]
        data["default"] = decision.default
        if decision.binding is None:
            data["assistants"].pop(host, None)
        else:
            data["assistants"][host] = decision.binding
        store.save(path, data)
        if decision.reason != "forget":
            store.approve(path, host, fingerprint)
    return True


def default_plugin_config_path(env: dict[str, str] | None = None) -> Path:
    e = env if env is not None else os.environ
    home = e.get("HOME") or e.get("USERPROFILE") or str(Path.home())
    override = (e.get("EVEROS_PLUGIN_CONFIG") or "").strip()
    if override:
        return _expand_home(override, home)
    return Path(home) / ".config" / "everos2" / "plugin.json"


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


def inspect_client_config(
    env: dict[str, str] | None = None, *, independent: bool = False
) -> ClientConfig:
    """Read existing bindings and evidence without writing any local state."""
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
        if (e.get("EVEROS_URL") or "").strip() and not env_url:
            raise ValueError("Invalid service URL.")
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
            cfg_path = old
        profile_name = (
            store.fresh_name(data["profiles"], AGENT_NAME)
            if independent
            else env_profile or bound or data["default"] or "default"
        )
        store.check_name(profile_name)
        snapshot = (
            store._legacy_snapshot(original, data, profile_name)
            if legacy
            else _snapshot(original, profile_name)
        )
        if not independent and (env_profile or bound or data["default"]):
            entry = data["profiles"].get(profile_name, {})
        if not env_key and not valid_saved_identity(
            entry.get("subject"), entry.get("space_id")
        ):
            entry = {}
            raise ValueError("Invalid saved identity. Check the original profile.")
        if (
            not entry
            and not (independent or env_profile or (env_url and env_key))
            and (legacy or bound or data["default"])
        ):
            raise ValueError(
                "Selected profile missing. Repair the binding before connecting."
            )
        if entry and not (env_profile or legacy or env_key or bound):
            digest = store.fingerprint(profile_name, entry)
            try:
                prior = (
                    store._receipt(cfg_path, AGENT_NAME)
                    .read_text(encoding="ascii")
                    .strip()
                )
            except FileNotFoundError:
                prior = None
            if prior is not None and prior != digest:
                pending = digest
                snapshot = _pending_snapshot(snapshot, prior)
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


def load_client_config(
    env: dict[str, str] | None = None, *, independent: bool = False
) -> ClientConfig:
    """Activate the selected local profile, keeping the legacy load contract."""
    e = env if env is not None else os.environ
    cfg = inspect_client_config(e, independent=independent)
    if (
        independent
        or not cfg.connected
        or (e.get("EVEROS_PROFILE") or "").strip()
        or (e.get("EVEROS_KEY") or "").strip()
    ):
        return cfg
    path = cfg.client_config
    try:
        data = store.load(path)
        if cfg.global_file and path != cfg.global_file:
            # A legacy application or browser review still addresses this
            # exact file and profile. Migration would strand its private proof.
            if pair_path(cfg).exists() or any(
                applications.matches_baseline(cfg, row["baseline"])
                for row in applications.read(cfg)
            ):
                return cfg
            current = store.load(cfg.global_file)
            if (
                store._legacy_snapshot(current, data, cfg.profile)
                != cfg.profile_snapshot
            ):
                raise ValueError(
                    "The connection changed before migration. Check again."
                )
            if migrate_single_profile(data, cfg.global_file, expected=current):
                return inspect_client_config(e)
            return cfg
        if _snapshot(data, cfg.profile) != cfg.profile_snapshot:
            raise ValueError("The connection changed before activation. Check again.")
        digest = store.fingerprint(cfg.profile, data["profiles"][cfg.profile])
        if store.approved(path, AGENT_NAME, digest):
            return cfg
        with store.locked(path) as current:
            if _snapshot(current, cfg.profile) != cfg.profile_snapshot:
                raise ValueError(
                    "The connection changed before activation. Check again."
                )
            if current["assistants"].get(AGENT_NAME):
                store.approve(path, AGENT_NAME, digest)
            elif not store.remember_default_locked(path, AGENT_NAME, digest, current):
                return inspect_client_config(e)
    except PermissionError:
        # A read-only existing installation remains usable if nothing changed.
        if inspect_client_config(e) == cfg:
            return cfg
        return replace(
            cfg, key=None, profile_error="Could not verify the selected connection."
        )
    except (ValueError, OSError) as exc:
        return replace(cfg, key=None, profile_error=str(exc))
    return cfg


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


class ProfileStore:
    """Only these operations are available to workflows and host tools."""

    __slots__ = ()
    load_client_config = staticmethod(load_client_config)
    inspect_client_config = staticmethod(inspect_client_config)
    profile_pool = staticmethod(profile_pool)
    profile_fingerprint = staticmethod(profile_fingerprint)
    has_legacy_profile = staticmethod(has_legacy_profile)
    read_profiles = staticmethod(read_profiles)
    approve_shared = staticmethod(approve_shared)
    commit_profile_choice = staticmethod(commit_profile_choice)
    write_client_config = staticmethod(write_client_config)
