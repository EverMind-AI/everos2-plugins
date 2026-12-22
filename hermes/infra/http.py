"""HTTP transport. Never follow a credential-bearing identity redirect."""

from __future__ import annotations

import http.client
import json
import urllib.error
import urllib.request
from typing import Any

from ..core.connection.addresses import _origin
from ..ports.client import DEFAULT_TIMEOUT_S, EverosError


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
