/**
 * End to end on a real QEMU/HVF VM, with no Cua involved. Slow, boots VMs, so it only runs with
 * CUBICLE_REAL_QEMU=1, through heavy-job, and with the environment that proves independence:
 *
 *   python3 ~/.claude/scripts/heavy-job.py --wait -- env -i HOME=<tmp> PATH=/opt/homebrew/bin:/usr/bin:/bin \
 *     CUBICLE_REAL_QEMU=1 CUBICLE_CUA_BIN=/nonexistent/cua CUBICLE_BOUNCER_BIN=... CUBICLE_QEMU_IMAGES=~/.cubicle/images \
 *     bun test test/qemu.integration.test.ts
 *
 * HOME is an empty temp directory (no ~/.cua), `cua` is not on PATH, and a process poller fails the
 * run if any new cua, cua-spacesd, cua-netgw or Cua Spaces process appears while it runs.
 * Only creates computers named cubicle-test-qemu-<rand>*, and removes everything it made.
 */
import { test, expect, describe, afterAll, beforeAll } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'

const REAL = process.env.CUBICLE_REAL_QEMU === '1'
const rand = randomBytes(2).toString('hex')
const NAME = `cubicle-test-qemu-${rand}`
const RESTORED = `${NAME}-r`
const work = process.env.CUBICLE_TEST_WORK ?? mkdtempSync(join(process.env.CUBICLE_TEST_PARENT ?? tmpdir(), 'cubicle-test-qemu-work-'))
if (REAL) {
  process.env.CUBICLE_HOME = join(work, 'home')
  process.env.CUBICLE_QEMU_PREFIX = 'cubicle-test-qemu-'
  process.env.CUBICLE_BACKUP_DIR = join(work, 'backups')
}

const { QemuBackend, QemuTransport, readRecord, vmDirOf, isQemuFor, sha256File, currentBase, imageReferences } = await import('../src/backend/qemu')
const { Vm } = await import('../src/vm')
const { currentUrl, chromeOnBus } = await import('../src/accessibility')
const { closeAllViewers, viewerPort } = await import('../src/backend/qemu-viewer')

const CUA_PROC = /(^|\/)cua( |$)|cua-spacesd|cua-netgw|Cua Spaces|\/\.cua\//i
const psRows = () =>
  Bun.spawnSync(['ps', '-axo', 'pid=,ppid=,command='], { stdout: 'pipe' }).stdout.toString().split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => { const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(l)!; return { pid: m[1]!, ppid: m[2]!, cmd: m[3]! } })
const psAll = () => psRows().map((r) => `${r.pid} ${r.cmd}`)
const baseline = new Set(psRows().filter((r) => CUA_PROC.test(r.cmd)).map((r) => r.pid))
/** new cua processes that descend from this test process (it spawned them) and ones that merely appeared on the Mac (other sessions) */
const seen = new Map<string, string>()
const unrelated = new Map<string, string>()
let poller: ReturnType<typeof setInterval> | null = null
const report: Record<string, unknown> = { name: NAME }
const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`)
const du = (p: string) => Number(Bun.spawnSync(['du', '-sk', p]).stdout.toString().split('\t')[0]) * 1024
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`

const SITE = String.raw`
import http.server, sys
COOKIE, LS = sys.argv[1], sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def page(self, body, extra=None):
        self.send_response(200); self.send_header('Content-Type', 'text/html')
        for k, v in (extra or []): self.send_header(k, v)
        self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        if self.path.startswith('/set'):
            self.page("<html><body>set<script>localStorage.setItem('cubicle_ls', '%s')</script></body></html>" % LS,
                      [('Set-Cookie', 'cubicle_c=%s; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax' % COOKIE)])
        elif self.path.startswith('/check'):
            self.page("<html><body><div id=c>COOKIE=%s</div><div id=l></div><script>document.getElementById('l').textContent='LS='+localStorage.getItem('cubicle_ls')</script></body></html>" % self.headers.get('Cookie', ''))
        else: self.page('<html><body><input autofocus>ok</body></html>')
http.server.HTTPServer(('127.0.0.1', 8765), H).serve_forever()
`

