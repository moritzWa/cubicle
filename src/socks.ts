/**
 * A small SOCKS5 server that runs on the owner's Mac and makes the outbound
 * connections for a cloud computer's browser, so sites see the Mac's IP.
 *
 * Only CONNECT is supported (no UDP, no BIND). Hostnames are resolved here, on
 * the Mac. Destinations on the Mac itself or the home network (loopback,
 * private, link-local, CGNAT/Tailscale, multicast) are refused, so a web page
 * in the cloud computer cannot reach the Mac's local services or the router
 * through the tunnel.
 */
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { lookup as dnsLookup } from 'node:dns/promises'

const v4 = (ip: string) => ip.split('.').map(Number) as [number, number, number, number]

function v4Public(ip: string) {
  const [a, b, c] = v4(ip)
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

/** Expand an IPv6 address into 8 numbers, or null if it is not one. */
function v6Words(ip: string): number[] | null {
  let s = ip.split('%')[0]!
  let tail: number[] = []
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (m) {
    const [a, b, c, d] = v4(m[2]!)
    tail = [(a << 8) | b, (c << 8) | d]
    s = m[1]!.endsWith('::') ? m[1]! : m[1]!.slice(0, -1)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const part = (x: string) => (x ? x.split(':').map((h) => parseInt(h, 16)) : [])
  const head = part(halves[0]!)
  const back = halves.length === 2 ? part(halves[1]!) : []
  const fill = 8 - tail.length - head.length - back.length
  if (halves.length === 1 && fill !== 0) return null
  if (fill < 0) return null
  const words = [...head, ...Array(halves.length === 2 ? fill : 0).fill(0), ...back, ...tail]
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null
}

/** True only for addresses on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const kind = net.isIP(ip.split('%')[0]!)
  if (kind === 4) return v4Public(ip)
  if (kind !== 6) return false
  const w = v6Words(ip)
  if (!w) return false
  if (w.every((x) => x === 0)) return false
  if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return false
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the embedded IPv4.
  const embedded = `${w[6]! >> 8}.${w[6]! & 255}.${w[7]! >> 8}.${w[7]! & 255}`
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return v4Public(embedded)
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return v4Public(embedded)
  if ((w[0]! & 0xfe00) === 0xfc00) return false
  if ((w[0]! & 0xffc0) === 0xfe80) return false
  if ((w[0]! & 0xff00) === 0xff00) return false
  if (w[0] === 0x2001 && w[1] === 0x0db8) return false
  return true
}

export type SocksRequest = { cmd: number; host: string; port: number; atyp: number; length: number }

/** Parse a SOCKS5 request. null = need more bytes; throws on malformed input. */
export function parseRequest(b: Uint8Array): SocksRequest | null {
  if (b.length < 5) return null
  if (b[0] !== 5) throw new Error('not SOCKS5')
  const cmd = b[1]!
  const atyp = b[3]!
  let host: string
  let at: number
  if (atyp === 1) {
    if (b.length < 10) return null
    host = Array.from(b.subarray(4, 8)).join('.')
    at = 8
  } else if (atyp === 3) {
    const n = b[4]!
    if (b.length < 5 + n + 2) return null
    host = new TextDecoder().decode(b.subarray(5, 5 + n))
    at = 5 + n
  } else if (atyp === 4) {
    if (b.length < 22) return null
    const words = []
    for (let i = 0; i < 8; i++) words.push(((b[4 + i * 2]! << 8) | b[5 + i * 2]!).toString(16))
    host = words.join(':')
    at = 20
  } else throw new Error(`bad address type ${atyp}`)
  return { cmd, host, port: (b[at]! << 8) | b[at + 1]!, atyp, length: at + 2 }
}

export const REPLY = { ok: 0, general: 1, notAllowed: 2, netUnreachable: 3, hostUnreachable: 4, refused: 5, cmdUnsupported: 7, atypUnsupported: 8 } as const
const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])

const CONNECT_TIMEOUT_MS = 6000

