/**
 * The human takeover viewer for a computer whose desktop is a VNC server.
 * Backends hand the VNC endpoint to a VncViewer, which returns the URL a
 * person opens (a noVNC page behind a short-lived, scoped proxy). The proxy
 * itself is shared with the Linux backend; until it is wired in here, the
 * default viewer says so instead of leaking a raw vnc:// URL with its password.
 */

export type VncTarget = { host: string; port: number; password: string | null }

export interface VncViewer {
  /** A URL where a human can see and drive the desktop behind target. */
  open(target: VncTarget, label: string): Promise<string>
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

let current: VncViewer = {
  async open(_t, label) {
    throw new Error(`no takeover viewer is wired in for ${label}: the noVNC proxy is shared with the Linux backend and is not set up here yet (setVncViewer)`)
  },
}

export const vncViewer = (): VncViewer => current
export function setVncViewer(v: VncViewer) {
  current = v
}
