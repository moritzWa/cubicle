/**
 * Local Cua Linux VMs (kind vm, runtime qemu) through the installed cua CLI.
 * QEMU VMs keep their disk across stop/start; gVisor containers have lost
 * their home on stop before, so they are never used for persistent computers.
 *
 * Safety: this backend only ever creates, stops, erases or backs up sandboxes
 * whose name starts with CUBICLE_CUA_PREFIX (default "cubicle-"), so it cannot
 * touch Spaces that Cubicle did not create. The one exception is a VM the owner
 * registered with `cubicle adopt`: the service passes { adopted: true } for it,
 * and creating under a foreign name is still refused.
 */
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { Backend, BackendStatus, BackupResult, Created, Inspected, Transport, VmOpts } from './types'
import { provisionCua, installAgents } from './provision-cua'
import { backupQemuDisk, restoreQemuDisk } from '../backup'

const CUA = () => process.env.CUBICLE_CUA_BIN ?? 'cua'
export const cuaPrefix = () => process.env.CUBICLE_CUA_PREFIX ?? 'cubicle-'
const IMAGE = () => process.env.CUBICLE_CUA_IMAGE ?? 'linux'
const MEMORY = () => process.env.CUBICLE_CUA_MEMORY ?? '3GB'

type Run = { code: number; stdout: Uint8Array; stderr: string }

