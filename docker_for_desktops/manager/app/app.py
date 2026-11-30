"""FastAPI application factory for the Web Linux Desktop session manager.

Single entry point for:
  * /api/...          session management REST API (authenticated)
  * /s/<id>/...       noVNC client, per-session, owner-only (authenticated)
  * /ws/<id>/...      VNC WebSocket for one session (authenticated)
  * /healthz          liveness probe (unauthenticated, returns no secrets)

Run with:  python -m app.app
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import os
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .api import setup_api_routes
from .auth import configure as auth_configure
from .config import Config
from .docker_ctl import DockerControl
from .helpers import CONFIG, DOCKER_NETWORK, NOVNC_ROOT, log
from .resources import ResourceMonitor
from .scheduler import AdmissionController, periodic_notify
from .service import SessionService
from .store import SessionStore
from .ui import setup_ui_routes


def _connect_docker() -> DockerControl | None:
    """Connect to the Docker API, tolerating a slow socket proxy on boot.

    The manager and docker-proxy start at the same time, so the very first
    attempts can fail while the proxy is still binding its port. Without this
    the manager would crash-loop on a perfectly normal cold start.

    Returns None when the Docker daemon is unreachable: the manager still
    starts and serves the UI, but session creation/deletion will fail with a
    clear error until Docker becomes available.
    """
    client = DockerControl(os.environ.get("DOCKER_HOST"))
    if not client.available:
        log.error(
            "Docker daemon is unreachable (%s). The manager UI will start, but "
            "session operations require Docker. Enable "
            '"Expose daemon on tcp://localhost:2375 without TLS" in Docker '
            "Desktop settings -> General.",
            os.environ.get("DOCKER_HOST", "default"),
        )
        return None
    log.info("connected to the Docker API")
    return client


def build_app() -> FastAPI:
    settings = auth_configure(CONFIG)

    monitor = ResourceMonitor(
        disk_path=os.environ.get("DOCKER_DATA_ROOT", "/var/lib/docker"),
        sample_interval=CONFIG.resource_sample_s,
    )
    store = SessionStore(CONFIG.get("manager.state_dir", "/var/lib/session-manager"))
    docker = _connect_docker()
    admission = AdmissionController(CONFIG, monitor)
    service = SessionService(CONFIG, store, docker, admission, DOCKER_NETWORK)

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        if not settings.configured:
            raise RuntimeError(
                "the manager has no way to authenticate: auto-login is off and "
                "MANAGER_USER/MANAGER_PASSWORD are unset. Set MANAGER_AUTO_LOGIN=1 "
                "or provide credentials."
            )
        # Resume FIRST, reconcile second: a session whose container vanished
        # (removed by hand, or pruned after an image rebuild) is brought back
        # with its volume and the current image. Reconcile then only sees the
        # sessions that really could not be recovered.
        service.resume_interrupted()
        service.reconcile()
        service.refresh_resource_ledger()
        log.info(
            "manager ready: network=%s image=%s memory/session=%s MiB",
            DOCKER_NETWORK,
            CONFIG.get("session_defaults.image"),
            CONFIG.get("resources.per_session.memory_mb"),
        )
        if settings.auto_login:
            log.info(
                "auto-login is on: open http://HOST:%s/s/ in a browser and you "
                "are in, no password. Keep the manager on localhost or behind a "
                "proxy that does the authenticating (MANAGER_AUTO_LOGIN=0 turns "
                "auto-login off).",
                CONFIG.get("manager.port", 8080),
            )
        if not settings.has_credentials:
            log.warning(
                "MANAGER_PASSWORD / MANAGER_API_TOKEN are not set: scripts have "
                "no way to authenticate explicitly, they rely on auto-login too."
            )
        tasks = [
            asyncio.create_task(periodic_notify(admission, CONFIG.resource_sample_s)),
            asyncio.create_task(_reconcile_loop(service)),
        ]
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            # Park the session containers on the way out: `docker compose down` cannot
            # stop them (they are not compose services) and a running one keeps
            # the internal `sessions` network busy, which makes compose fail
            # with "Resource is still in use". They are stopped, never removed,
            # and the next manager start resumes them.
            service.shutdown(
                stop_sessions=bool(CONFIG.get("manager.stop_sessions_on_shutdown", True))
            )

    app = FastAPI(
        title="Web Linux Desktop - session manager",
        version="1.0.0",
        docs_url="/api/docs",
        redoc_url=None,
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )
    app.state.service = service
    app.state.store = store
    app.state.docker = docker
    app.state.admission = admission
    app.state.monitor = monitor

    if CONFIG.get("manager.cors.enabled", False):
        app.add_middleware(
            CORSMiddleware,
            allow_origins=CONFIG.get("manager.cors.allowed_origins", []),
            allow_credentials=False,
            allow_methods=["GET", "POST", "DELETE"],
            allow_headers=["authorization", "content-type", "x-api-token"],
        )

    if not settings.configured:
        log.error(
            "REFUSING SAFE MODE: auto-login is off and MANAGER_USER / "
            "MANAGER_PASSWORD are not set."
        )

    # -------------------------------------------------------------- routes
    setup_api_routes(app, service, docker, admission, settings, NOVNC_ROOT)
    setup_ui_routes(app, service)

    return app


app = build_app()


if __name__ == "__main__":
    uvicorn.run(
        "app.app:app",
        host="0.0.0.0",
        port=CONFIG.get("manager.port", 8080),
        log_level=str(CONFIG.get("logging.level", "info")).lower(),
        proxy_headers=True,
        forwarded_allow_ips="*",
        # asyncio, never uvloop: see manager/requirements.txt for why.
        loop="asyncio",
        ws="websockets",
        timeout_graceful_shutdown=10,
    )
