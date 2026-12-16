"""Fake billing site for the Cubicle demo videos. Runs inside the demo VM as http://app.acme.test.

v1: email, password and a "verify you are human" tick (a stand-in for a CAPTCHA).
v2 (ACME_PASSWORD and ACME_TOTP set, e.g. from /etc/acme.env): email and password, then a
TOTP code, then a dashboard whose trial has ended, an upgrade checkout with a saved test card,
and a receipt. Sign-in sets a 30-day HttpOnly cookie; the paid state survives a reboot.
Usage: python3 acme.py [port]
"""
import base64, hashlib, hmac, http.server, os, struct, sys, time, urllib.parse

V2_PASSWORD = os.environ.get('ACME_PASSWORD')
V2_TOTP = os.environ.get('ACME_TOTP')
V2_USER = 'sam@acme.test'
PAID_FILE = os.environ.get('ACME_STATE', '/var/lib/acme/paid')


def totp(secret, at=None):
    key = base64.b32decode(secret.upper() + '=' * (-len(secret) % 8))
    h = hmac.new(key, struct.pack('>Q', int((at or time.time()) // 30)), hashlib.sha1).digest()
    o = h[-1] & 15
    return '%06d' % ((struct.unpack('>I', h[o:o + 4])[0] & 0x7fffffff) % 1000000)


def paid():
    return os.path.exists(PAID_FILE)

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
input.code{width:100%;padding:12px;border:1px solid #cfd4dc;border-radius:9px;font:600 22px/1 ui-monospace,Menlo,monospace;letter-spacing:.3em;text-align:center}
.banner{display:flex;align-items:center;gap:14px;padding:14px 18px;border-radius:14px;background:#fff4e6;border:1px solid #ffd8a8;color:#7a3c06;margin:18px 0}
.banner b{font-weight:700}.banner a{margin-left:auto;padding:8px 14px;border-radius:9px;background:#3b5bdb;color:#fff;text-decoration:none;font-weight:600;white-space:nowrap}
.ok{background:#e6fcf5;border-color:#96f2d7;color:#0b5c45}
.co{width:440px}.row{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid #eef0f4}.row.total{font-weight:700;font-size:17px;border:0}
.cardbox{display:flex;align-items:center;gap:12px;margin:16px 0;padding:12px 14px;border:1px solid #cfd4dc;border-radius:9px;background:#fafbfc}
.visa{padding:3px 7px;border-radius:5px;background:#1a1f71;color:#fff;font:700 12px/1 sans-serif;letter-spacing:.06em}
.check{width:46px;height:46px;border-radius:50%;background:#e6fcf5;color:#087f5b;display:grid;place-items:center;font-size:26px;margin:0 0 12px}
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


LOGIN2 = page('Sign in - Acme Billing', """<form class=card method=post action=/login>
<h1>Sign in</h1><p class=sub>to your Acme Billing account</p>
<label>Email</label><input type=email name=email value="" autocomplete=off>
<label>Password</label><input type=password name=password>
{err}<button>Continue</button></form>""")

VERIFY = page('Two-step verification - Acme Billing', """<form class=card method=post action=/verify>
<h1>Two-step verification</h1><p class=sub>Enter the 6-digit code from your authenticator app.</p>
<label>Code</label><input class=code name=code inputmode=numeric autocomplete=one-time-code maxlength=6>
{err}<br><br><button>Verify</button></form>""")


def dash2():
    if paid():
        top = '<div class="banner ok"><b>Pro plan</b> &middot; API access restored. Receipt R-1215-0042, $49.00.</div>'
        plan = 'Pro'
    else:
        top = '<div class=banner><span><b>Your trial ended on Dec 14.</b> API requests return 402 until you upgrade.</span><a href=/upgrade>Upgrade to Pro</a></div>'
        plan = 'Trial (ended)'
    return page('Dashboard - Acme Billing', """<div class=wrap>
<h1>Dashboard</h1><p class=sub>Signed in as sam@acme.test</p>""" + top + """
<div class=stats><div class=stat><span>Plan</span><b>""" + plan + """</b></div>
<div class=stat><span>Open invoices</span><b>3</b></div><div class=stat><span>Overdue</span><b>$2,900</b></div></div>
<table><tr><th>Invoice</th><th>Customer</th><th>Amount</th><th>Status</th></tr>
<tr><td>INV-1042</td><td>Globex</td><td>$12,400</td><td><span class="pill due">Due Dec 20</span></td></tr>
<tr><td>INV-1041</td><td>Initech</td><td>$2,900</td><td><span class="pill due">Overdue</span></td></tr>
<tr><td>INV-1040</td><td>Umbrella</td><td>$8,750</td><td><span class="pill paid">Paid</span></td></tr>
</table></div>""", '<div class=who>sam@acme.test</div>')


CHECKOUT = page('Checkout - Acme Billing', """<form class="card co" method=post action=/pay>
<h1>Upgrade to Pro</h1><p class=sub>Billed monthly. Cancel anytime.</p>
<div class=row><span>Acme Pro</span><span>$49.00 / month</span></div>
<div class=row><span>Tax</span><span>$0.00</span></div>
<div class="row total"><span>Due today</span><span>$49.00</span></div>
<div class=cardbox><span class=visa>VISA</span><span>Visa ending in 4242</span><small style="margin-left:auto;color:#8a93a6">test card</small></div>
<button>Pay $49.00</button></form>""", '<div class=who>sam@acme.test</div>')

RECEIPT = page('Receipt - Acme Billing', """<div class="card co"><div class=check>&#10003;</div>
<h1>Payment received</h1><p class=sub>You're on Acme Pro. API access is restored.</p>
<div class=row><span>Amount</span><span>$49.00</span></div>
<div class=row><span>Card</span><span>Visa ending in 4242</span></div>
<div class=row><span>Receipt</span><span>R-1215-0042</span></div>
<br><a href=/>Back to dashboard</a></div>""", '<div class=who>sam@acme.test</div>')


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

    def stage(self):
        return 'acme_step=pw' in self.headers.get('Cookie', '')

    def get2(self):
        p = self.path.split('?')[0]
        if p == '/logout':
            return self.send('', 302, [('Set-Cookie', 'acme_sid=; Max-Age=0; Path=/'), ('Location', '/login')])
        if self.signed_in():
            if p in ('/login', '/verify'):
                return self.send('', 302, [('Location', '/')])
            if p == '/upgrade':
                return self.send('', 302, [('Location', '/receipt')]) if paid() else self.send(CHECKOUT)
            if p == '/receipt':
                return self.send(RECEIPT) if paid() else self.send('', 302, [('Location', '/upgrade')])
            return self.send(dash2())
        if p == '/verify' and self.stage():
            return self.send(VERIFY.replace('{err}', ''))
        if p != '/login':
            return self.send('', 302, [('Location', '/login')])
        self.send(LOGIN2.replace('{err}', ''))

    def post2(self, f):
        p = self.path.split('?')[0]
        if p == '/login':
            if f.get('email', [''])[0] == V2_USER and f.get('password', [''])[0] == V2_PASSWORD:
                return self.send('', 303, [('Set-Cookie', 'acme_step=pw; HttpOnly; Max-Age=600; Path=/'), ('Location', '/verify')])
            return self.send(LOGIN2.replace('{err}', '<p class=err>Wrong email or password.</p>'), 400)
        if p == '/verify' and self.stage():
            code = f.get('code', [''])[0].strip()
            if code in (totp(V2_TOTP), totp(V2_TOTP, time.time() - 30)):
                return self.send('', 303, [('Set-Cookie', 'acme_sid=persist; HttpOnly; Max-Age=2592000; Path=/'), ('Location', '/')])
            return self.send(VERIFY.replace('{err}', '<p class=err>That code didn\'t work. Try the current one.</p>'), 400)
        if p == '/pay' and self.signed_in():
            os.makedirs(os.path.dirname(PAID_FILE), exist_ok=True)
            open(PAID_FILE, 'w').write(time.strftime('%Y-%m-%dT%H:%M:%S'))
            return self.send('', 303, [('Location', '/receipt')])
        self.send('', 303, [('Location', '/login')])

    def do_GET(self):
        if V2_PASSWORD:
            return self.get2()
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
        if V2_PASSWORD:
            return self.post2(f)
        if f.get('email', [''])[0] and f.get('password', [''])[0] and f.get('human'):
            # The session id is stable so a server restart (the VM reboots) still accepts it.
            return self.send('', 303, [('Set-Cookie', 'acme_sid=persist; HttpOnly; Max-Age=2592000; Path=/'), ('Location', '/')])
        self.send(LOGIN.replace('{err}', '<p class=err>Fill in every field and tick the human check.</p>'), 400)


http.server.ThreadingHTTPServer(('0.0.0.0', int(sys.argv[1]) if len(sys.argv) > 1 else 80), H).serve_forever()
