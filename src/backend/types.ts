/** What the computer service needs from a place that runs computers. */

/** A takeover URL a person opens in a browser: scoped to one computer, expiring, revocable. */
export type ViewerGrant = {
  url: string
  /** Epoch ms after which the URL stops working, or null when the backend cannot say. */
  expiresAt: number | null
  /** Stop the URL (and any open session on it) now. A no-op where the backend cannot revoke. */
  revoke(): void
}

/** A live connection to one running computer. */
export interface Transport {
  readonly id: string
  /** Home directory of the desktop user inside the computer. */
  readonly home: string
  /** X display the desktop runs on, e.g. ":1". */
  readonly display: string
  /** Run a shell command; never throws, returns stdout+stderr. */
  sh(cmd: string, timeoutMs?: number): Promise<string>
  /** Write a file without the content ever appearing on a command line. */
  writeFile(path: string, data: string | Uint8Array | ArrayBuffer): Promise<void>
  readFile(path: string): Promise<Uint8Array>
  screenshot(): Promise<Uint8Array>
  /** URL where a human can see and drive the desktop. */
  viewerUrl(): Promise<string>
  /** Like viewerUrl, but expiring and revocable; the service layer uses it when the transport has it. */
  viewer?(opts?: { ttlMs?: number }): Promise<ViewerGrant>
  /** Public HTTPS host that reaches this port inside the computer (cloud sandboxes only). */
  publicHost?(port: number): string
  /** Desktop input for computers without X (macOS); the Linux computers use xdotool over sh(). */
  click?(x: number, y: number): Promise<void>
  drag?(x1: number, y1: number, x2: number, y2: number): Promise<void>
  typeText?(text: string): Promise<void>
  key?(chord: string): Promise<void>
  /** Run a shell command with streaming stdin/stdout (profile archives). */
  spawn?(cmd: string, stdin?: ReadableStream<Uint8Array>): Bun.Subprocess<any, 'pipe', 'pipe'>
}

export type BackendStatus =
  | { status: 'running'; uid: string | null }
  | { status: 'stopped'; uid: string | null }
  | { status: 'missing' }
  | { status: 'unreachable'; detail: string }

export type Created = {
  handle: string
  uid: string | null
  image: string | null
  diskPaths: string[]
  /** Things provisioning wants in the audit log (e.g. viewer_fix). */
  events?: { action: string; detail: string }[]
}

export type BackupResult = {
  path: string
  bytes: number
  clone: boolean
  manifest: Record<string, unknown>
}

/** Adopted VMs were not made by Cubicle; backends that guard by name let these through. */
export type VmOpts = { adopted?: boolean }

export type Inspected = { status: BackendStatus; uid: string | null; image: string | null; diskPaths: string[] }

export interface Backend {
  readonly kind: string
  /** Make a new computer. Only ever called from an explicit create. */
  create(name: string): Promise<Created>
  status(handle: string): Promise<BackendStatus>
  /** Boot the same computer from its own disk. */
  start(handle: string): Promise<void>
  /** Shut down, keeping the disk. */
  stop(handle: string, opts?: VmOpts): Promise<void>
  connect(handle: string): Promise<Transport>
  /** Deletes the computer and its disk. Only the confirmed erase path calls this. */
  destroy(handle: string, opts?: VmOpts): Promise<void>
  diskPaths(handle: string): Promise<string[]>
  /** Full-disk backup of a stopped computer into dir. */
  backup?(handle: string, dir: string, opts?: VmOpts): Promise<BackupResult>
  /** Read-only look at an existing VM for `cubicle adopt`: never starts, stops or writes to it. */
  inspect?(handle: string): Promise<Inspected>
  /** Lower the priority of a running VM's host processes, so it cannot starve the desktop. Best effort. */
  yieldCpu?(handle: string): void
  /** Sleep that keeps memory (suspend), where the backend has it; otherwise the sweep stops the computer. */
  suspend?(handle: string, opts?: VmOpts): Promise<void>
  /** Whether this backend is the one for an existing VM, so adopt can pick it without --backend. */
  owns?(handle: string): boolean
  /** Create a computer named name from a backup directory. */
  restore?(dir: string, name: string): Promise<Created>
}

export class ComputerUnavailable extends Error {
  constructor(
    readonly computer: { id: string; name: string; cua_id: string | null },
    readonly reason: string,
  ) {
    super(
      `existing computer unavailable: "${computer.name}" (${computer.id}${computer.cua_id ? `, ${computer.cua_id}` : ''}): ${reason}. ` +
        'Cubicle will not create a replacement on its own. Ask the user to check it (cubicle computers), restore it from a backup (cubicle restore), or create a new computer explicitly.',
    )
  }
}
