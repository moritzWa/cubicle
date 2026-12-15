import http.server, datetime, os
LOG = os.path.expanduser('~/cookielog.txt')
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(s):
        c = s.headers.get('Cookie', '')
        with open(LOG, 'a') as f:
            f.write(f"{datetime.datetime.now().isoformat()} {s.path} cookie={c!r}\n")
        if s.path.startswith('/login'):
            s.send_response(302)
            s.send_header('Set-Cookie', 'sid=ok123; HttpOnly; Max-Age=604800; Path=/')
            s.send_header('Location', '/')
            s.end_headers(); return
        if s.path.startswith('/ls'):
            s.send_response(204); s.end_headers(); return
        ok = 'sid=ok123' in c
        body = ("<html><head><title>cmp test</title></head><body><h1 id=s>%s</h1><p id=ls></p>"
                "<script>if(%s)localStorage.setItem('marker','logged-in-1');var m=localStorage.getItem('marker');"
                "document.getElementById('ls').textContent='localStorage marker: '+m;fetch('/ls?m='+m);</script>"
                "<a href=/login>log in</a></body></html>") % ('LOGGED IN' if ok else 'LOGGED OUT', 'true' if ok else 'false')
        s.send_response(200); s.send_header('Content-Type', 'text/html'); s.end_headers(); s.wfile.write(body.encode())
http.server.HTTPServer(('127.0.0.1', 8765), H).serve_forever()
