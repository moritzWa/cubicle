/** In-memory backend for tests. Hooks let a test hold an operation open to prove overlap or serialization. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Backend, BackendStatus, Created, Inspected, Transport } from './types'

type FakeVm = { state: 'running' | 'stopped'; uid: string; files: Map<string, string>; log: string[] }

export class FakeBackend implements Backend {
  readonly kind = 'fake'
  vms = new Map<string, FakeVm>()
  unreachable = new Set<string>()
  /** Handles whose start() fails, or whose guest rejects connect(), as a VM with a broken guest does. */
  failStart = new Set<string>()
  failConnect = new Set<string>()
  calls: string[] = []
  /** Takeover grants handed out by transports (they stand for a viewer proxy's URLs). */
  viewerGrants: { handle: string; ttlMs: number | undefined; expiresAt: number; revoked: boolean }[] = []
  /** Time the fake proxy uses for expiry; a test with a controlled clock replaces it. */
  clock: () => number = Date.now
  /** false: a transport without viewer(), like Cua's, whose URL cannot be revoked. */
  revocableViewer = true
  /** Called inside every sh(); a test can return a promise to hold the command open. */
  onSh: (handle: string, cmd: string) => Promise<void> | void = () => {}
  /**
   * With a root directory, each VM gets a real host directory as its home and
   * spawn() runs real bash there, so profile archives can be tested end to end.
   */
  root: string | null = null
  private n = 0

  homeOf(handle: string) {
    if (!this.root) return '/home/cua'
    const dir = join(this.root, handle.replace(/[^a-zA-Z0-9_-]/g, '_'), String(this.vms.get(handle)?.uid ?? 'none'), 'home', 'cua')
    mkdirSync(dir, { recursive: true })
    return dir
  }

  async create(name: string): Promise<Created> {
    this.calls.push(`create ${name}`)
    const handle = `fake:${name}`
    this.vms.set(handle, { state: 'running', uid: `uid-${++this.n}`, files: new Map(), log: [] })
    return { handle, uid: this.vms.get(handle)!.uid, image: 'fake-image', diskPaths: [`/fake/${name}`] }
  }

  async status(handle: string): Promise<BackendStatus> {
    if (this.unreachable.has(handle)) return { status: 'unreachable', detail: 'fake network down' }
    const vm = this.vms.get(handle)
    if (!vm) return { status: 'missing' }
    return { status: vm.state, uid: vm.uid }
  }

  async start(handle: string) {
    this.calls.push(`start ${handle}`)
    const vm = this.vms.get(handle)
    if (!vm) throw new Error('missing')
    vm.state = 'running'
    if (this.failStart.has(handle)) throw new Error(`${handle} started but its guest never answered`)
  }

  async stop(handle: string) {
    this.calls.push(`stop ${handle}`)
    const vm = this.vms.get(handle)
    if (vm) vm.state = 'stopped'
  }

  async connect(handle: string): Promise<Transport> {
    if (this.failConnect.has(handle)) throw new Error('cua: unauthenticated: missing or invalid bearer token')
    const self = this
    const vm = () => {
      const v = self.vms.get(handle)
      if (!v || v.state !== 'running') throw new Error(`${handle} is not running`)
      return v
    }
    const home = this.homeOf(handle)
    return {
      id: handle,
      home,
      display: ':1',
      spawn(cmd: string, stdin?: ReadableStream<Uint8Array>) {
        vm().log.push(cmd)
        if (!self.root) throw new Error('fake spawn needs FakeBackend.root')
        return Bun.spawn(['bash', '-c', cmd], { cwd: home, env: { ...process.env, HOME: home }, stdin: stdin ?? new Blob(['']), stdout: 'pipe', stderr: 'pipe' }) as Bun.Subprocess<any, 'pipe', 'pipe'>
      },
      async sh(cmd: string) {
        vm().log.push(cmd)
        await self.onSh(handle, cmd)
        return `ok ${cmd}`
      },
      async writeFile(path: string, data: any) {
        vm().files.set(path, typeof data === 'string' ? data : new TextDecoder().decode(data))
      },
      async readFile(path: string) {
        return new TextEncoder().encode(vm().files.get(path) ?? '')
      },
      async screenshot() {
        return new Uint8Array([137, 80, 78, 71])
      },
      async viewerUrl() {
        return `http://viewer/${handle}`
      },
      ...(self.revocableViewer
        ? {
            async viewer(opts?: { ttlMs?: number }) {
              const g = { handle, ttlMs: opts?.ttlMs, expiresAt: self.clock() + (opts?.ttlMs ?? 3600_000), revoked: false }
              self.viewerGrants.push(g)
              return { url: `http://viewer/${handle}/${self.viewerGrants.length}`, expiresAt: g.expiresAt, revoke: () => void (g.revoked = true) }
            },
          }
        : {}),
    }
  }

  async destroy(handle: string) {
    this.calls.push(`destroy ${handle}`)
    this.vms.delete(handle)
  }

  /** A VM that exists without Cubicle having made it, as `cubicle adopt` finds them. */
  addExisting(handle: string, state: 'running' | 'stopped' = 'stopped') {
    this.vms.set(handle, { state, uid: `uid-${++this.n}`, files: new Map(), log: [] })
    return this.vms.get(handle)!
  }

  async inspect(handle: string): Promise<Inspected> {
    this.calls.push(`inspect ${handle}`)
    const status = await this.status(handle)
    const vm = this.vms.get(handle)
    return { status, uid: vm?.uid ?? null, image: vm ? 'fake-image' : null, diskPaths: vm ? [`/fake/${handle}`] : [] }
  }

  async diskPaths(handle: string) {
    return [`/fake/${handle}`]
  }
}
