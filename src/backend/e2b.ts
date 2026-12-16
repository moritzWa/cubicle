/**
 * E2B desktop sandboxes. Kept as an alternative backend; local Cua VMs are the
 * default. Cloud offloading is deferred, so nothing here is wired into
 * scheduling: it is only used when CUBICLE_BACKEND=e2b or by the evals.
 */
import { Sandbox } from '@e2b/desktop'
import { Vm } from '../vm'
import type { Backend, BackendStatus, Created, Transport } from './types'

export const e2bStreamUrl = (id: string) => `https://6080-${id}.e2b.app/vnc.html?autoconnect=true&resize=scale`

export class E2bTransport implements Transport {
  readonly home = '/home/user'
  readonly display = ':0'
  constructor(readonly sbx: Sandbox, readonly id: string) {}

  async sh(cmd: string, timeoutMs = 30_000) {
    try {
      const r = await this.sbx.commands.run(cmd, { timeoutMs })
      return (r.stdout || r.stderr || '').trim()
    } catch (e: any) {
      return `ERR ${String(e?.message ?? e).slice(0, 120)}`
    }
  }

  async writeFile(path: string, data: string | Uint8Array | ArrayBuffer) {
    await this.sbx.files.write(path, data as any)
  }

  async readFile(path: string) {
    return (await this.sbx.files.read(path, { format: 'bytes' })) as Uint8Array
  }

  publicHost = (port: number) => this.sbx.getHost(port)
  screenshot = () => this.sbx.screenshot()
  viewerUrl = async () => e2bStreamUrl(this.id)
}

/** The E2B flavour of Vm keeps the sandbox handle and pause for the evals. */
export class E2bVm extends Vm {
  constructor(readonly sbx: Sandbox, id: string) {
    super(new E2bTransport(sbx, id))
  }

  static async connect(id: string, timeoutMs = 3600_000) {
    const sbx = await Sandbox.connect(id)
    await sbx.setTimeout(timeoutMs)
    return new E2bVm(sbx, id)
  }

  pause = () => (this.sbx as any).betaPause()
}

export class E2bBackend implements Backend {
  readonly kind = 'e2b'

  async create(): Promise<Created> {
    const sbx = await Sandbox.create({ timeoutMs: 10 * 60_000 })
    return { handle: sbx.sandboxId, uid: sbx.sandboxId, image: 'e2b:desktop', diskPaths: [] }
  }

  async status(handle: string): Promise<BackendStatus> {
    try {
      const info = await Sandbox.getInfo(handle)
      return { status: (info as any).state === 'paused' ? 'stopped' : 'running', uid: handle }
    } catch (e: any) {
      return /not found/i.test(String(e?.message)) ? { status: 'missing' } : { status: 'unreachable', detail: String(e?.message ?? e) }
    }
  }

  async start(handle: string) {
    await Sandbox.connect(handle)
  }

  async stop(handle: string) {
    const sbx = await Sandbox.connect(handle)
    await (sbx as any).betaPause()
  }

  async connect(handle: string) {
    const sbx = await Sandbox.connect(handle)
    await sbx.setTimeout(3600_000)
    return new E2bTransport(sbx, handle)
  }

  async destroy(handle: string) {
    await Sandbox.kill(handle)
  }

  async diskPaths() {
    return []
  }
}
