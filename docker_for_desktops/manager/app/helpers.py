"""Helper functions shared by the session manager's API and UI routes."""

from __future__ import annotations

import asyncio
import logging
import os
import posixpath
import re
import socket
from typing import Any
from urllib.parse import quote
from pathlib import Path

from fastapi import HTTPException, Request

from . import auth
from .config import Config
from .docker_ctl import DockerControl, SESSION_HOME
from .service import SessionNotFound
from .store import Session

log = logging.getLogger("manager")

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
)

CONFIG = Config.load()
NOVNC_ROOT = Path(os.environ.get("NOVNC_ROOT", "/usr/share/novnc"))
DOCKER_NETWORK = os.environ.get("SESSION_NETWORK", "webdesktop_internal")


def principal_of(request: Request) -> Any:
    return auth.require_http(request)


def base_url(request: Request) -> str:
    configured = CONFIG.get("manager.public_base_url", "")
    if configured:
        return configured.rstrip("/")
    return str(request.base_url).rstrip("/")


def url_for(request: Request, session_id: str) -> str:
    return f"{base_url(request)}/s/{session_id}/"


_OVERLOAD_REASONS = {
    "max_sessions",
    "insufficient_free_memory",
    "insufficient_memory_headroom",
    "insufficient_disk",
    "host_overloaded",
    "queue_full",
    "queue_timeout",
}


def _session_or_404(service: Any, session_id: str, principal: Any) -> Session:
    try:
        session = service.get(session_id)
    except SessionNotFound:
        raise HTTPException(status_code=404, detail="session not found")
    auth.require_session_access(principal, session)
    return session


def _session_endpoint(session: Session, docker: DockerControl) -> tuple[str, int]:
    """Resolve where the manager should connect to reach a session's RFB port.

    The port is published only on the internal Docker network, so the manager
    uses the compose network alias, never a host port.
    """
    host = f"{session.container_name}.{DOCKER_NETWORK}"
    try:
        socket.getaddrinfo(host, None)
    except OSError:
        host = session.container_name
    return host, session.vnc_port


def _valid_resolution(value: str) -> bool:
    """Accept anything Xvfb can actually drive.

    Multiples of 8 only: 800x600 and 1366x768 are multiples of 8 and are
    perfectly reasonable, while requiring 16 would reject standard formats.
    """
    m = re.fullmatch(r"(\d{3,5})x(\d{3,5})", value)
    if not m:
        return False
    w, h = int(m.group(1)), int(m.group(2))
    return 640 <= w <= 3840 and 480 <= h <= 2160 and w % 8 == 0 and h % 8 == 0


def _session_file_path(raw: str) -> str:
    """Normalise a path and keep it inside the session's home volume."""
    raw = (raw or "").strip()
    if not raw:
        return SESSION_HOME
    if not raw.startswith("/"):
        raw = "/" + raw
    path = posixpath.normpath(raw)
    if path != SESSION_HOME and not path.startswith(SESSION_HOME + "/"):
        raise HTTPException(
            status_code=400,
            detail=f"path must be inside {SESSION_HOME}",
        )
    return path


def _session_file_parent(path: str) -> str | None:
    """The directory to go up to, or None at the top of the home volume."""
    parent = posixpath.dirname(path)
    if parent == SESSION_HOME or not parent.startswith(SESSION_HOME):
        return None
    return parent


def _attachment(name: str) -> str:
    """Content-Disposition for a download.

    The plain filename has to be ASCII (HTTP headers are latin-1), the real
    name goes into filename* (RFC 5987), so a file called "шпаргалка.txt"
    keeps its name in the browser. Characters that could break the header are
    replaced.
    """
    plain = name.encode("ascii", "replace").decode("ascii")
    plain = "".join(
        ch if ch.isprintable() and ch not in '"\\' else "_" for ch in plain
    ) or "download"
    return f'attachment; filename="{plain}"; filename*=UTF-8\'\'{quote(name, safe="")}'


async def _reconcile_loop(service: Any) -> None:
    while True:
        await asyncio.sleep(20)
        try:
            service.reconcile()
        except Exception:  # noqa: BLE001
            log.exception("reconcile failed")
