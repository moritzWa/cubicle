/**
 * The takeover viewer for QEMU computers: the real desktop (Xtigervnc inside the
 * guest) in a browser tab through noVNC.
 *
 *   browser --http/ws--> 127.0.0.1:<port>  (this file, Bun.serve, loopback only)
 *                            --ssh -W 127.0.0.1:5901--> guest Xtigervnc
 *
 * - noVNC is a pinned upstream release, fetched once from GitHub and checked
 *   against a sha256 in this file.
 * - The URL carries a random 128-bit token. It is valid for VIEWER_IDLE_MS of
 *   inactivity (default 15 min) and at most VIEWER_MAX_MS (12 h); a page reload
 *   or a dropped connection reconnects with the same URL inside that window.
 * - Requests need Host 127.0.0.1/localhost with our port, and WebSocket upgrades
 *   need a matching Origin, so another web page cannot drive the desktop (DNS
 *   rebinding, cross-site WebSocket).
 * - VNC is never published on a host port: the guest server listens on the
 *   guest's loopback and the bytes ride the per-VM SSH connection.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, normalize, sep } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import { cubicleHome } from '../paths'
import type { QemuTransport } from './qemu'

export const NOVNC = {
  version: '1.7.0',
  url: 'https://github.com/novnc/noVNC/archive/refs/tags/v1.7.0.tar.gz',
  sha256: 'b1003a11b6e6e8d8f7f5e5586daae7f8ca651d8aee0aa155ff9ac841c48f52c6',
} as const

const IDLE_MS = () => Number(process.env.CUBICLE_VIEWER_IDLE_MS ?? 15 * 60_000)
const MAX_MS = () => Number(process.env.CUBICLE_VIEWER_MAX_MS ?? 12 * 3600_000)
const viewerRoot = () => process.env.CUBICLE_VIEWER_DIR ?? `${cubicleHome()}/viewer`
export const GUEST_VNC_PORT = 5901

/** Fetch and unpack the pinned noVNC release once. Returns its directory. */
export async function ensureNoVnc(): Promise<string> {
  const dir = join(viewerRoot(), `noVNC-${NOVNC.version}`)
  if (existsSync(join(dir, 'vnc.html'))) return dir
  mkdirSync(viewerRoot(), { recursive: true, mode: 0o700 })
  const bytes = process.env.CUBICLE_NOVNC_TARBALL ? await Bun.file(process.env.CUBICLE_NOVNC_TARBALL).bytes() : new Uint8Array(await (await fetch(NOVNC.url)).arrayBuffer())
  const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  if (sha !== NOVNC.sha256) throw new Error(`noVNC ${NOVNC.version} tarball has sha256 ${sha}, expected ${NOVNC.sha256}`)
  const tmp = `${dir}.tmp-${randomBytes(3).toString('hex')}`
  mkdirSync(tmp, { recursive: true })
  const r = Bun.spawnSync(['tar', '-xz', '--strip-components', '1', '-C', tmp, '--exclude', '*/tests', '--exclude', '*/po', '--exclude', '*/snap'], { stdin: bytes, stdout: 'pipe', stderr: 'pipe' })
  if (!r.success) {
    rmSync(tmp, { recursive: true, force: true })
    throw new Error(`tar failed: ${r.stderr.toString()}`)
  }
  try {
    renameSync(tmp, dir)
  } catch {
    rmSync(tmp, { recursive: true, force: true }) // lost a race with another process; theirs is the same bytes
  }
  return dir
}

/** A byte pipe to a VNC server: the SSH tunnel of a Linux computer (a subprocess) or a TCP socket on this Mac (see tcpPipe). */
export type VncPipe = {
  stdin: { write(chunk: Uint8Array | Buffer): unknown; flush(): unknown }
  stdout: AsyncIterable<Uint8Array>
  kill(): void
  exited: Promise<unknown>
}

/** A TCP connection to a VNC server on this Mac (Lume's), in the shape of a subprocess pipe. */
export function tcpPipe(host: string, port: number): VncPipe {
  const sock = net.connect({ host, port })
  sock.setNoDelay(true)
  const chunks: Uint8Array[] = []
  let wake: (() => void) | null = null
  let done = false
  const end = () => {
    done = true
    wake?.()
  }
  sock.on('data', (b: Buffer) => {
    chunks.push(new Uint8Array(b))
    wake?.()
  })
  sock.on('error', end)
  sock.on('close', end)
  return {
    stdin: { write: (c) => sock.write(c), flush: () => {} },
    stdout: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (chunks.length) yield chunks.shift()!
          if (done) return
          await new Promise<void>((r) => (wake = r))
        }
      },
    },
    kill: () => sock.destroy(),
    exited: new Promise((r) => sock.once('close', r)),
  }
}

type Grant = {
  name: string
  dial: () => VncPipe
  issued: number
  last: number
  expires: number
  tunnels: Set<VncPipe>
}
const grants = new Map<string, Grant>()
let server: Bun.Server<{ token: string }> | null = null
let sweeper: ReturnType<typeof setInterval> | null = null
let root = ''

const alive = (g: Grant, now = Date.now()) => now - g.last < IDLE_MS() && now - g.issued < MAX_MS() && now < g.expires

function lookup(token: string): Grant | null {
  for (const [t, g] of grants) {
    const a = Buffer.from(t)
    const b = Buffer.from(token)
    if (a.length === b.length && timingSafeEqual(a, b)) return alive(g) ? g : null
  }
  return null
}

function dropGrant(token: string) {
  const g = grants.get(token)
  if (!g) return
  for (const p of g.tunnels) p.kill()
  grants.delete(token)
}