async function run(args: string[], opts: { stdin?: Uint8Array | string; timeoutMs?: number } = {}): Promise<Run> {
  const p = Bun.spawn([CUA(), ...args], {
    stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin as any]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timer: ReturnType<typeof setTimeout> | null = null
  if (opts.timeoutMs) timer = setTimeout(() => p.kill('SIGTERM'), opts.timeoutMs)
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).bytes(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  if (timer) clearTimeout(timer)
  return { code, stdout, stderr }
}

const text = (r: Run) => new TextDecoder().decode(r.stdout)

async function cuaJson(args: string[], timeoutMs = 60_000) {
  const r = await run(['--json', ...args], { timeoutMs })
  if (r.code !== 0) throw new CuaError(r.code, (r.stderr || text(r)).trim())
  return JSON.parse(text(r))
}

export class CuaError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

const ref = (handle: string) => (handle.includes(':') ? handle : `local:${handle}`)
const bare = (handle: string) => handle.replace(/^local:/, '')

function assertOurs(handle: string, opts: VmOpts = {}) {
  if (opts.adopted) return
  if (!bare(handle).startsWith(cuaPrefix()))
    throw new Error(`refusing to touch ${handle}: Cubicle only manages sandboxes named ${cuaPrefix()}*`)
}

/** The daemon's own record of the sandbox; created_at + image digest identify this exact VM. */
function sandboxRecord(handle: string): any | null {
  const file = `${process.env.HOME}/.cua/sandboxes/${bare(handle)}.json`
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function cuaUid(handle: string): string | null {
  const r = sandboxRecord(handle)
  return r?.created_at ? `${r.created_at}|${r.image_info?.digest ?? ''}` : null
}

export class CuaTransport implements Transport {
  readonly home = '/home/cua'
  readonly display = ':1'
  constructor(readonly id: string) {}

  async sh(cmd: string, timeoutMs = 30_000) {
    // -i runs argv without a second shell, so the command reaches bash unmangled.
    const r = await run(['sandbox', 'exec', '-i', ref(this.id), '--', 'bash', '-c', cmd], { stdin: '', timeoutMs })
    const out = (text(r) || r.stderr).trim()
    if (r.code !== 0 && !out) return `ERR exit ${r.code}`
    return out
  }

  async writeFile(path: string, data: string | Uint8Array | ArrayBuffer) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer)
    const r = await run(
      ['sandbox', 'exec', '-i', ref(this.id), '--', 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', path],
      { stdin: bytes, timeoutMs: 120_000 },
    )
    if (r.code !== 0) throw new Error(`write ${path} failed: ${r.stderr.trim()}`)
  }

  async readFile(path: string) {
    const r = await run(['sandbox', 'exec', '-i', ref(this.id), '--', 'cat', path], { stdin: '', timeoutMs: 120_000 })
    if (r.code !== 0) throw new Error(`read ${path} failed: ${r.stderr.trim()}`)
    return r.stdout
  }

  async screenshot() {
    const out = `${tmpdir()}/cubicle-shot-${randomBytes(4).toString('hex')}.png`
    const r = await run(['sandbox', 'screenshot', ref(this.id), '-o', out], { timeoutMs: 30_000 })
    if (r.code !== 0) throw new Error(`screenshot failed: ${r.stderr.trim()}`)
    const f = Bun.file(out)
    const bytes = await f.bytes()
    await f.delete()
    return bytes
  }

  async viewerUrl() {
    const j = await cuaJson(['sandbox', 'view', ref(this.id), '--no-open'])
    return String(j.url ?? j.viewer_url ?? JSON.stringify(j))
  }
}

export class CuaBackend implements Backend {
  readonly kind = 'cua-qemu'

  async create(name: string): Promise<Created> {
    assertOurs(name)
    if (sandboxRecord(name)) throw new Error(`a Cua sandbox named ${name} already exists`)
    await cuaJson(
      ['sandbox', 'create', IMAGE(), '--kind', 'vm', '--runtime', 'qemu', '--name', name, '--memory', MEMORY(), '--wait', 'desktop'],
      15 * 60_000,
    )
    const t = new CuaTransport(name)
    await provisionCua(t)
    const rec = sandboxRecord(name)
    return {
      handle: ref(name),
      uid: cuaUid(name),
      image: rec?.image_info?.pinned_ref ?? null,
      diskPaths: await this.diskPaths(name),
    }
  }

  async status(handle: string): Promise<BackendStatus> {
    try {
      const j = await cuaJson(['sandbox', 'info', ref(handle)], 30_000)
      const st = String(j.state ?? j.status)
      if (st === 'running' || st === 'ready') return { status: 'running', uid: cuaUid(handle) }
      if (st.startsWith('stopped') || st === 'suspended') return { status: 'stopped', uid: cuaUid(handle) }
      return { status: 'unreachable', detail: `cua reports state ${st}` }
    } catch (e: any) {
      if (/not found/i.test(String(e?.message))) return { status: 'missing' }
      return { status: 'unreachable', detail: String(e?.message ?? e).slice(0, 300) }
    }
  }

  async start(handle: string) {
    await cuaJson(['spaces', 'start', ref(handle)], 5 * 60_000)
    const t = new CuaTransport(handle)
    const deadline = Date.now() + 180_000
    let rejectedSince = 0
    let why = 'its guest never answered'
    while (Date.now() < deadline) {
      const out = await t.sh('echo up', 15_000)
      if (out === 'up') return
      // A guest that answers but rejects the host's token will not fix itself
      // (seen after Cua's warm pool handed out a VM and then killed it).
      if (/unauthenticated/i.test(out)) {
        rejectedSince ||= Date.now()
        if (Date.now() - rejectedSince > 45_000) {
          why = `its guest rejects Cua's token (${out.slice(0, 120)}); this VM's identity no longer matches Cua's record`
          break
        }
      } else rejectedSince = 0
      await Bun.sleep(2000)
    }
    // Do not leave a VM running whose guest cannot be used; its disk is kept.
    await cuaJson(['spaces', 'stop', ref(handle)], 120_000).catch(() => {})
    throw new Error(`${handle} started but ${why}`)
  }

  /** Close browsers gracefully and sync, so the disk is consistent, then power off. */
  async stop(handle: string, opts: VmOpts = {}) {
    assertOurs(handle, opts)
    const st = await this.status(handle)
    if (st.status === 'running') {
      const t = new CuaTransport(handle)
      // An adopted VM may run a browser Cubicle did not launch; ask it to quit so its profile is flushed.
      const quit = opts.adopted ? "pkill -TERM -f '/chrom(e|ium)' 2>/dev/null; sleep 3; " : ''
      await t.sh(`cubicle-browser stop-all >/dev/null 2>&1; ${quit}sync`, 60_000)
    }
    if (st.status !== 'missing') await cuaJson(['spaces', 'stop', ref(handle)], 120_000)
  }

  async connect(handle: string) {
    const t = new CuaTransport(handle)
    await installAgents(t)
    return t
  }

  async destroy(handle: string, opts: VmOpts = {}) {
    assertOurs(handle, opts)
    const r = await run(['sandbox', 'rm', ref(handle), '--force'], { timeoutMs: 120_000 })
    if (r.code !== 0 && !/not found/i.test(r.stderr)) throw new Error(`cua rm failed: ${r.stderr.trim()}`)
  }

  /** The VM's own directory: disk.qcow2 (overlay), efivars, bulk image. */
  vmDir(handle: string): string | null {
    const rec = sandboxRecord(handle)
    return rec?.bulk ? dirname(rec.bulk) : null
  }

  async diskPaths(handle: string) {
    const dir = this.vmDir(handle)
    return dir ? [dir] : []
  }

  async inspect(handle: string): Promise<Inspected> {
    const status = await this.status(handle)
    const rec = sandboxRecord(handle)
    if (status.status !== 'missing' && !rec?.bulk) throw new Error(`${handle} is not a local QEMU VM with its own disk; only those can be adopted`)
    return { status, uid: cuaUid(handle), image: rec?.image_info?.pinned_ref ?? null, diskPaths: await this.diskPaths(handle) }
  }

  async backup(handle: string, dir: string, opts: VmOpts = {}): Promise<BackupResult> {
    assertOurs(handle, opts)
    const st = await this.status(handle)
    if (st.status !== 'stopped') throw new Error(`${handle} must be stopped for a consistent backup (it is ${st.status})`)
    const vmDir = this.vmDir(handle)
    if (!vmDir) throw new Error(`cannot find the disk of ${handle}`)
    const rec = sandboxRecord(handle)
    return backupQemuDisk(vmDir, dir, {
      cua_name: bare(handle),
      cua_uid: cuaUid(handle),
      image: rec?.image_info?.pinned_ref ?? null,
      memory_mb: rec?.memory_mb ?? null,
      cpu_count: rec?.cpu_count ?? null,
    })
  }

  /**
   * A new VM from the same pinned image, stopped before first use, then its
   * disk replaced by the backup's (keyring, profiles and all), then booted.
   */
  async restore(dir: string, name: string): Promise<Created> {
    assertOurs(name)
    if (sandboxRecord(name)) throw new Error(`a Cua sandbox named ${name} already exists; erase it or restore under another name`)
    const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'))
    const image = manifest.image ?? IMAGE()
    const mem = manifest.memory_mb ? `${manifest.memory_mb}MB` : MEMORY()
    await cuaJson(['sandbox', 'create', image, '--kind', 'vm', '--runtime', 'qemu', '--name', name, '--memory', mem, '--wait', 'tcp:env'], 15 * 60_000)
    await cuaJson(['spaces', 'stop', ref(name)], 120_000)
    const vmDir = this.vmDir(name)
    if (!vmDir) throw new Error(`cannot find the disk of the new VM ${name}`)
    await restoreQemuDisk(dir, vmDir)
    await this.start(name)
    return { handle: ref(name), uid: cuaUid(name), image, diskPaths: [vmDir] }
  }
}