const backend = new QemuBackend()

beforeAll(() => {
  if (!REAL) return
  poller = setInterval(() => {
    const rows = psRows()
    const parent = new Map(rows.map((r) => [r.pid, r.ppid]))
    const ours = (pid: string) => {
      for (let p = pid, i = 0; p && p !== '0' && p !== '1' && i < 30; p = parent.get(p) ?? '', i++) if (p === String(process.pid)) return true
      return false
    }
    for (const r of rows) {
      if (!CUA_PROC.test(r.cmd) || baseline.has(r.pid)) continue
      ;(ours(r.pid) ? seen : unrelated).set(r.pid, r.cmd.slice(0, 200))
    }
  }, 400)
})

afterAll(async () => {
  if (!REAL) return
  if (poller) clearInterval(poller)
  closeAllViewers()
  for (const n of [NAME, RESTORED]) await backend.destroy(n).catch(() => {})
  console.log(`REPORT ${JSON.stringify(report)}`)
  if (process.env.CUBICLE_QEMU_REPORT) writeFileSync(process.env.CUBICLE_QEMU_REPORT, JSON.stringify(report, null, 2) + '\n')
  rmSync(work, { recursive: true, force: true })
})

describe.skipIf(!REAL)('real QEMU computer, no Cua', () => {
  let t: InstanceType<typeof QemuTransport>
  let port = 0
  let pid = 0
  let baseSha = ''
  const cookie = `c${randomBytes(8).toString('hex')}`
  const ls = `l${randomBytes(8).toString('hex')}`

  test('the environment is independent of Cua', () => {
    expect(process.env.CUBICLE_CUA_BIN).toBe('/nonexistent/cua')
    expect(existsSync('/nonexistent/cua')).toBe(false)
    expect(existsSync(join(process.env.HOME!, '.cua'))).toBe(false)
    expect(Bun.which('cua')).toBeNull()
    expect(process.env.HOME).not.toBe('/Users/m')
  })

  test('create: boot from the pinned base image, provision, desktop up', async () => {
    baseSha = (await currentBase()).sha256
    const t0 = Date.now()
    const made = await backend.create(NAME)
    report.create_wall_s = (Date.now() - t0) / 1000
    const rec = readRecord(NAME)!
    report.cold_boot = rec.boot
    log(`created ${NAME} in ${report.create_wall_s}s: ${JSON.stringify(rec.boot)}`)
    expect(made.uid).toBe(rec.uid)
    expect(rec.base.sha256).toBe(baseSha)
    expect(isQemuFor(rec.pid, NAME)).toBe(true)
    port = rec.ssh_port!
    pid = rec.pid!
    t = (await backend.connect(NAME)) as any
    const overlay = JSON.parse(Bun.spawnSync(['/opt/homebrew/bin/qemu-img', 'info', '-U', '--output=json', join(vmDirOf(NAME), 'disk.qcow2')]).stdout.toString())
    report.disk_after_create = { dir_allocated_bytes: du(vmDirOf(NAME)), overlay_actual_bytes: overlay['actual-size'], overlay_virtual_bytes: overlay['virtual-size'] }
    log(`disk after create+provision: ${JSON.stringify(report.disk_after_create)}`)
  })

  test('commands, files and a screenshot over SSH', async () => {
    const out = await t.sh('echo "$(id -un) $(hostname) $(uname -m)"; sudo -n true && echo sudo-ok; DISPLAY=:1 xdpyinfo | grep dimensions')
    expect(out).toContain(`cua ${NAME} aarch64`)
    expect(out).toContain('sudo-ok')
    expect(out).toContain('1280x800')
    const data = new Uint8Array(300_000).map((_, i) => (i * 31 + 7) % 256)
    await t.writeFile(`${t.home}/blob.bin`, data)
    const sha = new Bun.CryptoHasher('sha256').update(data).digest('hex')
    expect(await t.sh(`sha256sum ${t.home}/blob.bin | cut -d' ' -f1`)).toBe(sha)
    expect(new Bun.CryptoHasher('sha256').update(await t.readFile(`${t.home}/blob.bin`)).digest('hex')).toBe(sha)
    const shot = await t.screenshot()
    expect([...shot.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(shot.length).toBeGreaterThan(1000)
    report.screenshot_bytes = shot.length
    const apt = await t.sh('sudo apt-get update 2>&1 | tail -2; apt-mark showhold | tr "\\n" " "', 120_000)
    log(`apt: ${apt.replace(/\n/g, ' | ')}`)
    expect(apt).toMatch(/Fetched|Reading package lists/)
    expect(apt).toContain('chromium')
    expect(await t.sh('cat /etc/cubicle/chromium-version && cubicle-browser version')).toMatch(/^\d+\.\d+\.\d+\.\d+\n\d+$/)
  })

  test('persistent-profile browser launcher, accessibility read, existing code unchanged', async () => {
    await t.writeFile(`${t.home}/site.py`, SITE)
    await t.sh(`(setsid python3 ${t.home}/site.py ${cookie} ${ls} >/dev/null 2>&1 &); sleep 1`)
    expect(await t.sh('cubicle-browser start proof http://127.0.0.1:8765/set')).toMatch(/^started proof \d+$/)
    await Bun.sleep(3000)
    const vm = new Vm(t)
    const url = await currentUrl(vm)
    expect(url).toContain('127.0.0.1:8765')
    expect(await chromeOnBus(vm)).toBe(true)
    await t.sh('cubicle-browser stop proof')
    const dump = await t.sh('cubicle-browser dump proof http://127.0.0.1:8765/check', 90_000)
    expect(dump).toContain(`COOKIE=cubicle_c=${cookie}`)
    expect(dump).toContain(`LS=${ls}`)
  })

  test('takeover viewer: one authenticated loopback URL, real keyboard, clipboard, resize, reconnect', async () => {
    const url = await t.viewerUrl()
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\/[A-Za-z0-9_-]{22}\/vnc\.html\?/)
    const probe = await fetch(url.replace(/\?.*/, ''))
    expect(probe.status).toBe(200)
    if (!process.env.CUBICLE_PLAYWRIGHT_CORE || !process.env.CUBICLE_BROWSER_EXE) {
      log('CUBICLE_PLAYWRIGHT_CORE / CUBICLE_BROWSER_EXE not set: viewer interaction not driven')
      return
    }
    const { driveViewer } = await import('./qemu-viewer-driver')
    const f = await driveViewer(t, url)
    report.viewer = f
    log(`viewer facts: ${JSON.stringify(f)}`)
    expect(f.status).toContain('Connected')
    expect(f.canvas).toEqual([1280, 800])
    expect(f.typed).toBe('A1@@')
    expect(f.typedViaText).toBe('@€ü')
    expect(f.guestClipboardFromPanel).toBe('from-host \u00e4@')
    expect(f.hostPanelFromGuest).toBe('from-guest-@\u00fc')
    expect(f.sshClipboard).toBe('via-ssh-\u00e9')
    expect(f.resized.guest).toContain('1000x700')
    expect(f.resized.canvas).toEqual([1000, 700])
    expect(f.afterReload).toEqual([1000, 700])
    expect(f.reconnected.tunnelAfter).not.toBe('')
    expect(f.reconnected.tunnelAfter).not.toBe(f.reconnected.tunnelBefore)
    expect(f.reconnected.typed).toContain('after-reconnect')
    closeAllViewers()
    expect(viewerPort()).toBeNull()
  })

  test('stop keeps the disk; warm start; the profile survived', async () => {
    const t0 = Date.now()
    await backend.stop(NAME)
    report.stop_s = (Date.now() - t0) / 1000
    expect((await backend.status(NAME)).status).toBe('stopped')
    expect(isQemuFor(pid, NAME)).toBe(false)
    expect(existsSync(join(vmDirOf(NAME), 'c.sock'))).toBe(false)
    await expect(Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })).rejects.toThrow()
    const uid = readRecord(NAME)!.uid
    report.disk_after_stop = du(vmDirOf(NAME))

    const t1 = Date.now()
    await backend.start(NAME)
    report.warm_start_wall_s = (Date.now() - t1) / 1000
    const rec = readRecord(NAME)!
    report.warm_boot = rec.boot
    log(`warm start ${report.warm_start_wall_s}s ${JSON.stringify(rec.boot)}; stop ${report.stop_s}s`)
    expect(rec.uid).toBe(uid)
    expect(rec.pid).not.toBe(pid)
    expect(rec.ssh_port).toBeGreaterThan(1024)
    t = (await backend.connect(NAME)) as any
    expect(await t.sh(`sha256sum ${t.home}/blob.bin | cut -d' ' -f1`)).toHaveLength(64)
    expect(await t.sh('DISPLAY=:1 xdpyinfo | grep dimensions')).toContain('1280x800')
    await t.writeFile(`${t.home}/site.py`, SITE)
    await t.sh(`(setsid python3 ${t.home}/site.py ${cookie} ${ls} >/dev/null 2>&1 &); sleep 1`)
    const after = await t.sh('cubicle-browser dump proof http://127.0.0.1:8765/check', 90_000)
    expect(after).toContain(`COOKIE=cubicle_c=${cookie}`)
    expect(after).toContain(`LS=${ls}`)
    report.profile_survived_restart = true
    report.disk_after_warm_start = du(vmDirOf(NAME))
    pid = rec.pid!
  })

  test('APFS-clone backup of the stopped disk, restore as a new computer with the same profile', async () => {
    await backend.stop(NAME)
    const b = await backend.backup(NAME, join(work, 'backups', 'b1'))
    report.backup = { clone: b.clone, bytes: b.bytes, allocated_bytes: du(b.path) }
    log(`backup: ${JSON.stringify(report.backup)}`)
    expect(b.clone).toBe(true)
    expect(imageReferences().get(readRecord(NAME)!.base.path)).toContain('backup:b1')
    const t0 = Date.now()
    await backend.restore(b.path, RESTORED)
    report.restore_wall_s = (Date.now() - t0) / 1000
    const rt = (await backend.connect(RESTORED)) as any
    await rt.writeFile(`${rt.home}/site.py`, SITE)
    await rt.sh(`(setsid python3 ${rt.home}/site.py ${cookie} ${ls} >/dev/null 2>&1 &); sleep 1`)
    const dump = await rt.sh('cubicle-browser dump proof http://127.0.0.1:8765/check', 90_000)
    expect(dump).toContain(`COOKIE=cubicle_c=${cookie}`)
    expect(await rt.sh('hostname')).toBe(RESTORED)
    await backend.destroy(RESTORED)
    expect(existsSync(vmDirOf(RESTORED))).toBe(false)
  })

  test('destroy leaves no process, port, directory or change to the base image', async () => {
    const dir = vmDirOf(NAME)
    await backend.destroy(NAME)
    expect(existsSync(dir)).toBe(false)
    expect(psAll().filter((l) => l.includes(NAME))).toEqual([])
    await expect(Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })).rejects.toThrow()
    expect(readdirSync(join(process.env.CUBICLE_HOME!, 'vms')).filter((n) => n.startsWith('cubicle-test-qemu-'))).toEqual([])
    const base = await currentBase()
    expect(base.sha256).toBe(baseSha)
    expect(await sha256File(base.path)).toBe(baseSha)
    expect(statSync(base.path).mode & 0o222).toBe(0)
    expect(psAll().filter((l) => /ssh .*cua@127\.0\.0\.1/.test(l) && l.includes(NAME))).toEqual([])
  })

  test('no Cua process appeared and ~/.cua was never needed', () => {
    clearInterval(poller!)
    report.new_cua_processes_unrelated_to_this_run = [...unrelated.values()]
    expect([...seen.values()]).toEqual([])
    expect(existsSync(join(process.env.HOME!, '.cua'))).toBe(false)
  })
})