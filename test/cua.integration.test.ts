/**
 * End to end against a real local Cua QEMU VM. Slow (minutes) and uses disk,
 * so it only runs with CUBICLE_REAL_CUA=1:
 *
 *   CUBICLE_REAL_CUA=1 bun test test/cua.integration.test.ts
 *
 * Only creates VMs named cubicle-test-<run>-*, and deletes them at the end.
 * Uses a synthetic cookie on a local test origin inside the VM; never a real site.
 */
import { test, expect, describe, afterAll } from 'bun:test'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tempHome } from './helpers'

const REAL = process.env.CUBICLE_REAL_CUA === '1'
const run = randomBytes(2).toString('hex')
const home = tempHome()
process.env.CUBICLE_HOME = home
process.env.CUBICLE_BACKUP_DIR = join(home, 'backups')
process.env.CUBICLE_CUA_PREFIX = 'cubicle-test-'

const { Ledger } = await import('../src/ledger')
const { Cubicle, NotYours } = await import('../src/service')
const { CuaBackend } = await import('../src/backend/cua')
const { issueToken, callerFromToken, ADMIN } = await import('../src/identity')
const { ComputerUnavailable } = await import('../src/backend/types')
const { stopBrowser } = await import('../src/browser')

const cua = (args: string[]) => {
  const r = Bun.spawnSync(['cua', ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { ok: r.success, out: r.stdout.toString() + r.stderr.toString() }
}
const ourSandboxes = () =>
  (JSON.parse(cua(['--json', 'sandbox', 'ls', '--local']).out || '[]') as any[])
    .map((s) => String(s.name ?? s.id).replace(/^local:/, ''))
    .filter((n) => n.startsWith(`cubicle-test-${run}-`))

const SITE = String.raw`
import http.server, sys
COOKIE, LS = sys.argv[1], sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        open('/home/cua/drsite.log', 'a').write(self.path + '\n')
    def page(self, body, extra=None):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        for k, v in (extra or []): self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body.encode())
    def do_GET(self):
        if self.path.startswith('/set'):
            self.page("<html><body>set<script>localStorage.setItem('cubicle_dr_ls', '%s');"
                      "fetch('/ls-done?v=' + localStorage.getItem('cubicle_dr_ls'))</script></body></html>" % LS,
                      [('Set-Cookie', 'cubicle_dr=%s; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax' % COOKIE)])
        elif self.path.startswith('/check'):
            self.page("<html><body><div id=c>COOKIE=%s</div><div id=l></div><script>"
                      "document.getElementById('l').textContent = 'LS=' + localStorage.getItem('cubicle_dr_ls')"
                      "</script></body></html>" % self.headers.get('Cookie', ''))
        else:
            self.page('ok')
http.server.HTTPServer(('127.0.0.1', 8765), H).serve_forever()
`

const ledger = new Ledger()
const svc = new Cubicle(ledger, { 'cua-qemu': new CuaBackend() }, { defaultBackend: 'cua-qemu', prefix: `cubicle-test-${run}-` })

afterAll(() => {
  if (!REAL) return
  for (const name of ourSandboxes()) cua(['sandbox', 'rm', `local:${name}`, '--force'])
  rmSync(home, { recursive: true, force: true })
})

describe.skipIf(!REAL)('real local QEMU VM', () => {
  const A = callerFromToken(ledger, issueToken(ledger, { name: 'agent-a' }).token, {})
  const B = callerFromToken(ledger, issueToken(ledger, { name: 'agent-b' }).token, {})
  const COOKIE = `c${randomBytes(8).toString('hex')}`
  const LS = `l${randomBytes(8).toString('hex')}`
  const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`)
  let id = ''

  test('create, provision, isolation, stop and reconnect to the same VM', async () => {
    const c = await svc.create(A, 'dr')
    id = c.id
    log(`created ${c.cua_id} uid=${c.cua_uid} chromium=${c.chromium_version}`)
    expect(c.state).toBe('running')
    expect(c.chromium_version).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
    expect(c.disk_paths[0]).toContain(`.cua/vmm/qemu/cubicle-test-${run}-`)

    await expect(svc.use(B, c.id, (vm) => vm.sh('id'))).rejects.toBeInstanceOf(NotYours)

    const held = await svc.use(A, c.id, (vm) => vm.sh('apt-mark showhold; cubicle-browser version; cat /etc/cubicle/chromium-version'))
    expect(held).toContain('chromium')
    log(`pin: ${held.replace(/\n/g, ' | ')}`)

    await svc.use(A, c.id, (vm) => vm.sh(`echo ${run} > ~/marker && sync`))
    await svc.stop(A, c.id)
    expect((await new CuaBackend().status(c.cua_id!)).status).toBe('stopped')
    const back = await svc.use(A, c.id, (vm) => vm.sh('cat ~/marker; cat /proc/uptime'))
    log(`after reconnect: ${back.replace(/\n/g, ' | ')}`)
    expect(back.split('\n')[0]).toBe(run)
    expect(ledger.computer(c.id)!.cua_uid).toBe(c.cua_uid)
    expect(ourSandboxes()).toHaveLength(1)
  }, 20 * 60_000)

  test('persistent profile: HttpOnly cookie and localStorage written with the launcher', async () => {
    await svc.use(A, id, async (vm) => {
      await vm.writeFile('/home/cua/drsite.py', SITE)
      await vm.sh(`rm -f ~/drsite.log; setsid python3 ~/drsite.py ${COOKIE} ${LS} </dev/null >/dev/null 2>&1 & sleep 1; curl -s 127.0.0.1:8765/`)
      const start = await vm.x('cubicle-browser start drtest http://127.0.0.1:8765/set')
      log(`launcher: ${start}`)
      expect(start).toMatch(/^started drtest \d+/)
      // A second start reuses the same instance instead of opening another.
      expect(await vm.x('cubicle-browser start drtest')).toMatch(/^running drtest/)
      for (let i = 0; i < 60; i++) {
        if ((await vm.sh('cat ~/drsite.log 2>/dev/null')).includes(`/ls-done?v=${LS}`)) break
        await Bun.sleep(1000)
      }
      expect(await vm.sh('cat ~/drsite.log')).toContain(`/ls-done?v=${LS}`)
      expect(await stopBrowser(vm, 'drtest')).toBe('stopped drtest')
      const row = await vm.sh(
        `python3 -c "import sqlite3; r = sqlite3.connect('/home/cua/.cubicle/profiles/drtest/Default/Cookies').execute(\\"select name, is_httponly, is_persistent, substr(encrypted_value,1,3), length(value) from cookies where name='cubicle_dr'\\").fetchone(); print(r)"`,
      )
      log(`cookie row: ${row}`)
      expect(row).toBe("('cubicle_dr', 1, 1, b'v10', 0)")
    })
    svc.noteProfile(A, id, 'drtest', { sites: ['127.0.0.1:8765'], last_verified_login: new Date().toISOString() })
  }, 10 * 60_000)

  test('backup, erase, restore: the cookie and localStorage survive and decrypt', async () => {
    const before = ledger.computer(id)!
    const b = await svc.backup(A, id, { leaveStopped: true })
    log(`backup ${b.id} ${b.path} ${(b.bytes / 1024 ** 3).toFixed(2)} GiB logical, clone=${b.clone}`)
    expect(b.clone).toBe(true)
    expect((b.manifest as any).files).toContain('disk.qcow2')

    await svc.erase(A, id, id)
    expect(cua(['sandbox', 'info', before.cua_id!]).out).toMatch(/not found/)
    expect(ourSandboxes()).toHaveLength(0)

    const r = await svc.restore(ADMIN, b.id)
    log(`restored as ${r.cua_id} (was ${before.cua_id}), id ${r.id}, owner ${r.owner}`)
    expect(r.id).toBe(id)
    expect(r.owner).toBe('agent-a')
    expect(r.cua_id).not.toBe(before.cua_id)
    expect(r.profiles.map((p) => p.name)).toContain('drtest')

    const out = await svc.use(A, id, async (vm) => {
      const marker = await vm.sh('cat ~/marker; hostname')
      // A lock from another host, as a crash on the old VM would leave behind.
      await vm.sh('ln -sfn otherhost-99999 ~/.cubicle/profiles/drtest/SingletonLock')
      await vm.sh(`setsid python3 ~/drsite.py ${COOKIE} ${LS} </dev/null >/dev/null 2>&1 & sleep 1`)
      const dom = await vm.x('cubicle-browser dump drtest http://127.0.0.1:8765/check', 90_000)
      const lock = await vm.sh('ls -la ~/.cubicle/profiles/drtest/SingletonLock 2>&1 || true')
      return { marker, dom, lock }
    })
    log(`after restore: marker/hostname=${out.marker.replace(/\n/g, ' | ')}`)
    log(`dom: ${out.dom.replace(/\s+/g, ' ').slice(0, 300)}`)
    expect(out.marker.split('\n')[0]).toBe(run)
    expect(out.dom).toContain(`COOKIE=cubicle_dr=${COOKIE}`)
    expect(out.dom).toContain(`LS=${LS}`)
    expect(out.lock).toMatch(/No such file/)
    await expect(svc.use(B, id, (vm) => vm.sh('id'))).rejects.toBeInstanceOf(NotYours)
  }, 30 * 60_000)

  test('a VM deleted behind Cubicle\'s back is reported, never replaced', async () => {
    const c = ledger.computer(id)!
    expect(cua(['sandbox', 'rm', c.cua_id!, '--force']).ok).toBe(true)
    for (let i = 0; i < 30 && !cua(['sandbox', 'info', c.cua_id!]).out.match(/not found/); i++) await Bun.sleep(1000)
    const err = await svc.use(A, id, (vm) => vm.sh('id')).catch((e) => e)
    log(`error: ${err.message}`)
    expect(err).toBeInstanceOf(ComputerUnavailable)
    expect(err.message).toContain('existing computer unavailable: "dr"')
    expect(ourSandboxes()).toHaveLength(0)
    expect(ledger.computers({ includeErased: true })).toHaveLength(1)
  }, 5 * 60_000)
})
