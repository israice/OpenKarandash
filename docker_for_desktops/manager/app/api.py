"""Session management REST API routes (/api/...).

Registered on the FastAPI app by ``setup_api_routes``, which is called from
``build_app`` in :mod:`app.app`. Every handler closes over the dependencies
passed to ``setup_api_routes`` so the app factory stays thin.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
from typing import Any

from fastapi import Depends, HTTPException, Query, Request, status
from fastapi.responses import (
    JSONResponse,
    PlainTextResponse,
    Response,
    StreamingResponse,
)

from . import store as st
from .docker_ctl import DockerControl, DockerUnavailable, SESSION_HOME
from .helpers import (
    _OVERLOAD_REASONS,
    _attachment,
    _session_file_path,
    _session_file_parent,
    _session_or_404,
    _valid_resolution,
    base_url,
    principal_of,
    url_for,
)
from .scheduler import AdmissionController
from .service import CapacityError, SessionNotFound, SessionService


def setup_api_routes(
    app,
    service: SessionService,
    docker: DockerControl | None,
    admission: AdmissionController,
    settings: Any,
    NOVNC_ROOT: Any,
) -> None:
    @app.get("/healthz", include_in_schema=False)
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", "novnc": NOVNC_ROOT.is_dir(), "time": time.time()}

    @app.get("/api/whoami")
    async def whoami(p=Depends(principal_of)) -> dict[str, Any]:
        """Who the caller is, and whether that was automatic. Handy for the UI
        and for scripts that want to know if they need credentials."""
        return p.summary() | {"auto_login_enabled": settings.auto_login}

    @app.get("/api/resources")
    async def resources(p=Depends(principal_of)) -> dict[str, Any]:
        running = [s for s in service.store.active() if s.state == st.RUNNING]
        service.refresh_resource_ledger()
        return admission.status(len(running))

    @app.get("/api/resources/sessions")
    async def session_usage(p=Depends(principal_of)) -> dict[str, Any]:
        """Per-session live usage. Sampling docker stats is expensive, so this
        endpoint is opt-in and never called by the UI automatically."""
        running = [s for s in service.store.active() if s.state == st.RUNNING]
        out = []
        for s in running:
            attrs = docker.find_by_name(s.container_name) or {}
            out.append(
                {
                    "id": s.id,
                    "owner": s.owner,
                    "container": s.container_name,
                    "health": docker.health(attrs.get("Id", "")) if attrs else "missing",
                    "stats": docker.stats(attrs["Id"]) if attrs else None,
                }
            )
        return {"sessions": out}

    @app.get("/api/sessions")
    async def list_sessions(
        state: str | None = Query(None, description="comma separated state filter"),
        p=Depends(principal_of),
    ) -> dict[str, Any]:
        wanted = [s.strip() for s in state.split(",")] if state else None
        items = service.store.list(wanted)
        visible = [s for s in items if p.may_access(s)]
        return {
            "sessions": [s.summary_dict() for s in visible],
            "total": len(items),
            "visible_to_you": len(visible),
            # What a new session would be cloned from.
            "template": service.template_info(),
        }

    @app.post("/api/sessions", status_code=status.HTTP_201_CREATED)
    async def create_session(request: Request, p=Depends(principal_of)) -> JSONResponse:
        body: dict[str, Any] = {}
        if await request.body():
            try:
                body = await request.json()
            except ValueError:
                raise HTTPException(status_code=400, detail="body must be JSON")

        resolution = str(body.get("resolution") or "").strip() or None
        if resolution and not _valid_resolution(resolution):
            raise HTTPException(
                status_code=400,
                detail=f"invalid resolution '{resolution}', expected WIDTHxHEIGHT "
                       f"(multiples of 8, 640x480 - 3840x2160, e.g. 1280x800)",
            )

        wait = body.get("wait")
        max_wait = float(wait) if wait not in (None, "") else None

        # A new session is cloned from the main one unless the caller asks
        # for a clean one.
        inherit = body.get("inherit", True)
        if isinstance(inherit, str):
            inherit = inherit.strip().lower() not in ("0", "false", "no", "off")
        else:
            inherit = bool(inherit)

        try:
            session = await service.create(
                owner=p.username,
                resolution=resolution,
                max_wait=max_wait,
                inherit=inherit,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except CapacityError as exc:
            status_code = 429 if exc.reason in _OVERLOAD_REASONS else 503
            raise HTTPException(
                status_code=status_code,
                detail={"reason": exc.reason, "message": exc.detail},
            )

        payload = session.summary_dict()
        payload["url"] = url_for(request, session.id)
        payload["status_url"] = f"{base_url(request)}/api/sessions/{session.id}"
        return JSONResponse(payload, status_code=201)

    @app.get("/api/sessions/{session_id}")
    async def get_session(session_id: str, p=Depends(principal_of)) -> dict[str, Any]:
        _session_or_404(service, session_id, p)
        return service.status(session_id)

    @app.get("/api/sessions/{session_id}/url")
    async def session_url(session_id: str, request: Request, p=Depends(principal_of)) -> dict[str, Any]:
        _session_or_404(service, session_id, p)
        return {
            "id": session_id,
            "url": url_for(request, session_id),
            "websockify_path": f"/ws/{session_id}/",
        }

    @app.post("/api/sessions/{session_id}/stop")
    async def stop_session(session_id: str, p=Depends(principal_of)) -> dict[str, Any]:
        _session_or_404(service, session_id, p)
        # docker.stop() ждёт остановки контейнера до docker.stop_timeout_s (по
        # умолчанию 15 с) — это синхронный,I/O-блокирующий вызов, поэтому в
        # поток, иначе он замерзает весь event loop менеджера на время остановки.
        session = await asyncio.to_thread(service.stop, session_id)
        return session.summary_dict()

    @app.post("/api/sessions/{session_id}/start")
    async def start_session(session_id: str, p=Depends(principal_of)) -> dict[str, Any]:
        _session_or_404(service, session_id, p)
        try:
            session = service.start(session_id)
        except SessionNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return session.summary_dict()

    @app.post("/api/sessions/{session_id}/restart")
    async def restart_session(session_id: str, p=Depends(principal_of)) -> dict[str, Any]:
        _session_or_404(service, session_id, p)
        try:
            session = service.restart(session_id)
        except SessionNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return session.summary_dict()

    @app.delete("/api/sessions/{session_id}")
    async def delete_session(
        session_id: str,
        delete_data: bool = Query(
            False, description="also destroy the persistent home volume"
        ),
        p=Depends(principal_of),
    ) -> dict[str, Any]:
        _session_or_404(service, session_id, p)
        return await asyncio.to_thread(service.delete, session_id, delete_data=delete_data)

    @app.post("/api/sessions/{session_id}/exec")
    async def exec_in_session(session_id: str, request: Request, p=Depends(principal_of)):
        """Stream one argv command inside exactly one managed desktop."""
        session = _session_or_404(service, session_id, p)
        if docker is None or not docker.available:
            raise HTTPException(status_code=503, detail="Docker daemon is unavailable")
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=400, detail="body must be JSON")
        command = body.get("command")
        workdir = body.get("workdir") or "/home/desktop"
        env = body.get("env") or {}
        if not isinstance(command, list) or not command or not all(isinstance(x, str) and x for x in command):
            raise HTTPException(status_code=400, detail="command must be a non-empty argv list")
        if not isinstance(workdir, str) or not workdir.startswith("/") or ".." in workdir.split("/"):
            raise HTTPException(status_code=400, detail="workdir must be an absolute container path")
        if not isinstance(env, dict) or any(
            not isinstance(key, str) or not isinstance(value, str)
            or not (key == "GIT_TERMINAL_PROMPT" or key.startswith("GIT_CONFIG_"))
            for key, value in env.items()
        ):
            raise HTTPException(status_code=400, detail="env is limited to Git configuration variables")
        try:
            exec_id = await asyncio.to_thread(
                docker.exec_create, session.container_name, command, workdir, env
            )
        except (DockerUnavailable, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        async def stream():
            try:
                iterator = iter(docker.exec_stream(exec_id))
                sentinel = object()
                def next_chunk():
                    try:
                        return next(iterator)
                    except StopIteration:
                        return sentinel
                while True:
                    chunk = await asyncio.to_thread(next_chunk)
                    if chunk is sentinel:
                        break
                    if chunk:
                        if isinstance(chunk, tuple):
                            chunk = b"".join(part for part in chunk if part)
                        raw = chunk if isinstance(chunk, bytes) else str(chunk).encode()
                        yield (json.dumps({
                            "type": "data", "data": base64.b64encode(raw).decode("ascii"),
                        }) + "\n").encode()
                info = await asyncio.to_thread(docker.exec_inspect, exec_id)
                yield json.dumps({
                    "type": "done", "code": info.get("ExitCode"), "exec_id": exec_id,
                }).encode() + b"\n"
            except Exception as exc:
                yield json.dumps({
                    "type": "error", "error": str(exc), "exec_id": exec_id,
                }).encode() + b"\n"

        return StreamingResponse(
            stream(), media_type="application/octet-stream", headers={"X-Exec-Id": exec_id}
        )

    @app.delete("/api/sessions/{session_id}/exec/{exec_id}")
    async def stop_exec(session_id: str, exec_id: str, p=Depends(principal_of)):
        session = _session_or_404(service, session_id, p)
        if docker is None or not docker.available:
            raise HTTPException(status_code=503, detail="Docker daemon is unavailable")
        try:
            await asyncio.to_thread(docker.exec_kill, session.container_name, exec_id)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"ok": True, "session_id": session.id, "exec_id": exec_id}

    @app.post("/api/sessions/{session_id}/make-main")
    async def make_main(session_id: str, p=Depends(principal_of)) -> dict[str, Any]:
        """Make this session the one new sessions are cloned from."""
        _session_or_404(service, session_id, p)
        session = service.set_main(session_id)
        return {"session": session.summary_dict(), "template": service.template_info()}

    @app.post("/api/sessions/{session_id}/unmake-main")
    async def unmake_main(session_id: str, p=Depends(principal_of)) -> dict[str, Any]:
        """Stop cloning new sessions from this one."""
        _session_or_404(service, session_id, p)
        session = service.unmake_main(session_id)
        return {"session": session.summary_dict(), "template": service.template_info()}

    @app.get("/api/template")
    async def template_info(p=Depends(principal_of)) -> dict[str, Any]:
        """The main session and the image new sessions are created from."""
        return service.template_info()

    @app.get("/api/sessions/{session_id}/logs")
    async def session_logs(
        session_id: str,
        tail: int = Query(200, ge=1, le=5000),
        p=Depends(principal_of),
    ) -> PlainTextResponse:
        _session_or_404(service, session_id, p)
        if docker is None or not docker.available:
            raise HTTPException(status_code=503, detail="Docker daemon is unavailable")
        attrs = docker.find_by_name(service.get(session_id).container_name)
        if not attrs:
            raise HTTPException(status_code=404, detail="container not found")
        raw = docker.client.containers.get(attrs["Id"]).logs(tail=tail)
        text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
        return PlainTextResponse(text)

    @app.get("/api/sessions/{session_id}/files")
    async def list_session_files(
        session_id: str,
        path: str = Query(SESSION_HOME, description="directory inside the session"),
        p=Depends(principal_of),
    ) -> dict[str, Any]:
        """List a directory of the session's home volume.

        This is how a file gets out of the session: the manager reads it out
        of the container and the browser downloads it.
        """
        _session_or_404(service, session_id, p)
        target = _session_file_path(path)
        session = service.get(session_id)
        if docker is None or not docker.available:
            raise HTTPException(status_code=503, detail="Docker daemon is unavailable")
        try:
            entries = await asyncio.to_thread(
                docker.list_directory, session.container_name, target
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail=f"no such directory: {target}")
        except DockerUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        return {
            "path": target,
            "parent": _session_file_parent(target),
            "entries": entries,
        }

    @app.get("/api/sessions/{session_id}/files/download")
    async def download_session_file(
        session_id: str,
        path: str = Query(..., description="file inside the session"),
        p=Depends(principal_of),
    ) -> Response:
        """Download one file of the session's home volume to the host."""
        _session_or_404(service, session_id, p)
        target = _session_file_path(path)
        session = service.get(session_id)
        if docker is None or not docker.available:
            raise HTTPException(status_code=503, detail="Docker daemon is unavailable")
        try:
            data = await asyncio.to_thread(
                docker.read_file, session.container_name, target
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail=f"no such file: {target}")
        except DockerUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        name = target.rsplit("/", 1)[-1]
        return Response(
            content=data,
            media_type="application/octet-stream",
            headers={"Content-Disposition": _attachment(name)},
        )
