/**
 * Real QEMU VMs, real Chromium: identity checkout, checkpoint, finish and crash recovery.
 * Slow and heavy. Two backends, same experiments:
 *
 *   CUBICLE_REAL_CUA=1 bun test test/identities.integration.test.ts --timeout 7200000          (cua-qemu backend)
 *   CUBICLE_REAL_QEMU_IDENTITIES=1 bun test test/identities.integration.test.ts --timeout 7200000  (qemu backend, no Cua)
 *
 * The qemu run must be started with Cua out of the path, exactly like test/qemu.integration.test.ts:
 *
 *   python3 ~/.claude/scripts/heavy-job.py --wait -- env -i HOME=<empty tmp dir> PATH=/opt/homebrew/bin:/usr/bin:/bin \
 *     CUBICLE_REAL_QEMU_IDENTITIES=1 CUBICLE_CUA_BIN=/nonexistent/cua CUBICLE_QEMU_IMAGES=~/.cubicle/images \
 *     CUBICLE_BOUNCER_BIN=... bun test test/identities.integration.test.ts --timeout 7200000
 *
 * It asserts that environment and fails if any new Cua process that descends from the test appears.
 * Creates and deletes only VMs named cubicle-test-idn<run>-*. Synthetic cookies and a local fixture only:
 * no real site, no real account, no real browser profile. Results are logged as "RESULT ..." lines.
 */
import { test, expect, describe, afterAll } from 'bun:test'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Database } from 'bun:sqlite'

const QEMU = process.env.CUBICLE_REAL_QEMU_IDENTITIES === '1'
const REAL = process.env.CUBICLE_REAL_CUA === '1' || QEMU
const BACKEND = QEMU ? 'qemu' : 'cua-qemu'
const run = randomBytes(2).toString('hex')
const prefix = `cubicle-test-idn${run}-`
const home = REAL ? mkdtempSync(join(tmpdir(), 'cubicle-idn-real-')) : tmpdir()
const keyFile = join(home, 'key.txt')
const holdsFile = join(home, 'migration-holds.json')
if (REAL) {
  Bun.spawnSync(['age-keygen', '-o', keyFile])
  writeFileSync(join(home, 'recipient.txt'), Bun.spawnSync(['age-keygen', '-y', keyFile]).stdout.toString().trim() + '\n')
  Object.assign(process.env, {
    CUBICLE_HOME: home,
    CUBICLE_CUA_PREFIX: prefix,
    CUBICLE_ARCHIVE_RECIPIENT_FILE: join(home, 'recipient.txt'),
    CUBICLE_ARCHIVE_IDENTITY: keyFile,
    CUBICLE_HOLDS_FILE: holdsFile,
    CUBICLE_BACKEND: BACKEND,
    CUBICLE_TEST_BACKEND: BACKEND,
  })
  if (QEMU) {
    process.env.CUBICLE_QEMU_PREFIX = 'cubicle-test-'
    // proof that Cua is not in the path (the same environment test/qemu.integration.test.ts demands)
    if (process.env.CUBICLE_CUA_BIN !== '/nonexistent/cua') throw new Error('qemu run needs CUBICLE_CUA_BIN=/nonexistent/cua')
    if (!process.env.CUBICLE_QEMU_IMAGES) throw new Error('qemu run needs CUBICLE_QEMU_IMAGES (HOME is empty on purpose)')
    if (existsSync(join(process.env.HOME ?? '/', '.cua')) || Bun.which('cua') || process.env.HOME === '/Users/m') throw new Error('qemu run needs an empty HOME and no cua on PATH')
  }
}

const { Ledger } = await import('../src/ledger')
const { Cubicle, holdCheckFor } = await import('../src/service')
const { CuaBackend } = await import('../src/backend/cua')
const { QemuBackend, vmsRoot } = await import('../src/backend/qemu')
const { issueToken, callerFromToken } = await import('../src/identity')
const makeBackend = () => (QEMU ? new QemuBackend() : new CuaBackend())

