/**
 * Takeover viewers at the service layer: ownership, expiry, revocation, the activity lease that keeps finish
 * from retiring the computer under a person, and the loopback proxy behind the URL (also for a Mac's VNC).
 * Fake backend and a TCP echo standing in for a VNC server; nothing leaves this machine.
 */
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setup } from './helpers'
import { Blocked, NotYours } from '../src/service'
import { ADMIN } from '../src/identity'
import { ViewerRegistry } from '../src/viewers'
import { novncViewer, setVncViewer, vncViewer } from '../src/backend/viewer'

const MIN = 60_000
let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cubicle-viewers-'))
  process.env.CUBICLE_VIEWER_DIR = join(root, 'viewer')
  mkdirSync(join(root, 'viewer', 'noVNC-1.7.0'), { recursive: true })
  writeFileSync(join(root, 'viewer', 'noVNC-1.7.0', 'vnc.html'), '<html>novnc</html>')
})
afterAll(async () => {
  const v = await import('../src/backend/qemu-viewer')
  v.closeAllViewers()
  delete process.env.CUBICLE_VIEWER_DIR
  rmSync(root, { recursive: true, force: true })
})

function world(extra: Record<string, any> = {}) {
  let clock = Date.now()
  const w = setup(undefined, { now: () => clock, lockOpts: { manualHeartbeat: true, pollMs: 5 }, ...extra })
  w.ledger.clock = () => clock
  w.fake.clock = () => clock
  return { ...w, advance: (ms: number) => (clock += ms), now: () => clock }
}

