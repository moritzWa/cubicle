/**
 * macOS (Lume) computers driven directly. Everything runs against a fake
 * `lume` executable, a fake ssh and a fake `lume serve` HTTP API, and proves
 * the backend never calls the `cua` CLI or reads Cua's records. No VM on this
 * Mac is touched. A real run against a named VM is test/lume-direct.real.test.ts.
 */
import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LumeDirectBackend, LumeDirectTransport, extractJson, lumeUid, managedLumeSshKey } from '../src/backend/lume-direct'
import { driverKey, keyPress } from '../src/backend/keys'
import { keyPress as legacyKeyPress } from '../src/backend/lume'
import { parseVncUrl, setVncViewer, type VncTarget } from '../src/backend/viewer'
import { Ledger } from '../src/ledger'
import { Cubicle } from '../src/service'
import { ADMIN } from '../src/identity'
import { cutover } from '../src/backend/lume-direct-cutover'
import { newId } from '../src/ledger'

describe('key chords for the Cua Driver', () => {
  test('modifiers and named keys are a press_key, a lone character typed text', () => {
    expect(driverKey('Return')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: 'return' } })
    expect(driverKey('cmd+space')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: 'space', modifiers: ['cmd'] } })
    expect(driverKey('ctrl+shift+L')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: 'l', modifiers: ['ctrl', 'shift'] } })
    expect(driverKey('alt+Tab')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: 'tab', modifiers: ['option'] } })
    expect(driverKey('F5')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: 'f5' } })
    expect(driverKey('BackSpace')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: 'delete' } })
    expect(driverKey('cmd+1')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: '1', modifiers: ['cmd'] } })
    expect(driverKey('cmd+minus')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: '-', modifiers: ['cmd'] } })
    expect(driverKey('@')).toEqual({ tool: 'type_text', args: { scope: 'desktop', text: '@' } })
    expect(driverKey('é')).toEqual({ tool: 'type_text', args: { scope: 'desktop', text: 'é' } })
    expect(driverKey('cmd++')).toEqual({ tool: 'press_key', args: { scope: 'desktop', key: '+', modifiers: ['cmd'] } })
    expect(() => driverKey('hyper+x')).toThrow('unknown modifier')
    expect(() => driverKey('shift')).toThrow('modifier')
    expect(() => driverKey('nonsense')).toThrow('unknown key')
  })

  test('the cua-spacesd chord parser still lives behind both names', () => {
    expect(legacyKeyPress).toBe(keyPress)
    expect(keyPress('cmd+space')).toEqual({ press: { key: { named: 'KEY_SPACE' }, modifiers: ['KEY_META'] } })
    expect(keyPress('é')).toEqual({ press: { key: { character: 'é' } } })
    expect(() => keyPress('hyper+x')).toThrow('unknown modifier')
  })

  test('Lume VNC URLs and its banner-prefixed JSON parse', () => {
    expect(parseVncUrl('vnc://:a-b-c-d@127.0.0.1:5901')).toEqual({ host: '127.0.0.1', port: 5901, password: 'a-b-c-d' })
    expect(parseVncUrl('http://x:1')).toBeNull()
    expect(parseVncUrl(null)).toBeNull()
    expect(extractJson('  ⠀⣀⣀  lume v0.7.0\n\n[\n {"name":"x"}\n]\n')).toEqual([{ name: 'x' }])
  })
})

