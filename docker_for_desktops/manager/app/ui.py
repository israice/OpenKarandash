"""UI routes (/s/<id>/, /novnc, /) for the manager.

HTML templates live in :mod:`app.html`; the noVNC bootstrap/clipboard JS live
in :mod:`app.novnc_js`.
"""

from __future__ import annotations

from fastapi import Depends, HTTPException, Request, WebSocket
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from . import auth
from .helpers import (
    NOVNC_ROOT,
    _session_endpoint,
    _session_or_404,
    base_url,
    principal_of,
)
from .html import _novnc_html
from .vncproxy import VncProxy


def setup_ui_routes(app, service) -> None:
    class _AuthenticatedStaticFiles(StaticFiles):
        """noVNC's assets are served through the same authenticated origin as the
        session pages, so a leaked URL is not a way around the login."""

        async def get_response(self, path: str, scope):  # type: ignore[override]
            request = Request(scope)
            try:
                auth.require_http(request)
            except HTTPException as exc:
                return Response(
                    content=f'{{"detail":"{exc.detail}"}}',
                    status_code=exc.status_code,
                    media_type="application/json",
                    headers=exc.headers or None,
                )
            return await super().get_response(path, scope)

    @app.get("/", include_in_schema=False)
    async def root() -> RedirectResponse:
        return RedirectResponse("/s/")

    @app.get("/favicon.ico", include_in_schema=False)
    async def manager_favicon() -> Response:
        return Response(status_code=204)

    @app.get("/s/", include_in_schema=False)
    async def sessions_page(p=Depends(principal_of)) -> HTMLResponse:
        from .html import _SESSIONS_HTML

        return HTMLResponse(_SESSIONS_HTML)

    if NOVNC_ROOT.is_dir():
        app.mount("/novnc", _AuthenticatedStaticFiles(directory=str(NOVNC_ROOT)), name="novnc")

    @app.get("/s/{session_id}/", include_in_schema=False)
    async def novnc_page(session_id: str, request: Request, p=Depends(principal_of)) -> HTMLResponse:
        session = _session_or_404(service, session_id, p)
        return HTMLResponse(_novnc_html(session_id, base_url(request)))

    @app.get("/s/{session_id}/vnc.html", include_in_schema=False)
    async def novnc_client(session_id: str, request: Request, p=Depends(principal_of)) -> HTMLResponse:
        """noVNC's own entry point, rewritten so it always autoconnects to the
        session's WebSocket and never asks for a VNC password in the browser."""
        session = _session_or_404(service, session_id, p)
        from .novnc_js import _novnc_bootstrap

        client = NOVNC_ROOT / "vnc.html"
        if not client.is_file():
            raise HTTPException(status_code=500, detail="noVNC client is not installed")
        html = client.read_text(encoding="utf-8")
        base_tag = f'<base href="{base_url(request).rstrip("/")}/novnc/">'
        html = html.replace("<head>", "<head>\n    " + base_tag, 1)
        ws_url = f"{base_url(request).replace('http', 'ws', 1)}/ws/{session_id}/"
        html = _novnc_bootstrap(html, ws_url)
        return HTMLResponse(html)

    @app.get("/s/{session_id}/favicon.ico", include_in_schema=False)
    async def favicon(session_id: str, p=Depends(principal_of)) -> Response:
        return Response(status_code=204)

    @app.websocket("/ws/{session_id}/")
    async def vnc_ws(websocket: WebSocket, session_id: str) -> None:
        principal = None
        try:
            principal = auth.require_ws(websocket)
        except HTTPException:
            await websocket.close(code=1008, reason="authentication required")
            return

        try:
            session = service.get(session_id)
        except Exception:
            await websocket.close(code=1008, reason="unknown session")
            return

        if not principal.may_access(session):
            await websocket.close(code=1008, reason="forbidden")
            return

        if session.state != "RUNNING":
            await websocket.close(code=1008, reason="session is not running")
            return

        host, port = _session_endpoint(session)
        offered = websocket.headers.get("sec-websocket-protocol", "")
        protocols = [x.strip() for x in offered.split(",") if x.strip()]
        accept = "binary" if "binary" in protocols else (protocols[0] if protocols else None)
        await websocket.accept(subprotocol=accept)

        proxy = VncProxy(websocket, host, port)
        await proxy.run()