describe('takeover URL at the service layer', () => {
  test('only the owner gets one; the lease and the URL share an expiry; another agent cannot see, end or list it', async () => {
    const w = world()
    const A = w.agent('a')
    const B = w.agent('b')
    const a = await w.svc.create(A, 'a-box')
    await expect(w.svc.takeover(B, a.id, 'login')).rejects.toThrow(NotYours)
    expect(w.fake.viewerGrants.length).toBe(0)
    const t = await w.svc.takeover(A, a.id, 'solve the captcha', { minutes: 20 })
    expect(t.url).toMatch(/^http:\/\/viewer\//)
    expect(t.viewer).toMatchObject({ computer_id: a.id, holder: (A as any).agentId, revocable: true })
    expect(t.viewer.expires_at! - t.viewer.issued_at).toBe(20 * MIN)
    const lease = w.ledger.liveActivity(a.id).find((l) => l.kind === 'takeover')!
    expect(lease.expires_at).toBe(t.viewer.expires_at!)
    expect(w.svc.listViewers(A).map((v) => v.id)).toEqual([t.viewer.id])
    expect(w.svc.listViewers(B)).toEqual([])
    expect(JSON.stringify(w.svc.listViewers(A))).not.toContain('http://viewer')
    expect(w.svc.revokeViewer(B, t.viewer.id)).toBe(false)
    expect(w.fake.viewerGrants[0]!.revoked).toBe(false)
    expect(w.svc.listViewers(ADMIN).length).toBe(1)
  })

  test('minutes are clamped to 1..240 and default to 30', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    expect(w.fake.viewerGrants.length).toBe(0)
    const d = await w.svc.takeover(A, a.id, 'x')
    expect(d.viewer.expires_at! - d.viewer.issued_at).toBe(30 * MIN)
    const big = await w.svc.takeover(A, a.id, 'x', { minutes: 99999 })
    expect(big.viewer.expires_at! - big.viewer.issued_at).toBe(240 * MIN)
    const small = await w.svc.takeover(A, a.id, 'x', { minutes: 0 })
    expect(small.viewer.expires_at! - small.viewer.issued_at).toBe(MIN)
  })

  test('a new URL ends the previous one for the computer; the URL expires and takes its lease with it', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    const one = await w.svc.takeover(A, a.id, 'first', { minutes: 10 })
    const two = await w.svc.takeover(A, a.id, 'second', { minutes: 10 })
    expect(w.fake.viewerGrants.map((g) => g.revoked)).toEqual([true, false])
    expect(w.svc.listViewers(A).map((v) => v.id)).toEqual([two.viewer.id])
    expect(w.svc.viewers.get(one.viewer.id)).toBeNull()
    w.advance(11 * MIN)
    expect(w.svc.listViewers(A)).toEqual([])
    expect(w.fake.viewerGrants[1]!.revoked).toBe(true)
    expect(w.ledger.liveActivity(a.id)).toEqual([])
  })

  test('the takeover lease blocks finish while the viewer is open; ending the viewer lifts it, and the URL dies with the computer', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    const t = await w.svc.takeover(A, a.id, 'sign in', { minutes: 30 })
    await expect(w.svc.finish(A, a.id)).rejects.toThrow(Blocked)
    await expect(w.svc.finish(A, a.id)).rejects.toThrow(/takeover/)
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
    expect(w.fake.viewerGrants[0]!.revoked).toBe(false)
    expect(w.svc.revokeViewer(A, t.viewer.id)).toBe(true)
    expect(w.fake.viewerGrants[0]!.revoked).toBe(true)
    expect(w.ledger.liveActivity(a.id)).toEqual([])
    await w.svc.finish(A, a.id, { discard: true })
    expect(w.fake.vms.has(a.cua_id!)).toBe(false)
  })

  test('finish also revokes a URL whose lease was dropped some other way', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    await w.svc.takeover(A, a.id, 'sign in', { minutes: 30 })
    w.svc.dropActivity(A, a.id, 'takeover')
    await w.svc.finish(A, a.id, { discard: true })
    expect(w.fake.viewerGrants[0]!.revoked).toBe(true)
    expect(w.svc.listViewers(ADMIN)).toEqual([])
  })

  test('stop and erase revoke the URL and drop the lease', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    await w.svc.takeover(A, a.id, 'x')
    await w.svc.stop(A, a.id)
    expect(w.fake.viewerGrants[0]!.revoked).toBe(true)
    expect(w.ledger.liveActivity(a.id)).toEqual([])
    const b = await w.svc.create(A, 'b-box')
    await w.svc.takeover(A, b.id, 'x')
    await w.svc.erase(A, b.id, b.name)
    expect(w.fake.viewerGrants[1]!.revoked).toBe(true)
    expect(w.svc.listViewers(ADMIN)).toEqual([])
  })

  test('a backend that cannot revoke its URL says so, and the lease still guards the computer until then', async () => {
    const w = world()
    w.fake.revocableViewer = false
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    const t = await w.svc.takeover(A, a.id, 'x', { minutes: 5 })
    expect(t.viewer.revocable).toBe(false)
    expect(t.url).toBe(`http://viewer/${a.cua_id}`)
    expect(t.viewer.expires_at).toBe(w.now() + 5 * MIN)
    expect(w.ledger.liveActivity(a.id).length).toBe(1)
    expect(w.svc.revokeViewer(A, t.viewer.id)).toBe(true)
    expect(w.ledger.liveActivity(a.id)).toEqual([])
  })

  test('the registry ends expired grants lazily and runs each stop and lease drop once', () => {
    let clock = 1000
    const r = new ViewerRegistry(() => clock)
    const log: string[] = []
    const g = r.add({ computer_id: 'c', holder: 'h', reason: '', expires_at: 2000, revocable: true, stop: () => log.push('stop'), onEnd: () => log.push('end') })
    expect(r.list('c').length).toBe(1)
    clock = 2000
    expect(r.list('c')).toEqual([])
    expect(r.revoke(g.id)).toBe(false)
    expect(log).toEqual(['stop', 'end'])
  })
})

/** A TCP server that echoes, standing in for a VNC server on this Mac's loopback. */
function echoServer() {
  const conns = new Set<net.Socket>()
  const s = net.createServer((c) => {
    conns.add(c)
    c.on('close', () => conns.delete(c))
    c.on('error', () => {})
    c.pipe(c)
  })
  return new Promise<{ port: number; close: () => void; open: () => number }>((res) => s.listen(0, '127.0.0.1', () => res({ port: (s.address() as net.AddressInfo).port, open: () => conns.size, close: () => { for (const c of conns) c.destroy(); s.close() } })))
}