const CUA_PROC = /(^|\/)cua( |$)|cua-spacesd|cua-netgw|Cua Spaces|\/\.cua\//i
const psRows = () =>
  Bun.spawnSync(['ps', '-axo', 'pid=,ppid=,command='], { stdout: 'pipe' }).stdout.toString().split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => { const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(l)!; return { pid: m[1]!, ppid: m[2]!, cmd: m[3]! } })
const cuaBaseline = new Set(psRows().filter((r) => CUA_PROC.test(r.cmd)).map((r) => r.pid))
const cuaSeen = new Map<string, string>()
let cuaPoller: ReturnType<typeof setInterval> | null = null
if (QEMU) {
  cuaPoller = setInterval(() => {
    const rows = psRows()
    const parent = new Map(rows.map((r) => [r.pid, r.ppid]))
    const ours = (pid: string) => {
      for (let p = pid, i = 0; p && p !== '0' && p !== '1' && i < 30; p = parent.get(p) ?? '', i++) if (p === String(process.pid)) return true
      return false
    }
    for (const r of rows) if (CUA_PROC.test(r.cmd) && !cuaBaseline.has(r.pid) && ours(r.pid)) cuaSeen.set(r.pid, r.cmd.slice(0, 200))
  }, 400)
}

const cua = (args: string[]) => {
  const r = Bun.spawnSync(['cua', ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { ok: r.success, out: r.stdout.toString() + r.stderr.toString() }
}
const ourSandboxes = () =>
  QEMU
    ? [
        ...(existsSync(vmsRoot()) ? readdirSync(vmsRoot()) : []),
        ...psRows().map((r) => / -name (cubicle-test-idn\S+)/.exec(r.cmd)?.[1] ?? '').filter(Boolean),
      ].filter((n) => n.startsWith(prefix))
    : (JSON.parse(cua(['--json', 'sandbox', 'ls', '--local']).out || '[]') as any[]).map((s) => String(s.name ?? s.id).replace(/^local:/, '')).filter((n) => n.startsWith(prefix))
const gone = async (handle: string) => {
  for (let i = 0; i < 30; i++) {
    if (!ourSandboxes().includes(handle.replace(/^local:/, ''))) return true
    await Bun.sleep(1000)
  }
  return false
}

const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`)
const result = (s: string) => console.log(`RESULT ${s}`)

const ledger = REAL ? new Ledger() : (undefined as any)
const holds = () => (existsSync(holdsFile) ? JSON.parse(await_read(holdsFile)).holds : {})
function await_read(f: string) {
  return require('node:fs').readFileSync(f, 'utf8')
}
/** The hold list the real holdFor reads: only this run's own VM is listed, as migratable. */
function listAsMigratable(c: { cua_id: string | null; cua_uid: string | null }) {
  const name = c.cua_id!.replace(/^local:/, '')
  const h = holds()
  h[name] = { id: name, uid: c.cua_uid, verdict: 'migratable', reasons: ['test VM of this run'] }
  writeFileSync(holdsFile, JSON.stringify({ version: 1, generated_at: new Date().toISOString(), generated_at_ms: Date.now(), holds: h }))
}
const mkSvc = () =>
  new Cubicle(ledger, { [BACKEND]: makeBackend() }, {
    defaultBackend: BACKEND,
    prefix,
    lockOpts: { ttlMs: 8000 },
    holdCheck: holdCheckFor(holdsFile),
  })
const svc = REAL ? mkSvc() : (undefined as any)

afterAll(async () => {
  if (!REAL) return
  if (cuaPoller) clearInterval(cuaPoller)
  if (QEMU) {
    const b = new QemuBackend()
    for (const name of new Set(ourSandboxes())) await b.destroy(name).catch(() => {})
    if (cuaSeen.size) console.log('CUA PROCESSES SEEN', [...cuaSeen.values()])
  } else for (const name of ourSandboxes()) cua(['sandbox', 'rm', `local:${name}`, '--force'])
  rmSync(home, { recursive: true, force: true })
})
// (the REAL guard above keeps a normal `bun test` from creating or deleting anything here)

const FIXTURE = String.raw`
import http.server, sys, urllib.parse
TOKEN = sys.argv[1]
LOG = '/home/cua/fixture.log'
JS = """
const idbGet = () => new Promise(res => { const r = indexedDB.open('fxdb', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onerror = () => res('err');
  r.onsuccess = () => { const g = r.result.transaction('s').objectStore('s').get('k'); g.onsuccess = () => res(g.result || 'none'); g.onerror = () => res('err') } });
const idbPut = v => new Promise(res => { const r = indexedDB.open('fxdb', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onerror = () => res('err');
  r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put(v, 'k'); tx.oncomplete = () => res('ok') } });
const q = o => '/report?' + new URLSearchParams(o).toString();
"""
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *a): pass
    def send(self, body, ctype='text/html', headers=()):
        self.send_response(200); self.send_header('Content-Type', ctype)
        for k, v in headers: self.send_header(k, v)
        self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == '/login':
            self.send("<h1>login</h1><script>" + JS + """
              localStorage.setItem('fx_ls', 'ls-""" + TOKEN[:8] + """');
              (async () => {
                await idbPut('idb-""" + TOKEN[:8] + """');
                const reg = await navigator.serviceWorker.register('/sw.js');
                await navigator.serviceWorker.ready;
                await new Promise(r => setTimeout(r, 1500));
                await fetch(q({step: 'login-done'}));
              })();</script>""", headers=[('Set-Cookie', 'sid=' + TOKEN + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax')])
        elif u.path == '/sw.js':
            self.send("self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open('fxmarker').then(c => c.put('/m', new Response('sw-marker')))) });"
                      "self.addEventListener('activate', e => e.waitUntil(clients.claim()));", 'application/javascript')
        elif u.path == '/check':
            auth = 'yes' if ('sid=' + TOKEN) in (self.headers.get('Cookie') or '') else 'no'
            self.send("<h1>AUTH=" + auth + "</h1><script>" + JS + """
              (async () => {
                const regs = await navigator.serviceWorker.getRegistrations();
                const c = await caches.open('fxmarker'); const m = await c.match('/m');
                await fetch(q({step: 'check', auth: '""" + auth + """', ls: localStorage.getItem('fx_ls') || 'none', idb: await idbGet(), sw: String(regs.length), cs: m ? await m.text() : 'none'}));
              })();</script>""")
        elif u.path == '/report':
            open(LOG, 'a').write(u.query + '\n'); self.send('ok')
        else:
            self.send('ok')
http.server.HTTPServer(('127.0.0.1', 8765), H).serve_forever()
`

const FIXTURE2 = String.raw`
import http.server, urllib.parse
state = {'current': 1, 'seen': set(), 'revoked': False}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *a): pass
    def send(self, body, headers=()):
        self.send_response(200); self.send_header('Content-Type', 'text/html')
        for k, v in headers: self.send_header(k, v)
        self.end_headers(); self.wfile.write(body.encode())
    def cookie(self, name):
        for part in (self.headers.get('Cookie') or '').split(';'):
            k, _, v = part.strip().partition('=')
            if k == name: return v
    def do_GET(self):
        p = urllib.parse.urlparse(self.path).path
        if p == '/ping': self.send('pong')
        elif p == '/tol/login': self.send('<h1>login</h1>', [('Set-Cookie', 'tol=TOLERANT; Path=/; Max-Age=31536000; HttpOnly')])
        elif p == '/tol/check': self.send('<h1>TOL_AUTH=' + ('yes' if self.cookie('tol') == 'TOLERANT' else 'no') + '</h1>')
        elif p == '/rot/login': self.send('<h1>login</h1>', [('Set-Cookie', 'rot=T1; Path=/; Max-Age=31536000; HttpOnly')])
        elif p == '/rot/check':
            v = self.cookie('rot')
            if state['revoked']: self.send('<h1>ROT_AUTH=no-revoked</h1>')
            elif v == 'T%d' % state['current']:
                state['seen'].add(v); state['current'] += 1
                self.send('<h1>ROT_AUTH=yes</h1>', [('Set-Cookie', 'rot=T%d; Path=/; Max-Age=31536000; HttpOnly' % state['current'])])
            elif v in state['seen']:
                state['revoked'] = True; self.send('<h1>ROT_AUTH=no-replay-revoked</h1>')
            else: self.send('<h1>ROT_AUTH=no</h1>')
        else: self.send('ok')
http.server.HTTPServer(('127.0.0.1', 8766), H).serve_forever()
`
const SESSION_FIXTURE = String.raw`
import http.server
LOG = '/home/cua/session-fixture.log'
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *a): pass
    def send(self, body, headers=()):
        self.send_response(200); self.send_header('Content-Type', 'text/html')
        for k, v in headers: self.send_header(k, v)
        self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        c = self.headers.get('Cookie') or ''
        if self.path.startswith('/seed') and not self.path.startswith('/seeded'):
            self.send("<h1>seed</h1><script>localStorage.setItem('sf_ls','present');fetch('/seeded')</script>", [
                ('Set-Cookie', 'sf_session=synthetic-proof; HttpOnly; Path=/; SameSite=Lax'),
                ('Set-Cookie', 'sf_durable=synthetic-durable; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000')])
        elif self.path.startswith('/check'):
            self.send("<h1>check</h1><script>fetch('/report?ls=' + localStorage.getItem('sf_ls') + '&session=%s&durable=%s')</script>" % (
                'yes' if 'sf_session=synthetic-proof' in c else 'no', 'yes' if 'sf_durable=synthetic-durable' in c else 'no'))
        elif self.path.startswith('/seeded'):
            open(LOG, 'a').write('step=seeded\n'); self.send('ok')
        elif self.path.startswith('/report'):
            open(LOG, 'a').write('step=check&' + self.path.split('?', 1)[1] + '\n'); self.send('ok')
        else: self.send('ok')
http.server.HTTPServer(('127.0.0.1', 8765), H).serve_forever()
`
const SYNTH_PROFILE = String.raw`
import sqlite3, os
d = os.path.expanduser('~/.cubicle/profiles/main'); os.makedirs(d + '/Default/Network', exist_ok=True)
open(d + '/Local State', 'w').write('{}'); open(d + '/Default/Preferences', 'w').write('{}')
c = sqlite3.connect(d + '/Default/Network/Cookies'); c.execute('create table cookies (host_key text, name text, value text)')
c.execute("insert into cookies values ('.example.test', 'synthetic_session', ?)", (os.environ['SYNTH'],)); c.commit(); c.close()
os.makedirs(os.path.expanduser('~/work/output'), exist_ok=True); open(os.path.expanduser('~/work/output/f.txt'), 'w').write(os.environ['SYNTH'])
`

describe.skipIf(!REAL)('real VMs: identity checkout, finish, concurrent copies, crash recovery', () => {
  const A = REAL ? callerFromToken(ledger, issueToken(ledger, { name: 'agent-a' }).token, {}) : (undefined as any)
  const TOKEN = `t${randomBytes(8).toString('hex')}`
  const id = (c: { id: string }) => c.id
  const shIn = (c: { id: string }, cmd: string, ms = 60_000) => svc.use(A, c.id, (vm: any) => vm.sh(cmd, ms))
  const launcher = (c: { id: string }, cmd: string) => svc.use(A, c.id, (vm: any) => vm.x(`cubicle-browser ${cmd}`, 120_000))
  const startFixture = (c: { id: string }) =>
    svc.use(A, c.id, async (vm: any) => {
      await vm.writeFile('/home/cua/fixture.py', FIXTURE)
      await vm.sh(`rm -f ~/fixture.log; setsid python3 ~/fixture.py ${TOKEN} </dev/null >/dev/null 2>&1 & sleep 1; curl -s 127.0.0.1:8765/ping`)
    })
  const waitReport = async (c: { id: string }, step: string, ms = 90_000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const lines = (await shIn(c, 'cat ~/fixture.log 2>/dev/null')).split('\n').filter((l: string) => l.includes(`step=${step}`))
      if (lines.length) return Object.fromEntries(new URLSearchParams(lines.at(-1)))
      await Bun.sleep(1500)
    }
    throw new Error(`no ${step} report from the page within ${ms} ms`)
  }
  const extract = (bundle: string) => {
    const dir = mkdtempSync(join(home, 'x-'))
    const p = Bun.spawnSync(['bash', '-c', `age -d -i ${keyFile} "${bundle}" | tar -xzf - -C "${dir}"`])
    if (p.exitCode !== 0) throw new Error('cannot decrypt ' + bundle)
    return dir
  }

  let identityId = ''
  let generation1 = ''

  test('(a) A signs into a localhost HTTPS-free fixture (HttpOnly cookie, localStorage, IndexedDB, service worker) and writes a project file; finish A; its VM is gone; B from the identity is authenticated and has the file', async () => {
    svc.createIdentity(A, 'exp-id')
    const a = await svc.create(A, 'exp-a', { identity: 'exp-id', project: 'exp-proj' })
    listAsMigratable(a)
    log(`A ${a.cua_id} chromium=${a.chromium_version}`)
    await startFixture(a)
    await shIn(a, `mkdir -p ~/work/output && echo "result-${TOKEN}" > ~/work/output/result.txt`)
    log('A browser start: ' + (await launcher(a, 'start main http://127.0.0.1:8765/login')).trim())
    const done = await waitReport(a, 'login-done')
    log('A login page done: ' + JSON.stringify(done))
    await launcher(a, 'start main http://127.0.0.1:8765/check')
    const pre = await waitReport(a, 'check')
    result(`(a) A before finish: ${JSON.stringify(pre)}`)
    expect(pre.auth).toBe('yes')
    svc.noteProfile(A, a.id, 'main', { path: '/home/cua/.cubicle/profiles/main', sites: ['127.0.0.1:8765'], last_verified_login: new Date().toISOString() })

    const t0 = Date.now()
    const fin = await svc.finish(A, a.id)
    result(`(a) finish ${JSON.stringify(fin)} in ${Date.now() - t0} ms`)
    expect(fin.state).toBe('retired')
    expect(await gone(a.cua_id!)).toBe(true)
    result(`(a) A's VM ${a.cua_id} is gone: ${!ourSandboxes().includes(a.cua_id!.replace(/^local:/, ''))}`)
    identityId = ledger.computer(a.id)!.identity_id!
    generation1 = ledger.identity(identityId)!.default_version!
    const v = ledger.version('identity', generation1)!
    result(`(a) generation 1: ${v.bytes} bytes, validation=${v.validation}, members=${(v.manifest as any).members}`)
    const names = Bun.spawnSync(['bash', '-c', `age -d -i ${keyFile} "${v.bundle_path}" | tar -tzf -`]).stdout.toString()
    for (const k of ['Service Worker', 'IndexedDB', 'Local Storage', 'Network/Cookies']) result(`(a) bundle has ${k}: ${names.includes(k)}`)

    // B: a different fresh VM from the same identity
    const b = await svc.create(A, 'exp-b', { identity: 'exp-id', project: 'exp-proj' })
    listAsMigratable(b)
    expect(b.id).not.toBe(a.id)
    expect(await shIn(b, 'cat ~/work/output/result.txt')).toContain(`result-${TOKEN}`)
    result('(a) B has the project file result.txt')
    await startFixture(b)
    await launcher(b, 'start main http://127.0.0.1:8765/check')
    const post = await waitReport(b, 'check')
    result(`(a) B after restore, no password entered: ${JSON.stringify(post)}`)
    expect(post.auth).toBe('yes')
    expect(post.ls).toBe(`ls-${TOKEN.slice(0, 8)}`)
    expect(post.idb).toBe(`idb-${TOKEN.slice(0, 8)}`)
    result(`(a) service worker registered in B: sw=${post.sw}, CacheStorage marker=${post.cs}`)
    expect(post.sw).toBe('1')
    expect(post.cs).toBe('sw-marker')
    await svc.finish(A, b.id)
    expect(await gone(b.cua_id!)).toBe(true)
  }, 90 * 60_000)

  test('(b) two computers run at once from one generation; two private copies of it hit one fixture that tolerates copies and one that rotates and revokes', async () => {
    // A signs in to a tolerant and a rotating fixture served inside the VM.
    svc.createIdentity(A, 'conc-id')
    const a = await svc.create(A, 'conc-a', { identity: 'conc-id' })
    listAsMigratable(a)
    await svc.use(A, a.id, async (vm: any) => {
      await vm.writeFile('/home/cua/fx2.py', FIXTURE2)
      await vm.sh('setsid python3 ~/fx2.py </dev/null >/dev/null 2>&1 & sleep 1; curl -s 127.0.0.1:8766/ping')
    })
    const base = 'http://127.0.0.1:8766'
    await launcher(a, `start main ${base}/tol/login`)
    await Bun.sleep(4000)
    await launcher(a, `start main ${base}/rot/login`)
    await Bun.sleep(4000)
    svc.noteProfile(A, a.id, 'main', { path: '/home/cua/.cubicle/profiles/main', sites: ['fixture'] })
    await svc.finish(A, a.id)
    expect(await gone(a.cua_id!)).toBe(true)

    // two real computers from the same generation, both running at the same time
    const [b, c] = await Promise.all([svc.create(A, 'conc-b', { identity: 'conc-id' }), svc.create(A, 'conc-c', { identity: 'conc-id' })])
    listAsMigratable(b)
    listAsMigratable(c)
    const bv = ledger.computer(b.id)!.base_version
    expect(ledger.computer(c.id)!.base_version).toBe(bv)
    expect((await makeBackend().status(b.cua_id!)).status).toBe('running')
    expect((await makeBackend().status(c.cua_id!)).status).toBe('running')
    result(`(b) B and C are two different VMs (${b.cua_id}, ${c.cua_id}), both running, both started from generation ${bv}`)
    const files = await Promise.all([b, c].map((x) => shIn(x, 'ls ~/.cubicle/profiles/main/Local\\ State && ls -d ~/.cubicle/profiles/main/Default/IndexedDB ~/.cubicle/profiles/main/Default/Service\\ Worker')))
    result(`(b) both VMs hold their own private copy of the profile: ${files.every((f: string) => f.includes('Local State'))}`)

    // Chromium cannot share one live profile directory, so the second copy is a private directory of the same generation, as a second VM would have.
    // The fixture is one server, as a real site is one server for both copies.
    await svc.use(A, b.id, async (vm: any) => {
      await vm.writeFile('/home/cua/fx2.py', FIXTURE2)
      await vm.sh('setsid python3 ~/fx2.py </dev/null >/dev/null 2>&1 & sleep 1; curl -s 127.0.0.1:8766/ping')
    })
    await shIn(b, 'cp -a ~/.cubicle/profiles/main ~/.cubicle/profiles/copy2 && rm -f ~/.cubicle/profiles/copy2/SingletonLock ~/.cubicle/profiles/copy2/SingletonSocket ~/.cubicle/profiles/copy2/SingletonCookie')
    const check = async (profile: string, path: string) => {
      const dom = await launcher(b, `dump ${profile} ${base}${path}`)
      return dom.match(/(?:TOL|ROT)_AUTH=[a-z-]+/)?.[0] ?? `unreadable: ${dom.slice(0, 120)}`
    }
    const res = {
      tolerant_copy1: await check('main', '/tol/check'),
      tolerant_copy2: await check('copy2', '/tol/check'),
      rotating_copy1: await check('main', '/rot/check'),
      rotating_copy2_stale_token: await check('copy2', '/rot/check'),
      rotating_copy1_after: await check('main', '/rot/check'),
    }
    result(`(b) one server, two copies of one generation: ${JSON.stringify(res)}`)
    expect(res.tolerant_copy1).toBe('TOL_AUTH=yes')
    expect(res.tolerant_copy2).toBe('TOL_AUTH=yes')
    expect(res.rotating_copy1).toBe('ROT_AUTH=yes')
    expect(res.rotating_copy2_stale_token).not.toBe('ROT_AUTH=yes')
    expect(res.rotating_copy1_after).not.toBe('ROT_AUTH=yes')
    result('(b) expected difference, not a copying bug: the tolerant site accepts every copy; the rotating site (refresh-token-rotation style, RFC 9700 4.14.2) revoked the session when the second copy presented the rotated-out token, signing both copies out')

    // both branches checkpoint in parallel and are kept; the later sequence is the default
    await shIn(b, 'rm -rf ~/.cubicle/profiles/copy2')
    await Promise.all([svc.checkpoint(A, b.id), svc.checkpoint(A, c.id)])
    const idn = ledger.identity(ledger.computer(b.id)!.identity_id!)!
    const versions = ledger.versions('identity', idn.id)
    result(`(b) generations after two parallel checkpoints on real VMs: ${versions.map((v: any) => `g${v.generation}@seq${v.seq}${v.id === idn.default_version ? '*' : ''}`).join(' ')} (* default)`)
    expect(versions.length).toBe(3)
    await svc.finish(A, b.id)
    await svc.finish(A, c.id)
    expect(await gone(b.cua_id!)).toBe(true)
    expect(await gone(c.cua_id!)).toBe(true)
  }, 120 * 60_000)
  test('(d) a session cookie (no Expires/Max-Age) set in A is still sent by B after finish and checkout; without the restore policy it is not', async () => {
    svc.createIdentity(A, 'sess-id')
    const a = await svc.create(A, 'sess-a', { identity: 'sess-id' })
    listAsMigratable(a)
    const POLICY = '/etc/chromium/policies/managed/cubicle.json'
    expect(await shIn(a, `cat ${POLICY}`)).toContain('"RestoreOnStartup":1')
    const fixture = (c: { id: string }) =>
      svc.use(A, c.id, async (vm: any) => {
        await vm.writeFile('/home/cua/sf.py', SESSION_FIXTURE)
        await vm.sh('rm -f ~/session-fixture.log; setsid python3 ~/sf.py </dev/null >/dev/null 2>&1 & sleep 1; curl -s 127.0.0.1:8765/ping')
      })
    const report = async (c: { id: string }, step: string) => {
      const t0 = Date.now()
      while (Date.now() - t0 < 90_000) {
        const lines = (await shIn(c, 'cat ~/session-fixture.log 2>/dev/null')).split('\n').filter((l: string) => l.includes('step=' + step))
        if (lines.length) return Object.fromEntries(new URLSearchParams(lines.at(-1)))
        await Bun.sleep(1500)
      }
      throw new Error('no ' + step + ' report within 90 s')
    }
    await fixture(a)

    // Control: the same browser, same fixture, on a profile run WITHOUT the policy. This is the root cause: Chromium
    // does not write session cookies to disk and drops them at the next start.
    await shIn(a, `sudo mv ${POLICY} /tmp/cubicle-policy.off`)
    await launcher(a, 'start control http://127.0.0.1:8765/seed')
    await report(a, 'seeded')
    await launcher(a, 'stop control')
    await shIn(a, 'rm -f ~/session-fixture.log')
    await launcher(a, 'start control http://127.0.0.1:8765/check')
    const ctrl = await report(a, 'check')
    await launcher(a, 'stop control')
    result(`(d) control without the policy, same VM restart: ${JSON.stringify(ctrl)}`)
    expect(ctrl.session).toBe('no')
    expect(ctrl.durable).toBe('yes')
    await shIn(a, `sudo mv /tmp/cubicle-policy.off ${POLICY}`)

    // The real flow: seed in A under the policy, finish A, check in B.
    await shIn(a, 'rm -f ~/session-fixture.log')
    await launcher(a, 'start main http://127.0.0.1:8765/seed')
    await report(a, 'seeded')
    svc.noteProfile(A, a.id, 'main', { path: '/home/cua/.cubicle/profiles/main', sites: ['127.0.0.1:8765'], last_verified_login: new Date().toISOString() })
    const fin = await svc.finish(A, a.id)
    result(`(d) finish A: ${JSON.stringify(fin)}`)
    expect((fin.saved.identity as any).session_cookies).toBeUndefined()
    expect(await gone(a.cua_id!)).toBe(true)

    const b = await svc.create(A, 'sess-b', { identity: 'sess-id' })
    listAsMigratable(b)
    await fixture(b)
    await launcher(b, 'start main http://127.0.0.1:8765/check')
    const got = await report(b, 'check')
    result(`(d) B after checkout: ${JSON.stringify(got)}`)
    expect(got.session).toBe('yes')
    expect(got.durable).toBe('yes')
    expect(got.ls).toBe('present')
    await svc.finish(A, b.id)
    expect(await gone(b.cua_id!)).toBe(true)
  }, 90 * 60_000)
  for (const point of ['checkpoint:after-bundle', 'checkpoint:after-commit', 'retire:after-destroy']) {
    test(`(c) host worker SIGKILLed at ${point}: the last committed generation and the files survive and the sweep completes it`, async () => {
      const n = point.replace(/\W/g, '')
      const synth = `synthetic-${point}-${randomBytes(3).toString('hex')}`
      svc.createIdentity(A, `kid-${n}`)
      const k = await svc.create(A, `kill-${n}`.slice(0, 30), { identity: `kid-${n}`, project: `kprj-${n}` })
      listAsMigratable(k)
      await svc.use(A, k.id, async (vm: any) => {
        await vm.writeFile('/home/cua/synth.py', SYNTH_PROFILE)
        await vm.sh(`SYNTH=${synth} python3 ~/synth.py`)
      })
      const idn = ledger.identity(ledger.computer(k.id)!.identity_id!)!
      const prj = ledger.project(ledger.computer(k.id)!.project_id!)!
      const worker = Bun.spawn(['bun', join(import.meta.dir, 'fixtures/finish-worker.ts'), k.id, point], { env: { ...process.env, CUBICLE_TEST_LEASE_MS: '8000' }, stdout: 'pipe', stderr: 'pipe' })
      const code = await worker.exited
      result(`(c) ${point}: worker exit code ${code}, signal ${worker.signalCode}`)
      expect(worker.signalCode).toBe('SIGKILL')
      const row = ledger.computer(k.id)!
      const committed = ledger.versions('identity', idn.id).length
      const vmUp = ourSandboxes().includes(k.cua_id!.replace(/^local:/, ''))
      result(`(c) ${point}: after the kill: committed generations=${committed}, VM exists=${vmUp}, retire_state=${row.retire_state}, bundle files=${existsSync(join(home, 'identities', idn.id)) ? readdirSync(join(home, 'identities', idn.id)).length : 0}`)
      if (point === 'checkpoint:after-bundle') {
        expect(committed).toBe(0)
        expect(vmUp).toBe(true)
      }
      if (point === 'checkpoint:after-commit') {
        expect(committed).toBe(1)
        expect(vmUp).toBe(true)
      }
      if (point === 'retire:after-destroy') {
        expect(committed).toBe(1)
        expect(vmUp).toBe(false)
        expect(row.retire_state).toBe('deleting')
      }
      await Bun.sleep(9_000) // the dead process's lease lapses
      const out = await mkSvc().reconcile()
      result(`(c) ${point}: sweep reconcile -> ${JSON.stringify(out.map((o) => o.action))}`)
      expect(ledger.computer(k.id)!.retire_state).toBe('retired')
      expect(await gone(k.cua_id!)).toBe(true)
      const versions = ledger.versions('identity', idn.id)
      expect(versions.length).toBe(1)
      const dir = extract(versions[0]!.bundle_path!)
      const db = new Database(join(dir, '.cubicle/profiles/main/Default/Network/Cookies'), { readonly: true })
      const cookie = (db.query('select value from cookies').get() as any).value
      db.close()
      const wdir = extract(ledger.versions('workspace', prj.id)[0]!.bundle_path!)
      const file = await Bun.file(join(wdir, 'work/output/f.txt')).text()
      result(`(c) ${point}: the saved generation holds the synthetic cookie (${cookie === synth}) and the project file (${file === synth})`)
      expect(cookie).toBe(synth)
      expect(file).toBe(synth)
      expect((await mkSvc().reconcile()).length).toBe(0)
    }, 40 * 60_000)
  }
  test('Cua stayed out of the path: no Cua process descended from this run (qemu backend only)', () => {
    if (!QEMU) return
    expect([...cuaSeen.values()]).toEqual([])
    result('no Cua process appeared under this test run; HOME was an empty directory, CUBICLE_CUA_BIN=/nonexistent/cua, no cua on PATH')
  })
})