describe('LumeDirectBackend against a fake lume, ssh and lume serve', () => {
  let root: string
  let server: ReturnType<typeof Bun.serve>
  let apiHits: string[]
  let apiUp = true
  const saved: Record<string, string | undefined> = {}
  const ENV = [
    'CUBICLE_LUME_BIN', 'CUBICLE_LUME_HOME', 'CUBICLE_LUME_URL', 'CUBICLE_MIN_FREE_GB', 'CUBICLE_BOUNCER', 'CUBICLE_LUME_POLL_MS',
    'CUBICLE_CUA_BIN', 'CUBICLE_CUA_STATE_DIR', 'CUBICLE_LUME_SSH_KEY', 'CUBICLE_SSH_BIN', 'CUBICLE_LUME_START', 'CUBICLE_LUME_DIRECT', 'CUBICLE_LUME_SSH_PASSWORD', 'CUBICLE_LUME_SSH_KNOWN_HOSTS', 'CUBICLE_HOME',
  ]
  const state = () => join(root, 'state')
  const log = () => join(root, 'calls.log')
  const calls = () => (existsSync(log()) ? readFileSync(log(), 'utf8').trim().split('\n').filter(Boolean) : [])
  const setState = (s: string) => writeFileSync(state(), s)
  const getState = () => readFileSync(state(), 'utf8').trim()
  const ADOPTED = { adopted: true }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cubicle-lumedirect-'))
    for (const k of ENV) saved[k] = process.env[k]
    const home = join(root, 'lume')
    mkdirSync(join(home, 'office'), { recursive: true })
    for (const f of ['disk.img', 'nvram.bin']) writeFileSync(join(home, 'office', f), f)
    writeFileSync(join(home, 'office', 'config.json'), JSON.stringify({ machineIdentifier: 'MID-1', macAddress: 'aa:bb', os: 'macOS', memorySize: 4294967296, cpuCount: 2 }))
    writeFileSync(join(home, 'office', '.manifest-digest'), 'sha256:abc\n')
    mkdirSync(join(home, 'linuxy'), { recursive: true })
    writeFileSync(join(home, 'linuxy', 'config.json'), JSON.stringify({ machineIdentifier: 'MID-2', os: 'linux' }))
    const bin = join(root, 'fake-lume-bin')
    writeFileSync(bin, readFileSync(join(import.meta.dir, 'fixtures', 'fake-lume.sh')))
    chmodSync(bin, 0o755)
    // A fake cua that must never be called.
    const cua = join(root, 'cua')
    writeFileSync(cua, '#!/bin/bash\necho "CUA CALLED $*" >> "' + join(root, 'cua-called') + '"\nexit 9\n')
    chmodSync(cua, 0o755)
    // A fake ssh for key mode: logs argv and stdin, answers like the guest.
    const ssh = join(root, 'ssh')
    writeFileSync(ssh, readFileSync(join(import.meta.dir, 'fixtures', 'fake-ssh.sh')))
    chmodSync(ssh, 0o755)
    process.env.CUBICLE_FAKE_ROOT = root
    process.env.CUBICLE_LUME_BIN = bin
    process.env.CUBICLE_LUME_HOME = home
    process.env.CUBICLE_HOME = join(root, 'cubicle')
    process.env.CUBICLE_MIN_FREE_GB = '0'
    process.env.CUBICLE_BOUNCER = 'off'
    process.env.CUBICLE_LUME_POLL_MS = '5'
    process.env.CUBICLE_CUA_BIN = cua
    process.env.CUBICLE_CUA_STATE_DIR = join(root, 'no-such-cua-state')
    apiHits = []
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        apiHits.push(req.method + ' ' + u.pathname)
        if (!apiUp) return new Response('down', { status: 503 })
        if (req.method === 'POST' && u.pathname === '/lume/vms/office/run') {
          setState('running')
          return Response.json({ message: 'started' })
        }
        if (req.method === 'POST' && u.pathname === '/lume/vms/office/suspend') {
          setState('stopped')
          return Response.json({ message: 'VM suspended' })
        }
        if (req.method === 'GET') return Response.json({ name: 'office' })
        return new Response('nope', { status: 404 })
      },
    })
    process.env.CUBICLE_LUME_URL = `http://127.0.0.1:${server.port}`
  })

  afterAll(() => {
    server.stop(true)
    for (const k of [...ENV, 'CUBICLE_FAKE_ROOT']) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    writeFileSync(log(), '')
    apiHits.length = 0
    apiUp = true
    setState('stopped')
    delete process.env.CUBICLE_LUME_SSH_KEY
    delete process.env.CUBICLE_LUME_START
    delete process.env.CUBICLE_LUME_SSH_PASSWORD
    delete process.env.CUBICLE_LUME_SSH_KNOWN_HOSTS
  })

  const neverCua = () => expect(existsSync(join(root, 'cua-called'))).toBe(false)

  test('status maps Lume states; identity comes from the bundle, not Cua', async () => {
    const b = new LumeDirectBackend()
    const uid = lumeUid(join(root, 'lume', 'office'))
    expect(uid).toMatch(/^lume:[0-9a-f]{24}$/)
    expect(await b.status('office')).toEqual({ status: 'stopped', uid })
    expect(await b.status('local:office')).toEqual({ status: 'stopped', uid })
    setState('running')
    expect(await b.status('office')).toEqual({ status: 'running', uid })
    setState('weird')
    expect(await b.status('office')).toMatchObject({ status: 'unreachable', detail: expect.stringContaining('provisioning') })
    expect(await b.status('nope')).toEqual({ status: 'missing' })
    expect(() => b.vmDir('../etc')).toThrow('bad VM name')
    expect(() => b.vmDir('-rf')).toThrow('bad VM name')
    neverCua()
  })

  test('adopt-time inspection is read-only and picks the VM bundle', async () => {
    const b = new LumeDirectBackend()
    const seen = await b.inspect('office')
    expect(seen).toMatchObject({ status: { status: 'stopped' }, image: 'lume-manifest@sha256:abc', diskPaths: [join(root, 'lume', 'office')] })
    expect((await b.inspect('nope')).status).toEqual({ status: 'missing' })
    await expect(b.inspect('linuxy')).rejects.toThrow('not a macOS VM')
    expect(calls().every((c) => c.startsWith('lume get '))).toBe(true)
    neverCua()
  })

  test('owns is off unless CUBICLE_LUME_DIRECT=1, so the Cua-based backend keeps adopting by default', () => {
    const b = new LumeDirectBackend()
    expect(b.owns('office')).toBe(false)
    process.env.CUBICLE_LUME_DIRECT = '1'
    expect(b.owns('office')).toBe(true)
    expect(b.owns('linuxy')).toBe(false)
    expect(b.owns('nope')).toBe(false)
    delete process.env.CUBICLE_LUME_DIRECT
  })

  test('create, restore and destroy refuse; stop, suspend and backup need adopted', async () => {
    const b = new LumeDirectBackend()
    await expect(b.create('x')).rejects.toThrow('does not create macOS VMs')
    await expect(b.destroy('office', ADOPTED)).rejects.toThrow('never deletes')
    await expect(b.restore('/x', 'y')).rejects.toThrow('not supported')
    await expect(b.stop('office')).rejects.toThrow('cubicle adopt')
    await expect(b.suspend('office')).rejects.toThrow('cubicle adopt')
    await expect(b.backup('office', join(root, 'bk-x'))).rejects.toThrow('cubicle adopt')
    await expect(b.start('nope')).rejects.toThrow('no VM nope')
    expect(calls().filter((c) => /^lume (run|stop)/.test(c))).toEqual([])
  })

  test('start without a reachable lume serve uses lume run --display none --detach, with no password argument', async () => {
    process.env.CUBICLE_LUME_START = 'cli'
    const b = new LumeDirectBackend()
    await b.start('local:office')
    const run = calls().filter((c) => c.startsWith('lume run'))
    expect(run).toEqual(['lume run office --display none --detach'])
    expect(run.join(' ')).not.toMatch(/vnc-password/)
    expect(calls()).toContain('guest: echo up')
    expect(apiHits.filter((h) => h.includes('/run'))).toEqual([])
    expect(getState()).toBe('running')
    neverCua()
  })

  test('start through lume serve when it answers, so the VM can be suspended later', async () => {
    const b = new LumeDirectBackend()
    await b.start('office')
    expect(apiHits).toContain('POST /lume/vms/office/run')
    expect(calls().filter((c) => c.startsWith('lume run'))).toEqual([])
    expect(getState()).toBe('running')
  })

  test('start on a running VM only waits for the guest', async () => {
    setState('running')
    await new LumeDirectBackend().start('office')
    expect(calls().filter((c) => /^lume (run|stop)/.test(c))).toEqual([])
    expect(apiHits.filter((h) => h.startsWith('POST'))).toEqual([])
  })

  test('start waits for the login Driver after SSH answers, without invoking Cua', async () => {
    writeFileSync(join(root, 'driver-starting'), '')
    await new LumeDirectBackend().start('office')
    const probes = calls().filter(c => c.startsWith('guest:') && c.includes('call list_apps'))
    expect(probes).toHaveLength(2)
    expect(getState()).toBe('running')
    neverCua()
  })

  test('stop flushes the guest disk, then stops gracefully', async () => {
    setState('running')
    await new LumeDirectBackend().stop('office', ADOPTED)
    const c = calls()
    expect(c.indexOf('guest: sync')).toBeGreaterThan(-1)
    expect(c.indexOf('guest: sync')).toBeLessThan(c.indexOf('lume stop office --timeout 60'))
    expect(getState()).toBe('stopped')
    // Stopping a stopped VM is a no-op.
    writeFileSync(log(), '')
    await new LumeDirectBackend().stop('office', ADOPTED)
    expect(calls().filter((x) => x.startsWith('lume stop'))).toEqual([])
    neverCua()
  })

  test('suspend asks lume serve, and falls back to a plain stop when it cannot', async () => {
    setState('running')
    const b = new LumeDirectBackend()
    await b.suspend('office', ADOPTED)
    expect(apiHits).toContain('POST /lume/vms/office/suspend')
    expect(calls().filter((c) => c.startsWith('lume stop'))).toEqual([])
    expect(getState()).toBe('stopped')

    setState('running')
    apiUp = false
    writeFileSync(log(), '')
    await b.suspend('office', ADOPTED)
    expect(calls()).toContain('lume stop office --timeout 60')
    expect(getState()).toBe('stopped')
  })

  test('backup clones the stopped bundle with its own manifest', async () => {
    const b = new LumeDirectBackend()
    setState('running')
    await expect(b.backup('office', join(root, 'bk1'), ADOPTED)).rejects.toThrow('must be stopped')
    setState('stopped')
    const r = await b.backup('office', join(root, 'bk1'), ADOPTED)
    expect(existsSync(join(root, 'bk1', 'disk.img'))).toBe(true)
    expect(r.manifest).toMatchObject({ kind: 'lume-bundle', lume_name: 'office', memory_mb: 4096, cpu_count: 2, image: 'lume-manifest@sha256:abc' })
    expect((r.manifest as any).lume_uid).toBe(lumeUid(join(root, 'lume', 'office')))
    await expect(b.backup('office', join(root, 'bk1'), ADOPTED)).rejects.toThrow('already exists')
    neverCua()
  })

  describe('transport (lume ssh / lume cp)', () => {
    let t: LumeDirectTransport
    beforeEach(async () => {
      setState('running')
      t = await new LumeDirectBackend().connect('office')
      writeFileSync(log(), '')
    })

    test('connect reads the guest home; sh runs bash -c on the guest', async () => {
      expect(t.home).toBe('/Users/lume')
      expect(await t.sh('echo up')).toBe('up')
    })

    test('click, drag, key and screenshot are Cua Driver calls in the guest', async () => {
      await t.click(10, 20)
      await t.drag(1, 2, 3, 4)
      await t.key('cmd+space')
      await t.key('Return')
      const g = calls().filter((c) => c.startsWith('guest:'))
      const drv = `'/Users/lume/.local/bin/cua-driver' call`
      expect(g[0]).toBe(`guest: ${drv} click '{"scope":"desktop","x":10,"y":20,"delivery_mode":"foreground"}'`)
      expect(g[1]).toContain(`${drv} drag '{"scope":"desktop","from_x":1,"from_y":2,"to_x":3,"to_y":4,"delivery_mode":"foreground"}'`)
      expect(g[2]).toContain(`${drv} press_key '{"scope":"desktop","key":"space","modifiers":["cmd"]}'`)
      expect(g[3]).toContain(`${drv} press_key '{"scope":"desktop","key":"return"}'`)
      const png = await t.screenshot()
      expect(new TextDecoder().decode(png)).toBe('PNGBYTES')
      expect(calls().some((c) => /get_desktop_state .*screenshot_out_file/.test(c))).toBe(true)
      expect(calls().some((c) => c.startsWith('guest: rm -f') && c.includes('.png'))).toBe(true)
      neverCua()
    })

    test('typed text never appears on a command line, only in a private guest file that is removed', async () => {
      await t.typeText('hunter2 secret')
      const c = calls()
      expect(c.filter((x) => !x.startsWith('put ') && x.includes('hunter2'))).toEqual([])
      expect(c.some((x) => x.startsWith('put ') && x.includes('hunter2 secret'))).toBe(true)
      const call = c.find((x) => x.includes(' call type_text'))!
      expect(call).toContain('rm -f')
      expect(call).toContain('chmod 600')
      expect(call).toContain(' < ')
      expect(call).not.toContain('$(cat')
      await t.key('@')
      expect(calls().filter((x) => !x.startsWith('put ') && x.includes('"text":"@"'))).toEqual([])
    })

    test('clipboard: the guest pasteboard is set and read over ssh, text only as a file', async () => {
      await t.setClipboard('copied secret')
      expect(calls().filter((x) => !x.startsWith('put ') && x.includes('copied secret'))).toEqual([])
      expect(calls().some((x) => x.startsWith('guest: pbcopy <'))).toBe(true)
      expect(await t.getClipboard()).toBe('guest-clip')
    })

    test('driverStatus says plainly when the guest has no Cua Driver', async () => {
      expect(await t.driverStatus()).toMatchObject({ installed: false, accessibility: false, detail: expect.stringContaining('is not in the guest') })
    })

    test('a failing driver call throws with the guest output', async () => {
      const bin = join(root, 'lume-fail')
      writeFileSync(bin, '#!/bin/bash\nif [ "$1" = ssh ]; then echo "permission denied" >&2; exit 3; fi\nexit 0\n')
      chmodSync(bin, 0o755)
      const prev = process.env.CUBICLE_LUME_BIN
      process.env.CUBICLE_LUME_BIN = bin
      try {
        await expect(t.click(1, 1)).rejects.toThrow('cua-driver click failed (exit 3): permission denied')
      } finally {
        process.env.CUBICLE_LUME_BIN = prev
      }
    })

    test('writeFile and readFile go through lume cp', async () => {
      await t.writeFile('/tmp/x/y.txt', 'hello')
      expect(calls().some((c) => c === 'put office:/tmp/x/y.txt <<hello>>')).toBe(true)
      expect(new TextDecoder().decode(await t.readFile('/tmp/x/y.txt'))).toBe('PNGBYTES')
      expect(t.spawn).toBeUndefined()
    })

    test('the viewer gets Lume\'s own VNC endpoint; the default viewer refuses without leaking the password', async () => {
      await expect(t.viewerUrl()).rejects.toThrow(/no takeover viewer is wired in/)
      await t.viewerUrl().catch((e) => expect(String(e.message)).not.toContain('pass-word'))
      const seen: { t: VncTarget; label: string }[] = []
      setVncViewer({ open: async (target, label) => (seen.push({ t: target, label }), 'https://viewer.example/x') })
      expect(await t.viewerUrl()).toBe('https://viewer.example/x')
      expect(seen).toEqual([{ t: { host: '127.0.0.1', port: 5901, password: 'pass-word' }, label: 'office' }])
    })

    test('with the noVNC proxy wired in (setVncViewer(novncViewer)) the Mac gets a revocable, expiring loopback URL; the VNC password stays out of the path and query', async () => {
      const echo = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data(s, d) { s.write(d) }, open() {}, close() {}, error() {} } })
      process.env.FAKE_LUME_VNC_PORT = String(echo.port)
      process.env.CUBICLE_VIEWER_DIR = join(root, 'viewer')
      mkdirSync(join(root, 'viewer', 'noVNC-1.7.0'), { recursive: true })
      writeFileSync(join(root, 'viewer', 'noVNC-1.7.0', 'vnc.html'), '<html>novnc</html>')
      const { novncViewer } = await import('../src/backend/viewer')
      setVncViewer(novncViewer)
      try {
        const g = await t.viewer!({ ttlMs: 60_000 })
        const u = new URL(g.url)
        expect(u.hostname).toBe('127.0.0.1')
        expect(u.hash).toBe('#password=pass-word')
        expect(u.pathname + u.search).not.toContain('pass-word')
        expect(g.expiresAt).toBeGreaterThan(Date.now())
        expect((await fetch(`http://127.0.0.1:${u.port}${u.pathname}`)).status).toBe(200)
        g.revoke()
        expect((await fetch(`http://127.0.0.1:${u.port}${u.pathname}`).catch(() => ({ status: 0 }))).status).not.toBe(200)
        expect(await t.viewerUrl()).toContain('/vnc.html')
      } finally {
        const { closeAllViewers } = await import('../src/backend/qemu-viewer')
        closeAllViewers()
        delete process.env.FAKE_LUME_VNC_PORT
        echo.stop(true)
        setVncViewer({ open: async () => { throw new Error('no takeover viewer is wired in') } })
      }
    })
  })

  describe('transport with a Cubicle key (plain ssh)', () => {
    test('shell, file write and read use ssh -i with BatchMode to the guest IP, and spawn exists', async () => {
      process.env.CUBICLE_LUME_SSH_KEY = '/keys/cubicle'
      process.env.CUBICLE_LUME_SSH_KNOWN_HOSTS = join(root, 'known_hosts')
      writeFileSync(process.env.CUBICLE_LUME_SSH_KNOWN_HOSTS, 'cubicle-lume-office ssh-ed25519 test\n')
      process.env.CUBICLE_SSH_BIN = join(root, 'ssh')
      setState('running')
      const t = await new LumeDirectBackend().connect('office')
      writeFileSync(log(), '')
      expect(await t.sh('echo up')).toBe('up')
      await t.writeFile('/tmp/f.txt', 'payload')
      const c = calls()
      expect(c[0]).toContain('-i /keys/cubicle')
      expect(c[0]).toContain('BatchMode=yes')
      expect(c[0]).toContain('StrictHostKeyChecking=yes')
      expect(c[0]).toContain('HostKeyAlias=cubicle-lume-office')
      expect(c[0]).toContain('lume@192.168.64.9')
      expect(c.some((x) => x === 'stdin <<payload>>')).toBe(true)
      expect(c.some((x) => x.startsWith('lume cp') || x.startsWith('lume ssh'))).toBe(false)
      expect(typeof t.spawn).toBe('function')
      delete process.env.CUBICLE_SSH_BIN
    })

    test('key mode refuses a missing pinned host key rather than disabling verification', async () => {
      process.env.CUBICLE_LUME_SSH_KEY = '/keys/cubicle'
      process.env.CUBICLE_LUME_SSH_KNOWN_HOSTS = join(root, 'missing-known-hosts')
      const t = new LumeDirectTransport('office', '/Users/lume', '192.168.64.9')
      await expect(t.writeFile('/tmp/no.txt', 'payload')).rejects.toThrow('missing pinned SSH host key')
    })

    test('managed keys are bound to the VM identity, not just its name', () => {
      const dir = join(process.env.CUBICLE_HOME!, 'ssh', 'office')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'id_ed25519'), 'test-key')
      try {
        writeFileSync(join(dir, 'binding.json'), JSON.stringify({ uid: 'another-vm' }))
        expect(() => managedLumeSshKey('office')).toThrow('another VM')
        writeFileSync(join(dir, 'binding.json'), JSON.stringify({ uid: lumeUid(join(process.env.CUBICLE_LUME_HOME!, 'office')) }))
        expect(managedLumeSshKey('office')).toBe(join(dir, 'id_ed25519'))
      } finally { rmSync(dir, { recursive: true }) }
    })
  })

  test('registered with the service: adopt by --backend, start and shell through the ledger', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cubicle-lumedirect-svc-'))
    const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
    const svc = new Cubicle(ledger, { 'lume-direct': new LumeDirectBackend() }, { defaultBackend: 'lume-direct', prefix: 'cubicle-test-' })
    const c = await svc.adopt(ADMIN, 'office', { name: 'office-mac', backend: 'lume-direct' })
    expect(c).toMatchObject({ backend: 'lume-direct', cua_id: 'office', adopted: true, state: 'stopped' })
    expect(c.cua_uid).toBe(lumeUid(join(root, 'lume', 'office')))
    expect(calls().filter((x) => /^lume (run|stop)/.test(x))).toEqual([])
    await svc.start(ADMIN, 'office-mac')
    expect(getState()).toBe('running')
    await expect(svc.erase(ADMIN, c.id, c.id, { forceAdopted: true })).rejects.toThrow('never deletes')
    rmSync(home, { recursive: true, force: true })
    neverCua()
  })

  describe('gated cutover from cua-lume', () => {
    const legacyUid = '2026-11-29T20:10:56Z|sha256:old'
    function row() {
      const home = mkdtempSync(join(tmpdir(), 'cubicle-lumedirect-cut-'))
      const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
      const c = ledger.insertComputer({
        id: newId('cmp'), name: 'office-mac', owner: 'shared', backend: 'cua-lume', cua_id: 'local:office', cua_uid: legacyUid, state: 'stopped',
        image: 'ghcr.io/trycua/macos@sha256:old', chromium_version: null, profiles: [], disk_paths: ['/old'], adopted: true,
      })
      const deps = (over: Record<string, unknown> = {}) => ({
        ledger, backend: new LumeDirectBackend(), dir: join(home, 'migrations'),
        cuaRecord: () => ({ created_at: '2026-11-29T20:10:56Z', image_info: { digest: 'sha256:old' } }),
        leases: () => [] as { session: string; note: string }[],
        ...over,
      })
      return { home, ledger, c, deps }
    }

    test('dry run changes nothing; apply moves the row, keeps a rollback file, and rollback restores it', async () => {
      const { home, ledger, c, deps } = row()
      const dry = await cutover(deps(), c)
      expect(dry).toMatchObject({ ok: true, applied: false, change: { backend: 'lume-direct', cua_id: 'office' } })
      expect(ledger.computer(c.id)!.backend).toBe('cua-lume')

      const done = await cutover(deps(), c, { apply: true })
      expect(done.applied).toBe(true)
      const now = ledger.computer(c.id)!
      expect(now).toMatchObject({ backend: 'lume-direct', cua_id: 'office', cua_uid: lumeUid(join(root, 'lume', 'office')), image: 'lume-manifest@sha256:abc' })
      expect(existsSync(join(home, 'migrations', 'lume-direct-' + c.id + '.json'))).toBe(true)
      expect(ledger.events(c.id).some((e) => e.action === 'backend_changed')).toBe(true)
      expect(calls().filter((x) => /^lume (run|stop)/.test(x))).toEqual([])

      const back = await cutover(deps(), now, { apply: true, rollback: true })
      expect(back.applied).toBe(true)
      expect(ledger.computer(c.id)).toMatchObject({ backend: 'cua-lume', cua_id: 'local:office', cua_uid: legacyUid, image: 'ghcr.io/trycua/macos@sha256:old' })
      rmSync(home, { recursive: true, force: true })
    })

    test('blocked while running, held through cua, or when the old identity no longer matches Cua', async () => {
      const { home, ledger, c, deps } = row()
      setState('running')
      let p = await cutover(deps(), c, { apply: true })
      expect(p.ok).toBe(false)
      expect(p.checks.find((k) => k.name === 'stopped')!.ok).toBe(false)
      setState('stopped')
      p = await cutover(deps({ leases: () => [{ session: 'ses_x', note: 'QA' }] }), c, { apply: true })
      expect(p.checks.find((k) => k.name === 'no raw holder')!.ok).toBe(false)
      p = await cutover(deps({ cuaRecord: () => ({ created_at: 'other', image_info: { digest: 'sha256:new' } }) }), c, { apply: true })
      expect(p.checks.find((k) => k.name === 'old identity')!.ok).toBe(false)
      p = await cutover(deps({ cuaRecord: () => null }), c, { apply: true })
      expect(p.checks.find((k) => k.name === 'old identity')!.ok).toBe(false)
      p = await cutover(deps({ cuaRecord: () => null, trustLedgerUid: true }), c)
      expect(p.ok).toBe(true)
      expect(ledger.computer(c.id)!.backend).toBe('cua-lume')
      rmSync(home, { recursive: true, force: true })
    })
  })
})