const wsEcho = (url: URL, data: number[]) =>
  new Promise<string>((res, rej) => {
    const token = url.pathname.split('/')[2]
    const ws = new WebSocket(`ws://127.0.0.1:${url.port}/v/${token}/websockify`, { protocols: ['binary'], headers: { Origin: `http://127.0.0.1:${url.port}` } } as any)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => ws.send(new Uint8Array(data))
    ws.onmessage = (e) => {
      res(Buffer.from(e.data as ArrayBuffer).toString('hex'))
      ws.close()
    }
    ws.onerror = () => rej(new Error('ws error'))
    ws.onclose = () => rej(new Error('ws closed'))
  })

describe('the noVNC proxy in front of a Mac VNC server', () => {
  test('binds loopback only, carries bytes to a VNC server on loopback, keeps the password in the URL fragment, and refuses other addresses', async () => {
    const vnc = await echoServer()
    const { viewerAddress } = await import('../src/backend/qemu-viewer')
    const g = (await novncViewer.open({ host: '127.0.0.1', port: vnc.port, password: 'pass-word' }, 'mac-1', { ttlMs: 60_000 })) as any
    const url = new URL(g.url)
    expect(viewerAddress()!.hostname).toBe('127.0.0.1')
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.hash).toBe('#password=pass-word')
    expect(url.search).not.toContain('pass-word')
    expect(await wsEcho(url, [82, 70, 66, 9])).toBe('52464209')
    expect(g.expiresAt).toBeGreaterThan(Date.now())
    await expect(novncViewer.open({ host: '192.168.1.5', port: 5900, password: null }, 'mac-1')).rejects.toThrow(/not on this Mac's loopback/)
    await expect(novncViewer.open({ host: '10.0.0.2', port: 5900, password: 'secret-pw' }, 'mac-1')).rejects.not.toThrow(/secret-pw/)
    g.revoke()
    expect((await fetch(`http://127.0.0.1:${url.port}/v/${url.pathname.split('/')[2]}/vnc.html`).catch(() => ({ status: 0 }))).status).not.toBe(200)
    vnc.close()
  })

  test('an open session ends when the URL is revoked, and a URL stops working at its expiry', async () => {
    const vnc = await echoServer()
    const g = (await novncViewer.open({ host: '127.0.0.1', port: vnc.port, password: null }, 'mac-2', { ttlMs: 60_000 })) as any
    const g2 = (await novncViewer.open({ host: '127.0.0.1', port: vnc.port, password: null }, 'mac-3', { ttlMs: 250 })) as any
    const url = new URL(g.url)
    const token = url.pathname.split('/')[2]
    const closed = new Promise<boolean>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${url.port}/v/${token}/websockify`, { protocols: ['binary'], headers: { Origin: `http://127.0.0.1:${url.port}` } } as any)
      ws.onopen = () => {
        ws.send(new Uint8Array([1]))
        setTimeout(() => g.revoke(), 100)
      }
      ws.onclose = () => res(true)
    })
    expect(await closed).toBe(true)
    await Bun.sleep(200)
    expect(vnc.open()).toBe(0)
    const u2 = new URL(g2.url)
    await Bun.sleep(300)
    expect((await fetch(`http://127.0.0.1:${u2.port}/v/${u2.pathname.split('/')[2]}/vnc.html`).catch(() => ({ status: 0 }))).status).not.toBe(200)
    vnc.close()
  })
})

describe('Mac takeover through the lume-direct transport', () => {
  test('without a viewer set the default refuses; makeService wires the noVNC proxy in', async () => {
    const before = vncViewer()
    await expect(before.open({ host: '127.0.0.1', port: 1, password: 'pw-secret' }, 'x')).rejects.toThrow(/no takeover viewer is wired in/)
    const { makeService } = await import('../src/setup')
    const prevHome = process.env.CUBICLE_HOME
    process.env.CUBICLE_HOME = join(root, 'svc-home')
    mkdirSync(process.env.CUBICLE_HOME, { recursive: true })
    try {
      makeService()
      expect(vncViewer()).toBe(novncViewer)
    } finally {
      setVncViewer(before)
      if (prevHome === undefined) delete process.env.CUBICLE_HOME
      else process.env.CUBICLE_HOME = prevHome
    }
  })
})
