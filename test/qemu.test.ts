/**
 * QEMU backend against a fake qemu and a fake ssh: no VM boots, nothing leaves this machine.
 * The real thing is test/qemu.integration.test.ts (CUBICLE_REAL_QEMU=1).
 */
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'cubicle-test-qemu-unit-'))
const fixtures = join(import.meta.dir, 'fixtures')
Object.assign(process.env, {
  CUBICLE_HOME: home,
  CUBICLE_QEMU_PREFIX: 'cubicle-test-',
  CUBICLE_QEMU_BIN: join(fixtures, 'fake-qemu.ts'),
  CUBICLE_SSH_BIN: join(fixtures, 'fake-qemu-ssh.sh'),
  CUBICLE_QEMU_READY_CMD: 'echo up',
  CUBICLE_QEMU_ACCEL: 'tcg',
  CUBICLE_BOUNCER: 'off',
  CUBICLE_QEMU_BASE: join(home, 'base.qcow2'),
  CUBICLE_VIEWER_DIR: join(home, 'viewer'),
  CUBICLE_BACKUP_DIR: join(home, 'backups'),
})
Bun.spawnSync(['/opt/homebrew/bin/qemu-img', 'create', '-q', '-f', 'qcow2', join(home, 'base.qcow2'), '64M'])

const q = await import('../src/backend/qemu')
const viewer = await import('../src/backend/qemu-viewer')
const backend = new q.QemuBackend({ provision: async () => {}, installAgents: async () => {} })
const name = 'cubicle-test-unit-ab12'

afterAll(async () => {
  viewer.closeAllViewers()
  await backend.destroy(name).catch(() => {})
  rmSync(home, { recursive: true, force: true })
})

