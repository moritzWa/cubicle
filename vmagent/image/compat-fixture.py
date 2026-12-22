"""Loopback-only synthetic login/storage fixture. Never handles real account data."""
import http.server
import json
import sys
from urllib.parse import urlparse, parse_qs

token = sys.argv[1]
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_GET(self):
        u = urlparse(self.path)
        phase = parse_qs(u.query).get("phase", [""])[0]
        if u.path == "/result":
            value = parse_qs(u.query).get("value", ["FAIL"])[0]
            if phase not in ("source", "candidate", "rollback-original"):
                self.send_error(400); return
            with open("/tmp/cubicle-compat-result-" + phase, "w") as f: f.write(phase + ":" + value)
            self.send_response(200); self.end_headers(); return
        if u.path == "/health":
            self.send_response(200); self.end_headers(); self.wfile.write(b"up"); return
        if u.path == "/sw.js":
            body = b"self.addEventListener('install',e=>self.skipWaiting()); self.addEventListener('activate',e=>e.waitUntil(clients.claim()));"
            self.send_response(200); self.send_header("Content-Type", "application/javascript")
            self.end_headers(); self.wfile.write(body); return
        seed = u.path == "/seed"
        cookies = self.headers.get("Cookie", "")
        cookie = "synthetic=" + token in cookies and "synthetic_session=" + token in cookies
        self.send_response(200)
        if seed:
            self.send_header("Set-Cookie", "synthetic=" + token + "; HttpOnly; SameSite=Strict; Max-Age=3600; Path=/")
            self.send_header("Set-Cookie", "synthetic_session=" + token + "; HttpOnly; SameSite=Strict; Path=/")
        self.send_header("Content-Type", "text/html"); self.end_headers()
        script = r"""
(async()=>{
 const token=TOKEN, seed=SEED;
 const req=indexedDB.open('compatibility',1);
 const db=await new Promise((ok,no)=>{req.onupgradeneeded=()=>req.result.createObjectStore('state');req.onsuccess=()=>ok(req.result);req.onerror=no});
 const read=()=>new Promise((ok,no)=>{const r=db.transaction('state').objectStore('state').get('token');r.onsuccess=()=>ok(r.result);r.onerror=no});
 const cache=await caches.open('compatibility');
 if(seed){
  localStorage.setItem('token',token);
  await new Promise((ok,no)=>{const tx=db.transaction('state','readwrite');tx.objectStore('state').put(token,'token');tx.oncomplete=ok;tx.onerror=no});
  await cache.put('/cached',new Response(token));
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  location.href='/check?phase=PHASE'; return;
 }
 const cached=await cache.match('/cached');
 const worker=await navigator.serviceWorker.getRegistration('/');
 const pass=COOKIE && !document.cookie.includes('synthetic=') && !document.cookie.includes('synthetic_session=') &&
   localStorage.getItem('token')===token && await read()===token &&
   cached && await cached.text()===token && worker && worker.active;
 await fetch('/result?phase=PHASE&value='+(pass?'PASS':'FAIL'));
 document.body.textContent=pass?'PASS':'FAIL';
})().catch(async()=>{await fetch('/result?phase=PHASE&value=ERROR')});
"""
        script = script.replace("TOKEN", json.dumps(token)).replace("SEED", json.dumps(seed)).replace("COOKIE", json.dumps(cookie)).replace("PHASE", phase)
        self.wfile.write(("<html><body>waiting<script>" + script + "</script></body></html>").encode())

http.server.HTTPServer(("127.0.0.1", 8765), Handler).serve_forever()