export type SocksOpts = {
  host?: string
  port?: number
  /** Which resolved addresses may be dialed. Default: public internet only. */
  allow?: (ip: string) => boolean
  /** Hostname resolution, done here on the Mac. */
  lookup?: (host: string) => Promise<string[]>
  log?: (s: string) => void
}

const defaultLookup = async (host: string) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address)

/** What the per-client handler needs from a connection: a socket, or the two ends of a process's stdio joined into one Duplex. */
export type SocksClient = Duplex

/** Serve one SOCKS5 client on any duplex stream (a TCP socket, or a process's stdio under QEMU's guestfwd). */
export function serveSocks(client: SocksClient, opts: SocksOpts = {}) {
  const allow = opts.allow ?? isPublicAddress
  const lookup = opts.lookup ?? defaultLookup
  const log = opts.log ?? (() => {})
  {
    let buf = Buffer.alloc(0)
    let stage: 'greet' | 'request' | 'busy' = 'greet'
    client.on('error', () => client.destroy())
    const onData = async (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greet') {
        if (buf.length < 2) return
        if (buf[0] !== 5) return client.destroy()
        const n = buf[1]!
        if (buf.length < 2 + n) return
        const methods = buf.subarray(2, 2 + n)
        buf = buf.subarray(2 + n)
        if (!methods.includes(0)) {
          client.end(Buffer.from([5, 0xff]))
          return
        }
        client.write(Buffer.from([5, 0]))
        stage = 'request'
      }
      if (stage !== 'request') return
      let req: SocksRequest | null
      try {
        req = parseRequest(buf)
      } catch {
        return client.end(reply(REPLY.general))
      }
      if (!req) return
      stage = 'busy'
      client.off('data', onData)
      client.pause()
      const rest = buf.subarray(req.length)
      if (req.cmd !== 1) return client.end(reply(REPLY.cmdUnsupported))
      let addrs: string[]
      try {
        addrs = req.atyp === 3 ? await lookup(req.host) : [req.host]
      } catch {
        log(`resolve failed ${req.host}`)
        return client.end(reply(REPLY.hostUnreachable))
      }
      // Every allowed address, IPv4 first, until one connects: a name often has AAAA records this Mac cannot reach.
      const targets = addrs.filter((a) => allow(a)).sort((a, b) => Number(net.isIPv6(a)) - Number(net.isIPv6(b)))
      if (!targets.length) {
        log(`refused ${req.host}:${req.port} (${addrs.join(',') || 'no address'}): not a public internet address`)
        return client.end(reply(REPLY.notAllowed))
      }
      let up: net.Socket | null = null
      let lastErr: any = null
      for (const target of targets) {
        if (client.destroyed) return
        const s = await new Promise<net.Socket | null>((res) => {
          const c = net.connect({ host: target, port: req.port })
          c.setNoDelay(true)
          const timer = setTimeout(() => (lastErr = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), c.destroy(), res(null)), CONNECT_TIMEOUT_MS)
          c.once('connect', () => (clearTimeout(timer), res(c)))
          c.once('error', (e) => (clearTimeout(timer), (lastErr = e), res(null)))
        })
        if (s) {
          up = s
          break
        }
      }
      if (!up) return client.end(reply(lastErr?.code === 'ECONNREFUSED' ? REPLY.refused : REPLY.hostUnreachable))
      up.on('error', () => client.destroy())
      client.write(reply(REPLY.ok))
      if (rest.length) up.write(rest)
      client.pipe(up)
      up.pipe(client)
      client.resume()
      client.once('close', () => up.destroy())
      up.once('close', () => client.destroy())
    }
    client.on('data', onData)
  }
}

export async function startSocks(opts: SocksOpts = {}) {
  const server = net.createServer((client) => serveSocks(client, opts))
  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => res())
  })
  const port = (server.address() as net.AddressInfo).port
  return { port, stop: () => new Promise<void>((res) => server.close(() => res())) }
}
