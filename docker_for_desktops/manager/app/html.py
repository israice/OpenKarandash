"""HTML templates served by the manager UI."""

from __future__ import annotations

from .novnc_js import _novnc_bootstrap


_SESSIONS_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Web Linux Desktop</title>
<style>
 :root{color-scheme:dark}
 body{background:#141a24;color:#e6ebf2;font:14px/1.5 system-ui,Segoe UI,Roboto,sans-serif;margin:0;padding:32px}
 h1{font-size:20px;margin:0 0 4px} .sub{color:#8a97a8;margin:0 0 28px}
 table{width:100%;border-collapse:collapse;max-width:1200px}
 th,td{text-align:left;padding:10px 12px;border-bottom:1px solid #263041;vertical-align:middle}
 th{color:#8a97a8;font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.06em}
 .state{font-size:12px;padding:2px 8px;border-radius:10px;background:#243044;white-space:nowrap}
 .state.running{background:#173d2b;color:#63d29a}
 .state.failed{background:#4a1f24;color:#f08a8a}
 .state.starting,.state.creating{background:#3d3417;color:#d2c063}
 a{color:#6fb3ff;text-decoration:none} a:hover{text-decoration:underline}
 button{background:#243044;color:#e6ebf2;border:1px solid #33415a;border-radius:6px;
        padding:5px 10px;cursor:pointer;font:inherit} button:hover{background:#2d3b52}
 button:disabled{opacity:.45;cursor:not-allowed}
 button.danger{border-color:#5a2a30;color:#f0a0a0} button.danger:hover{background:#3a1f24}
 button.go{background:#173d2b;border-color:#245c40;color:#8fe0b4} button.go:hover{background:#1e4d36}
 /* Actions live in one cell so a long id never pushes them off-screen. */
 .actions{display:flex;gap:6px;flex-wrap:wrap}
 .actions button{padding:4px 9px;font-size:13px;white-space:nowrap}
 .empty{color:#8a97a8;padding:24px 0}
 .age{color:#8a97a8;font-size:12px;white-space:nowrap}
 code{background:#1d2532;padding:2px 6px;border-radius:4px}
 /* The main session: the one every new session is cloned from. */
 .card{border:1px solid #2c3a4f;border-radius:10px;padding:14px 16px 6px;
       margin:0 0 22px;background:#171e2b}
 .card-head{display:flex;align-items:baseline;gap:12px;margin-bottom:6px}
 .card-head b{font-size:15px}
 .card table{max-width:none}
 .tag{font-size:11px;padding:2px 8px;border-radius:10px;background:#173d2b;color:#63d29a}
</style></head><body>
<h1>Web Linux Desktop</h1>
<p class="sub">Session manager - one LXDE desktop per container, reached over noVNC. The main session above is the template every new session is cloned from.</p>
<p style="margin:0 0 20px"><button id="mk" style="font-size:15px;padding:8px 16px">+ Start a desktop</button>
 <span id="msg" class="sub" style="margin-left:10px"></span></p>
 <div class="card">
 <div class="card-head"><b>Main session</b><span class="tag">template</span>
 <span class="sub">every new session is cloned from it - its files, its settings and its
 programs. Sessions that already exist are not touched.</span></div>
 <table><thead><tr><th>Session</th><th>Owner</th><th>State</th><th>Resolution</th>
 <th>Limits</th><th>Uptime</th><th>Actions</th></tr></thead><tbody id="main-b">
 <tr><td colspan="7" class="empty">Loading...</td></tr></tbody></table>
 <p class="sub" id="main-info" style="margin:10px 0 8px"></p>
 </div>
<table id="t"><thead><tr><th>Session</th><th>Owner</th><th>State</th><th>Resolution</th>
<th>Limits</th><th>Uptime</th><th>Actions</th></tr></thead><tbody id="b">
<tr><td colspan="7" class="empty">Loading...</td></tr></tbody></table>
<p class="sub" style="margin-top:28px">
 Create a session: <code>curl -X POST http://HOST:8080/api/sessions</code><br>
 Then open the returned URL in a browser.
</p>
<script>
// One click -> one desktop. The browser is already logged in (auto-login), so
// nothing here has to know about passwords. Creating a session only registers
// it: the manager does NOT open the desktop automatically - the user opens it
// with "Open desktop" when they need it.
const mk=document.getElementById('mk'), msg=document.getElementById('msg');
mk.addEventListener('click',async()=>{
  mk.disabled=true; msg.textContent='Creating...';
  try{
    const r=await fetch('/api/sessions',{method:'POST',headers:{'Content-Type':'application/json'},
                                          body:JSON.stringify({wait:180})});
    const d=await r.json();
    if(!r.ok) throw new Error(typeof d.detail==='string'?d.detail:JSON.stringify(d.detail));
    msg.innerHTML=`created <code>${d.id}</code> - waiting for it to be ready...`;
    const wait=async()=>{
      const s=await (await fetch('/api/sessions/'+d.id)).json();
      if(s.state==='running'){
        msg.innerHTML=`session <code>${d.id}</code> is ready - click "Open desktop" when you need it`;
        mk.disabled=false;
        return;
      }
      if(s.state==='failed'){ msg.textContent='session failed, see its logs'; mk.disabled=false; return; }
      setTimeout(wait,1500);
    };
    wait();
  }catch(e){ msg.textContent=e.message; mk.disabled=false; }
});

// The list endpoint returns a summary, so every action below is a small
// POST/DELETE against the same session and then a repaint. No long-lived
// state is kept in JS: the page reloads the list every 5s anyway, which is
// what makes a restarted manager's state show up without a manual refresh.
async function act(id,verb,q){
  msg.textContent=verb+' '+id+'...';
  const r=await fetch('/api/sessions/'+id+(q||''),{
    method:verb==='DELETE'?'DELETE':'POST',
    headers:{'Accept':'application/json'}});
  let d=null; try{d=await r.json()}catch(e){}
  if(!r.ok){
    const det=d&&d.detail;
    msg.textContent=verb+' failed: HTTP '+r.status+
      (det?(typeof det==='string'?': '+det:': '+JSON.stringify(det)):'');
  }else if(verb==='DELETE'){
    msg.textContent='session '+id+' deleted'+(d&&d.note?' - '+d.note:'');
  }else if(verb==='make-main'){
    msg.textContent='session '+id+' is now the main session - new sessions are cloned from it';
  }else if(verb==='unmake-main'){
    msg.textContent='session '+id+' is no longer the main session';
  }else{
    msg.textContent=verb+' ok: '+id;
  }
  await load();
}

function actions(s){
  const running=s.state==='running';
  const busy=['starting','creating','stopping'].includes(s.state);
  // The Open button is a real link while the session is up; the WebSocket
  // refuses a non-running session, so offering the link then would only
  // produce a "session is not running" close code in the browser.
  const open=running?`<a href="/s/${s.id}/"><button class="go">Open desktop</button></a>`
                    :`<button class="go" disabled>Open desktop</button>`;
  const btn=(label,verb,enabled)=>`<button data-id="${s.id}" data-verb="${verb}"`+
                                   `${enabled?'':' disabled'}>${label}</button>`;
  return `<div class="actions">
    ${open}
    ${btn('Start','start',!busy&&!running)}
    ${btn('Stop','stop',running)}
    ${btn('Restart','restart',running)}
    ${s.role==='main'?btn('Unassign','unmake-main',true):btn('Make main','make-main',true)}
    ${btn('Delete','DELETE',true)}
  </div>`;
}

function row(s){
  const since=s.started_at||s.created_at;
  const age=since?Math.max(0,Math.round((Date.now()/1000-since)/60))+' min':'-';
  return `<tr>
  <td><code>${s.id}</code></td><td>${s.owner}</td>
  <td><span class="state ${s.state}">${s.state}</span></td>
  <td>${s.resolution}</td>
  <td>${s.memory_limit_mb} MiB / ${s.cpu_limit} CPU</td>
  <td class="age">${age}</td>
  <td>${actions(s)}</td></tr>`;
}

function ago(ts){
  if(!ts) return 'never';
  const m=Math.max(0,Math.round((Date.now()/1000-ts)/60));
  return m<1?'just now':m+' min ago';
}

// Wire the buttons by delegation: the row HTML is regenerated every 5s,
// so per-node listeners would have to be re-attached constantly.
function wire(body){
  for(const el of body.querySelectorAll('button[data-verb]')){
    el.addEventListener('click',()=>{
      const id=el.dataset.id, verb=el.dataset.verb;
      if(verb==='DELETE'){
        if(!confirm('Delete session '+id+' completely? The desktop, its home volume and every file in it are deleted forever and cannot be recovered.')) return;
        act(id,'DELETE','?delete_data=true');
      }else{
        act(id,verb,'/'+verb);
      }
    });
  }
}

async function load(){
  const b=document.getElementById('b'), mb=document.getElementById('main-b');
  try{
    const r=await fetch('/api/sessions',{headers:{'Accept':'application/json'}});
    if(!r.ok) throw new Error('HTTP '+r.status);
    const d=await r.json();
    const sessions=d.sessions||[];
    // The main session is shown above the list, not inside it.
    const main=sessions.find(s=>s.role==='main');
    const rest=sessions.filter(s=>s.role!=='main');
    if(main){ mb.innerHTML=row(main); }
    else{ mb.innerHTML='<tr><td colspan="7" class="empty">No main session yet - the first desktop you create will become the template.</td></tr>'; }
    const t=d.template||{};
    document.getElementById('main-info').textContent=main
      ? (t.image
          ? 'New sessions are cloned from it. Template image '+t.image+', published '+ago(t.published_at)+'.'
          : 'New sessions are cloned from it. The template image is published when the first new session is created.')
      : '';
    if(!rest.length){b.innerHTML='<tr><td colspan="7" class="empty">No sessions yet.</td></tr>';}
    else{b.innerHTML=rest.map(row).join('');}
    for(const body of [mb,b]) wire(body);
  }catch(e){b.innerHTML='<tr><td colspan="7" class="empty">'+e.message+'</td></tr>';}
}
load(); setInterval(load,5000);
</script></body></html>"""


def _novnc_html(session_id: str, base: str) -> str:
    ws = base.replace("http", "ws", 1) + f"/ws/{session_id}/"
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Desktop {session_id}</title>
<style>
 html,body{{margin:0;height:100%;background:#000;overflow:hidden}}
 #top{{position:fixed;top:0;left:0;right:0;height:30px;background:#141a24;
        color:#8a97a8;font:12px/30px system-ui,sans-serif;z-index:10;
        display:flex;justify-content:space-between;padding:0 12px}}
 #top a{{color:#6fb3ff;text-decoration:none}}
 #top button{{background:#243044;color:#e6ebf2;border:1px solid #33415a;
        border-radius:5px;padding:2px 9px;cursor:pointer;font:inherit;
        line-height:20px;vertical-align:middle}}
 #screen{{position:absolute;top:30px;left:0;right:0;bottom:0;display:flex;
         align-items:center;justify-content:center}}
 iframe{{width:100%;height:100%;border:0;display:block}}
 /* The Files panel is the way a file gets from the session to the host:
    the manager reads it out of the container, the browser downloads it. */
 #files{{position:fixed;top:30px;right:0;bottom:0;width:380px;z-index:20;
        background:#141a24;color:#e6ebf2;display:flex;flex-direction:column;
        border-left:1px solid #263041}}
 #files[hidden]{{display:none}}
 #files-head{{display:flex;align-items:center;gap:8px;padding:8px 12px;
        border-bottom:1px solid #263041;font:12px system-ui,sans-serif;
        color:#8a97a8}}
 #files-path{{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}
 #files-head button{{background:#243044;color:#e6ebf2;border:1px solid #33415a;
        border-radius:5px;padding:2px 9px;cursor:pointer;font:inherit}}
 #files-list{{flex:1;overflow:auto;padding:4px 0;font:13px system-ui,sans-serif}}
 .frow{{display:flex;justify-content:space-between;gap:10px;padding:5px 12px}}
 .frow:hover{{background:#1d2532}}
 .frow a{{color:#6fb3ff;text-decoration:none}}
 .fdir{{color:#d2c063;cursor:pointer}}
 .fsize{{color:#8a97a8;font-size:11px;white-space:nowrap}}
</style></head><body>
<div id="top"><span>Desktop <b>{session_id}</b></span>
 <span><a href="/s/">all sessions</a> &middot;
  <button id="files-btn">Files</button> &middot; fullscreen works from the noVNC menu</span></div>
<div id="screen">
 <iframe id="f" src="/s/{session_id}/vnc.html" allow="clipboard-read; clipboard-write"
         allowfullscreen></iframe>
</div>
<div id="files" hidden>
 <div id="files-head"><span id="files-path">/home/desktop</span>
  <button id="files-close">Close</button></div>
 <div id="files-list"></div>
</div>
<script>
 // noVNC's own UI is enough; this wrapper only keeps the session list reachable
 // while the desktop fills the rest of the window - and adds the file panel
 // that lets a file leave the session for the host.
 const SID='{session_id}';
 const panel=document.getElementById('files'),
       list=document.getElementById('files-list'),
       pathLabel=document.getElementById('files-path');
 document.getElementById('files-btn').addEventListener('click',()=>openFiles(''));
 document.getElementById('files-close').addEventListener('click',()=>panel.hidden=true);

 function fmtSize(n){{
   if(n<1024) return n+' B';
   if(n<1048576) return (n/1024).toFixed(1)+' KB';
   return (n/1048576).toFixed(1)+' MB';
 }}

 async function openFiles(path){{
   panel.hidden=false;
   list.textContent='Loading...';
   try{{
     const r=await fetch('/api/sessions/'+SID+'/files?path='+encodeURIComponent(path));
     const d=await r.json();
     if(!r.ok) throw new Error(typeof d.detail==='string'?d.detail:JSON.stringify(d.detail));
     pathLabel.textContent=d.path;
     list.textContent='';
     if(d.parent){{
       const up=document.createElement('span');
       up.className='fdir'; up.textContent='.. up';
       up.addEventListener('click',()=>openFiles(d.parent));
       const row=document.createElement('div'); row.className='frow';
       row.appendChild(up); list.appendChild(row);
     }}
     if(!d.entries.length){{
       const empty=document.createElement('div');
       empty.className='fsize'; empty.style.padding='6px 12px';
       empty.textContent='(empty)';
       list.appendChild(empty);
     }}
     const base=d.path.replace(/\\/$/,'');
     for(const e of d.entries){{
       const row=document.createElement('div'); row.className='frow';
       const name=document.createElement(e.is_dir?'span':'a');
       if(e.is_dir){{
         name.className='fdir';
         name.textContent=e.name+'/';
         name.addEventListener('click',()=>openFiles(base+'/'+e.name));
       }} else {{
         name.href='/api/sessions/'+SID+'/files/download?path='
                 +encodeURIComponent(base+'/'+e.name);
         name.download=e.name;
         name.textContent=e.name;
       }}
       const size=document.createElement('span'); size.className='fsize';
       size.textContent=e.is_dir?'':fmtSize(e.size);
       row.appendChild(name); row.appendChild(size);
       list.appendChild(row);
     }}
   }}catch(err){{ list.textContent='Error: '+err.message; }}
 }}
</script></body></html>"""
