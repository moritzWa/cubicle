/**
 * The human takeover viewer for a computer whose desktop is a VNC server.
 * Backends hand the VNC endpoint to a VncViewer, which returns the URL a
 * person opens (a noVNC page behind a short-lived, scoped proxy). The proxy is
 * the one the Linux backend uses (qemu-viewer.ts); novncViewer plugs it in
 * here. Until a viewer is set the default says so instead of leaking a raw
 * vnc:// URL with its password.
 */
import type { ViewerGrant } from './types'

export type VncTarget = { host: string; port: number; password: string | null }

export interface VncViewer {
  /** A URL where a human can see and drive the desktop behind target. A bare string cannot be revoked. */
  open(target: VncTarget, label: string, opts?: { ttlMs?: number }): Promise<string | ViewerGrant>
}

/** "vnc://:pass@127.0.0.1:5901" (what Lume reports) to its parts; null when it is not a VNC URL. */
export function parseVncUrl(url: string | null | undefined): VncTarget | null {
  if (!url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'vnc:' || !u.hostname || !u.port) return null
  const password = u.password ? decodeURIComponent(u.password) : u.username ? decodeURIComponent(u.username) : null
  return { host: u.hostname, port: Number(u.port), password }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * The noVNC proxy on this Mac in front of a VNC server that listens on this Mac's loopback (Lume's).
 * It refuses any other address: a viewer must never become a way to reach a LAN host. The VNC password
 * (Apple's VNC server only has password authentication) goes in the URL fragment, which the browser
 * keeps to itself, and nowhere else.
 */
export const novncViewer: VncViewer = {
  async open(t, label, opts = {}) {
    if (!LOOPBACK.has(t.host)) throw new Error(`refusing a viewer for ${label}: its VNC server is at ${t.host}, not on this Mac's loopback`)
    const { grantViewer, tcpPipe } = await import('./qemu-viewer')
    const host = t.host === 'localhost' ? '127.0.0.1' : t.host.replace(/^\[|\]$/g, '')
    return grantViewer(label, () => tcpPipe(host, t.port), { ttlMs: opts.ttlMs, fragment: t.password ? { password: t.password } : undefined })
  },
}

let current: VncViewer = {
  async open(_t, label) {
    throw new Error(`no takeover viewer is wired in for ${label}: the noVNC proxy is not set up in this process (setVncViewer(novncViewer), done by makeService)`)
  },
}

export const vncViewer = (): VncViewer => current
export function setVncViewer(v: VncViewer) {
  current = v
}

export const asGrant = (r: string | ViewerGrant): ViewerGrant => (typeof r === 'string' ? { url: r, expiresAt: null, revoke() {} } : r)