describe('lifecycle on a fake qemu', () => {
  test('refuses names it does not own and malformed names', async () => {
    await expect(backend.create('personal-chromium')).rejects.toThrow(/only manages computers named cubicle-test-/)
    await expect(backend.destroy('mac-for-desktop-testing')).rejects.toThrow(/refusing/)
    await expect(backend.stop('local:profile-proof-pb9z')).rejects.toThrow(/bad computer name|refusing/)
    await expect(backend.create('cubicle-test-../x')).rejects.toThrow(/bad computer name/)
  })

  test('create writes a private, immutable-identity registry record and boots', async () => {
    const made = await backend.create(name)
    const dir = q.vmDirOf(name)
    const rec = q.readRecord(name)!
    expect(made.handle).toBe(name)
    expect(made.uid).toBe(rec.uid)
    expect(rec.uid).toBe(`${rec.created_at}|${rec.base.sha256}`)
    expect(rec.base.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(made.image).toBe(`sha256:${rec.base.sha256}`)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    for (const f of ['disk.qcow2', 'efivars.qcow2', 'seed.iso', 'id_ed25519', 'host_ed25519', 'known_hosts', 'vm.json'])
      expect(existsSync(join(dir, f))).toBe(true)
    expect(statSync(join(dir, 'id_ed25519')).mode & 0o077).toBe(0)
    expect(rec.ssh_port).toBeGreaterThan(1024)
    expect(await backend.status(name)).toEqual({ status: 'running', uid: rec.uid })
    expect(rec.boot?.ssh_ms).toBeGreaterThan(0)
  })

  test('overlay is nearly empty and backed by the pinned base', () => {
    const info = JSON.parse(Bun.spawnSync(['/opt/homebrew/bin/qemu-img', 'info', '--output=json', join(q.vmDirOf(name), 'disk.qcow2')]).stdout.toString())
    expect(info['backing-filename']).toBe(q.readRecord(name)!.base.path)
    expect(info['actual-size']).toBeLessThan(1_000_000)
  })

  test('qemu gets only a loopback SSH forward, no VNC port, no unix cua path', () => {
    const argv = JSON.parse(readFileSync(join(q.vmDirOf(name), 'fake-qemu.argv'), 'utf8').trim().split('\n')[0]!) as string[]
    const net = argv[argv.indexOf('-netdev') + 1]!
    expect(net).toMatch(/^user,id=net0,restrict=on,hostfwd=tcp:127\.0\.0\.1:\d+-:22,guestfwd=tcp:10\.0\.2\.100:1080-cmd:\S*bun\S* \S*qemu-gateway\.ts$/)
    expect(argv.join(' ')).not.toMatch(/5901|vnc|0\.0\.0\.0|\.cua/)
    expect(argv).toContain('-daemonize')
    expect(argv).toContain('-display')
  })

  test('transport: shell, files and a secret that never reaches a command line', async () => {
    const t = await backend.connect(name)
    expect(await t.sh('echo hello; echo err 1>&2')).toBe('hello\nerr')
    expect(await t.sh('exit 3')).toBe('ERR exit 3')
    const secret = `s3cr3t-${Math.random().toString(36).slice(2)}`
    const path = join(home, 'guest', 'f.txt')
    await t.writeFile(path, secret)
    expect(new TextDecoder().decode(await t.readFile(path))).toBe(secret)
    expect(await t.sh(`echo ${JSON.stringify(secret)} | wc -c`)).toBe(String(secret.length + 1))
    expect(readFileSync(join(q.vmDirOf(name), 'ssh.log'), 'utf8')).not.toContain(secret)
    const bin = new Uint8Array([0, 255, 1, 254, 10, 13, 0])
    await t.writeFile(join(home, 'guest', 'b.bin'), bin)
    expect([...(await t.readFile(join(home, 'guest', 'b.bin')))]).toEqual([...bin])
    await expect(t.readFile(join(home, 'nope'))).rejects.toThrow(/read .* failed/)
  })

  test('stop powers off and keeps the disk, start boots the same computer', async () => {
    const before = q.readRecord(name)!
    await backend.stop(name)
    expect((await backend.status(name)).status).toBe('stopped')
    expect(q.isQemuFor(before.pid, name)).toBe(false)
    expect(q.readRecord(name)!.ssh_port).toBeNull()
    await backend.start(name)
    const after = q.readRecord(name)!
    expect(after.uid).toBe(before.uid)
    expect(after.pid).not.toBe(before.pid)
    expect((await backend.status(name)).status).toBe('running')
  })

  test('backup needs a stopped computer and keeps the chain', async () => {
    await expect(backend.backup(name, join(home, 'backups', 'x'))).rejects.toThrow(/must be stopped/)
    await backend.stop(name)
    const b = await backend.backup(name, join(home, 'backups', 'b1'))
    expect(b.manifest.qemu_uid).toBe(q.readRecord(name)!.uid)
    expect(existsSync(join(b.path, 'disk.qcow2'))).toBe(true)
    expect(q.imageReferences().get(q.readRecord(name)!.base.path)?.sort()).toEqual([`backup:b1`, `vm:${name}`])
  })

  test('destroy removes the directory and the process', async () => {
    await backend.start(name)
    const pid = q.readRecord(name)!.pid
    await backend.destroy(name)
    expect(existsSync(q.vmDirOf(name))).toBe(false)
    expect(q.isQemuFor(pid, name)).toBe(false)
    expect((await backend.status(name)).status).toBe('missing')
    await backend.destroy(name)
  })

  test('a failed boot leaves nothing behind', async () => {
    process.env.CUBICLE_QEMU_READY_CMD = 'false'
    process.env.CUBICLE_QEMU_BOOT_TIMEOUT_MS = '4000'
    await expect(backend.create('cubicle-test-unit-bad1')).rejects.toThrow(/desktop never came up/)
    delete process.env.CUBICLE_QEMU_BOOT_TIMEOUT_MS
    process.env.CUBICLE_QEMU_READY_CMD = 'echo up'
    expect(existsSync(q.vmDirOf('cubicle-test-unit-bad1'))).toBe(false)
    expect(readdirSync(q.vmsRoot())).not.toContain('cubicle-test-unit-bad1')
  })
})

describe('takeover viewer proxy', () => {
  const fake = { id: 'cubicle-test-unit-view', tunnel: () => Bun.spawn(['cat'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' }) } as any
  beforeAll(() => {
    mkdirSync(join(home, 'viewer', `noVNC-${viewer.NOVNC.version}`, 'app'), { recursive: true })
    writeFileSync(join(home, 'viewer', `noVNC-${viewer.NOVNC.version}`, 'vnc.html'), '<html>novnc</html>')
    writeFileSync(join(home, 'secret.txt'), 'outside')
  })

  test('one loopback URL with a random token; bad host, bad token, path escape and bad origin are refused', async () => {
    const url = new URL(await viewer.viewerFor(fake))
    expect(url.hostname).toBe('127.0.0.1')
    const token = url.pathname.split('/')[2]!
    expect(token.length).toBeGreaterThanOrEqual(22)
    expect(url.searchParams.get('path')).toBe('websockify')
    const base = `http://127.0.0.1:${url.port}`
    expect((await fetch(`${base}/v/${token}/vnc.html`)).status).toBe(200)
    expect(await (await fetch(`${base}/v/${token}/`)).text()).toContain('novnc')
    expect((await fetch(`${base}/v/${'x'.repeat(22)}/vnc.html`)).status).toBe(404)
    expect((await fetch(`${base}/vnc.html`)).status).toBe(404)
    expect((await fetch(`${base}/v/${token}/../../secret.txt`)).status).not.toBe(200)
    expect((await fetch(`${base}/v/${token}/%2e%2e/secret.txt`)).status).toBe(404)
    expect((await fetch(`${base}/v/${token}/vnc.html`, { headers: { Host: 'evil.example' } })).status).toBe(400)
    await expect(
      new Promise((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${url.port}/v/${token}/websockify`, { headers: { Origin: 'http://evil.example' } } as any)
        ws.onopen = () => rej(new Error('connected'))
        ws.onerror = () => res(true)
        ws.onclose = () => res(true)
      }),
    ).resolves.toBe(true)
  })

  test('a WebSocket carries bytes to the tunnel and back, and reconnects with the same URL', async () => {
    const url = new URL(await viewer.viewerFor(fake))
    const token = url.pathname.split('/')[2]!
    for (let i = 0; i < 2; i++) {
      const got = await new Promise<string>((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${url.port}/v/${token}/websockify`, { protocols: ['binary'], headers: { Origin: `http://127.0.0.1:${url.port}` } } as any)
        ws.binaryType = 'arraybuffer'
        ws.onopen = () => ws.send(new Uint8Array([82, 70, 66, i]))
        ws.onmessage = (e) => {
          res(Buffer.from(e.data as ArrayBuffer).toString('hex'))
          ws.close()
        }
        ws.onerror = () => rej(new Error('ws error'))
      })
      expect(got).toBe(Buffer.from([82, 70, 66, i]).toString('hex'))
    }
  })

  test('tokens expire after idling and close with the computer', async () => {
    process.env.CUBICLE_VIEWER_IDLE_MS = '300'
    const url = new URL(await viewer.viewerFor(fake))
    const token = url.pathname.split('/')[2]!
    await Bun.sleep(450)
    expect((await fetch(`http://127.0.0.1:${url.port}/v/${token}/vnc.html`)).status).toBe(404)
    delete process.env.CUBICLE_VIEWER_IDLE_MS
    const u2 = new URL(await viewer.viewerFor(fake))
    viewer.closeViewer(fake.id)
    expect(viewer.viewerPort()).toBeNull()
    await expect(fetch(`http://127.0.0.1:${u2.port}/`)).rejects.toThrow()
  })
})

describe('independence from Cua', () => {
  test('the backend, image builder and viewer never mention Cua software', () => {
    for (const f of ['qemu.ts', 'qemu-image.ts', 'qemu-viewer.ts']) {
      const src = readFileSync(join(import.meta.dir, '..', 'src', 'backend', f), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\*|\/\*|\/\/)/.test(l))
        .join('\n')
      expect(src).not.toMatch(/\.cua\b|spacesd|CUBICLE_CUA|from '\.\/cua'|\['cua'|sandbox create|cua-netgw|CUA_BIN/)
    }
  })
})