function maybeStop() {
  if (grants.size > 0 || !server) return
  server.stop(true)
  server = null
  if (sweeper) clearInterval(sweeper)
  sweeper = null
}

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', mp3: 'audio/mpeg', oga: 'audio/ogg', wav: 'audio/wav',
}

async function ensureServer() {
  if (server) return server
  root = await ensureNoVnc()
  server = Bun.serve<{ token: string }>({
    hostname: '127.0.0.1',
    port: Number(process.env.CUBICLE_VIEWER_PORT ?? 0),
    fetch(req, srv) {
      const url = new URL(req.url)
      const host = req.headers.get('host') ?? ''
      if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) return new Response('bad host', { status: 400 })
      const m = /^\/v\/([A-Za-z0-9_-]{16,64})(\/.*)?$/.exec(url.pathname)
      const g = m ? lookup(m[1]!) : null
      if (!m || !g) return new Response('not found', { status: 404 })
      g.last = Date.now()
      const rest = m[2] ?? '/'
      if (rest === '/websockify') {
        const origin = req.headers.get('origin')
        if (origin !== `http://127.0.0.1:${srv.port}` && origin !== `http://localhost:${srv.port}`) return new Response('bad origin', { status: 403 })
        const offered = (req.headers.get('sec-websocket-protocol') ?? '').split(',').map((s) => s.trim())
        const ok = srv.upgrade(req, { data: { token: m[1]! }, headers: offered.includes('binary') ? { 'Sec-WebSocket-Protocol': 'binary' } : {} })
        return ok ? undefined : new Response('upgrade failed', { status: 400 })
      }
      const rel = normalize(rest === '/' ? '/vnc.html' : rest).replace(/^[/\\]+/, '')
      const file = join(root, rel)
      if (rel.startsWith('..') || !(file === root || file.startsWith(root + sep)) || !existsSync(file) || !statSync(file).isFile()) return new Response('not found', { status: 404 })
      return new Response(Bun.file(file), {
        headers: {
          'Content-Type': MIME[file.split('.').pop() ?? ''] ?? 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    },
    websocket: {
      open(ws) {
        const g = lookup(ws.data.token)
        if (!g) return ws.close(1008, 'token expired')
        const p = g.dial()
        g.tunnels.add(p)
        ;(ws as any).tunnel = p
        ;(async () => {
          try {
            for await (const chunk of p.stdout as AsyncIterable<Uint8Array>) {
              g.last = Date.now()
              ws.sendBinary(chunk)
            }
          } catch {}
          try {
            ws.close()
          } catch {}
        })()
        p.exited.then(() => {
          g.tunnels.delete(p)
          try {
            ws.close()
          } catch {}
        })
      },
      message(ws, data) {
        const g = lookup(ws.data.token)
        const p = (ws as any).tunnel as VncPipe | undefined
        if (!g || !p) return ws.close(1008, 'token expired')
        g.last = Date.now()
        p.stdin.write(typeof data === 'string' ? Buffer.from(data) : data)
        p.stdin.flush()
      },
      close(ws) {
        ;(ws as any).tunnel?.kill()
      },
      perMessageDeflate: false,
    },
  })
  server.unref()
  sweeper = setInterval(() => {
    for (const [t, g] of grants) if (!alive(g)) dropGrant(t)
    maybeStop()
  }, 15_000)
  sweeper.unref?.()
  return server
}

export type ViewerOpts = {
  /** How long the URL works at most. Default: the idle/maximum limits above only. */
  ttlMs?: number
  /** Added after "#": noVNC reads it in the browser and never sends it to the server (the VNC password of a Mac). */
  fragment?: Record<string, string>
}
export type ViewerHandle = { url: string; expiresAt: number; revoke(): void }

/** One takeover URL for the VNC server that dial() reaches. The first call starts the loopback server. */
export async function grantViewer(name: string, dial: () => VncPipe, o: ViewerOpts = {}): Promise<ViewerHandle> {
  const srv = await ensureServer()
  const token = randomBytes(16).toString('base64url')
  const now = Date.now()
  const expires = now + Math.min(MAX_MS(), o.ttlMs && o.ttlMs > 0 ? o.ttlMs : MAX_MS())
  grants.set(token, { name, dial, issued: now, last: now, expires, tunnels: new Set() })
  const q = new URLSearchParams({ autoconnect: '1', resize: 'remote', reconnect: '1', reconnect_delay: '1000', path: 'websockify' })
  const frag = o.fragment ? `#${new URLSearchParams(o.fragment)}` : ''
  return {
    url: `http://127.0.0.1:${srv.port}/v/${token}/vnc.html?${q}${frag}`,
    expiresAt: expires,
    revoke: () => {
      dropGrant(token)
      maybeStop()
    },
  }
}

/** One takeover URL for this Linux computer (VNC over its SSH connection). */
export async function viewerFor(t: QemuTransport, o: ViewerOpts = {}): Promise<string> {
  return (await grantViewer(t.id, () => t.tunnel('127.0.0.1', GUEST_VNC_PORT), o)).url
}

/** A revocable, expiring takeover URL for this Linux computer. */
export const viewerGrantFor = (t: QemuTransport, o: ViewerOpts = {}) => grantViewer(t.id, () => t.tunnel('127.0.0.1', GUEST_VNC_PORT), o)

/** The loopback address and port the proxy listens on, for tests and the doctor. */
export const viewerAddress = () => (server ? { hostname: server.hostname, port: server.port } : null)

/** Revoke every URL of one computer (stop, erase, ownership change). */
export function closeViewer(name: string) {
  for (const [t, g] of grants) if (g.name === name) dropGrant(t)
  maybeStop()
}

export function closeAllViewers() {
  for (const t of [...grants.keys()]) dropGrant(t)
  maybeStop()
}

export const viewerPort = () => server?.port ?? null