"""Fake sign-in site for the Cubicle demo video. Runs inside the demo VM as http://app.acme.test.

Sign-in needs an email, a password and a "verify you are human" tick (a stand-in for a
CAPTCHA), then sets a 30-day HttpOnly cookie. Usage: python3 acme.py [port]
"""
import http.server, sys, urllib.parse, secrets

CSS = """
*{box-sizing:border-box}body{margin:0;font:15px/1.45 -apple-system,'Inter','Segoe UI',Roboto,'Helvetica Neue',sans-serif;
background:#f4f5f7;color:#1d2433}a{color:#3b5bdb}
.top{display:flex;align-items:center;gap:10px;padding:14px 28px;background:#fff;border-bottom:1px solid #e3e6ec}
.logo{width:26px;height:26px;border-radius:7px;background:linear-gradient(135deg,#4c6ef5,#7950f2)}
.brand{font-weight:700;font-size:17px}.who{margin-left:auto;color:#5c6577;font-size:14px}
.card{width:380px;margin:70px auto;background:#fff;border:1px solid #e3e6ec;border-radius:16px;padding:30px}
h1{font-size:22px;margin:0 0 4px}.sub{color:#5c6577;margin:0 0 20px}
label{display:block;font-size:13px;font-weight:600;margin:12px 0 5px}
input[type=email],input[type=password]{width:100%;padding:10px 12px;border:1px solid #cfd4dc;border-radius:9px;font:inherit}
.human{display:flex;align-items:center;gap:12px;margin:18px 0;padding:12px 14px;border:1px solid #cfd4dc;border-radius:9px;background:#fafbfc}
.human input{width:22px;height:22px}.human span{font-weight:600}.human small{margin-left:auto;color:#8a93a6;font-size:11px}
button{width:100%;padding:11px;border:0;border-radius:9px;background:#3b5bdb;color:#fff;font:600 15px inherit;font-family:inherit}
.err{color:#c92a2a;font-size:13px;margin:6px 0 0}
.wrap{max-width:900px;margin:34px auto;padding:0 28px}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:18px 0 22px}
.stat{background:#fff;border:1px solid #e3e6ec;border-radius:14px;padding:16px 18px}
.stat b{display:block;font-size:24px;margin-top:4px}.stat span{color:#5c6577;font-size:13px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e6ec;border-radius:14px;overflow:hidden}
th,td{text-align:left;padding:11px 16px;border-bottom:1px solid #eef0f4}th{font-size:12px;color:#5c6577;text-transform:uppercase;letter-spacing:.04em}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600}
.paid{background:#e6fcf5;color:#087f5b}.due{background:#fff4e6;color:#d9480f}
"""

TOP = '<div class=top><div class=logo></div><div class=brand>Acme Billing</div>%s</div>'


def page(title, body, who=''):
    return f'<!doctype html><meta charset=utf-8><title>{title}</title><style>{CSS}</style>' + TOP.replace('%s', who) + body


LOGIN = page('Sign in - Acme Billing', """<form class=card method=post action=/login>
<h1>Sign in</h1><p class=sub>to your Acme Billing account</p>
<label>Email</label><input type=email name=email value="" autocomplete=off>
<label>Password</label><input type=password name=password>
<div class=human><input type=checkbox name=human id=human><span>Verify you are human</span><small>demo check</small></div>
{err}<button>Sign in</button></form>""")

DASH = page('Dashboard - Acme Billing', """<div class=wrap>
<h1>Dashboard</h1><p class=sub>Signed in as sam@acme.test</p>
<div class=stats><div class=stat><span>Revenue this month</span><b>$48,210</b></div>
<div class=stat><span>Open invoices</span><b>3</b></div><div class=stat><span>Overdue</span><b>$2,900</b></div></div>
<table><tr><th>Invoice</th><th>Customer</th><th>Amount</th><th>Status</th></tr>
<tr><td>INV-1042</td><td>Globex</td><td>$12,400</td><td><span class="pill due">Due Dec 20</span></td></tr>
<tr><td>INV-1041</td><td>Initech</td><td>$2,900</td><td><span class="pill due">Overdue</span></td></tr>
<tr><td>INV-1040</td><td>Umbrella</td><td>$8,750</td><td><span class="pill paid">Paid</span></td></tr>
<tr><td>INV-1039</td><td>Hooli</td><td>$5,300</td><td><span class="pill paid">Paid</span></td></tr>
</table></div>""", '<div class=who>sam@acme.test</div>')


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def signed_in(self):
        c = self.headers.get('Cookie', '')
        return 'acme_sid=persist' in c

    def send(self, body, status=200, headers=()):
        self.send_response(status)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        if self.path.startswith('/logout'):
            return self.send('', 302, [('Set-Cookie', 'acme_sid=; Max-Age=0; Path=/'), ('Location', '/login')])
        if self.path.startswith('/login'):
            return self.send('', 302, [('Location', '/')]) if self.signed_in() else self.send(LOGIN.replace('{err}', ''))
        if not self.signed_in():
            return self.send('', 302, [('Location', '/login')])
        self.send(DASH)

    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0))
        f = urllib.parse.parse_qs(self.rfile.read(n).decode())
        if f.get('email', [''])[0] and f.get('password', [''])[0] and f.get('human'):
            # The session id is stable so a server restart (the VM reboots) still accepts it.
            return self.send('', 303, [('Set-Cookie', 'acme_sid=persist; HttpOnly; Max-Age=2592000; Path=/'), ('Location', '/')])
        self.send(LOGIN.replace('{err}', '<p class=err>Fill in every field and tick the human check.</p>'), 400)


http.server.ThreadingHTTPServer(('0.0.0.0', int(sys.argv[1]) if len(sys.argv) > 1 else 80), H).serve_forever()
