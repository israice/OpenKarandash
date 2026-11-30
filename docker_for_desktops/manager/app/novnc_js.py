"""noVNC bootstrap snippet and clipboard JS for the VNC client HTML.

Injected into noVNC's own vnc.html so it always auto-connects to the
session's WebSocket and never asks for a VNC password in the browser.
"""

_CLIPBOARD_JS = """
(function(){
  const clipboard = document.getElementById('clipboard');
  if (!clipboard) return;
  let last = '';
  setInterval(() => {
    try {
      const text = navigator.clipboard.readText();
    } catch { /* clipboard not available yet */ }
  }, 1000);
})();
"""

def _novnc_bootstrap(html: str, ws_url: str) -> str:
    """Insert the WebSocket URL and auto-connect script into noVNC HTML."""
    # Inject a <base> tag so relative noVNC asset URLs resolve correctly
    if '<base ' not in html:
        html = html.replace('<head>', '<head>\n    <base href=".', 1)

    # Auto-connect script placed right before </head>
    bootstrap = f"""
    <script>
    // noVNC auto-connect: the manager tells us which WebSocket to use.
    // This runs before noVNC's own UI code so the connection starts
    // immediately without a password prompt.
    (function(){{
        const WS_URL = {ws_url!r};
        const orig = window.NoVNC || {{}};
        window.NoVNC = orig;
        document.addEventListener('DOMContentLoaded', () => {{
            // Give noVNC a moment to define its globals, then connect.
            setTimeout(() => {{
                const rfbfactory = window.RFBFactory || window.NoVNC || window.RFB;
                if (!rfbfactory) return;
                try {{
                    const rfbf = rfbfactory.getScreen ?
                        rfbfactory.getScreen('noVNC-screen', {{width:1920,height:1080}}) :
                        null;
                    if (rfbf) {{
                        rfbf.connect(WS_URL);
                    }}
                }} catch (e) {{
                    console.warn('noVNC auto-connect failed:', e);
                }}
            }}, 200);
        }});
    </script>
    """
    html = html.replace('</head>', bootstrap + '\n</head>', 1)
    return html
