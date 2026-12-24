/**
 * Local macOS VMs on Lume, driven directly: no Cua Spaces app, no `cua` CLI,
 * no ~/.cua records, no cua-spacesd in the guest.
 *
 * - Lifecycle: the `lume` binary (get, run --detach, stop) plus, for suspend,
 *   the Lume HTTP API of a `lume serve` (a VM can only be suspended by the
 *   process that runs it, so start goes through the API when a server is
 *   reachable and through `lume run --detach` when it is not).
 * - Identity: the bundle's own config.json (machineIdentifier + macAddress).
 * - Shell and files: `lume ssh` / `lume cp` (user lume, Lume's own password
 *   handling), or plain ssh with a Cubicle key when CUBICLE_LUME_SSH_KEY is set.
 * - Desktop: the MIT Cua Driver inside the guest (`cua-driver call ...` over
 *   that ssh), so screenshots and input keep the guest app's permission identity.
 * - Viewer: the VNC server Lume starts with every run, through a VncViewer.
 *
 * Like the Cua-based Lume backend it manages VMs that already exist and were
 * adopted (`cubicle adopt <name> --backend lume-direct`). It never creates,
 * restores or deletes a macOS VM. The browser tools are Linux-only.
 *
 * Licences: Lume is MIT (trycua/cua, legal/LICENSING.md, "Lume" under the MIT
 * default; the Cua Driver is MIT too). Lume's VNC server is Apple's
 * Virtualization framework, not a Cua component.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Backend, BackendStatus, BackupResult, Created, Inspected, Transport, VmOpts } from './types'
import { driverKey } from './keys'
import { asGrant, parseVncUrl, vncViewer, type VncTarget } from './viewer'
import { checkSpace, cloneFile } from '../backup'
import { admitArgv, lowerPriority, vmPids } from '../bouncer'
import { cubicleHome } from '../paths'

export const lumeDirectHome = () => process.env.CUBICLE_LUME_HOME ?? `${process.env.HOME}/.lume`

/** A VM name becomes a path and a command argument: keep it plain. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const bareName = (handle: string) => {
  const n = handle.replace(/^local:/, '')
  if (!NAME.test(n)) throw new Error(`bad VM name "${handle}"`)
  return n
}

const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function lumeBin(): string {
  if (process.env.CUBICLE_LUME_BIN) return process.env.CUBICLE_LUME_BIN
  const onPath = Bun.which('lume')
  if (onPath) return onPath
  // Only the binary is taken from Cua's runtime folder; none of Cua's records are read.
  const root = `${process.env.HOME}/.cua/runtimes/lume`
  try {
    for (const v of readdirSync(root).sort().reverse()) if (existsSync(join(root, v, 'lume'))) return join(root, v, 'lume')
  } catch {}
  return 'lume'
}

export type Ran = { code: number; stdout: Uint8Array; stderr: string; timedOut: boolean }
const text = (r: Ran) => new TextDecoder().decode(r.stdout)

export async function exec(argv: string[], opts: { stdin?: string | Uint8Array; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<Ran> {
  let p: Bun.Subprocess<any, 'pipe', 'pipe'>
  try {
    p = Bun.spawn(argv, {
      stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin as any]),
      stdout: 'pipe',
      stderr: 'pipe',
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
    }) as any
  } catch (e: any) {
    return { code: 127, stdout: new Uint8Array(), stderr: String(e?.message ?? e), timedOut: false }
  }
  let timedOut = false
  const timer = opts.timeoutMs ? setTimeout(() => ((timedOut = true), p.kill('SIGTERM')), opts.timeoutMs) : null
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited])
  if (timer) clearTimeout(timer)
  return { code, stdout, stderr, timedOut }
}

/** Lume prints a banner before its output; the JSON starts at the first line that opens it. */
export function extractJson(out: string): any {
  const lines = out.split('\n')
  const i = lines.findIndex((l) => /^\s*[\[{]/.test(l))
  if (i < 0) throw new Error(`no JSON in lume output: ${out.trim().slice(0, 200)}`)
  return JSON.parse(lines.slice(i).join('\n'))
}

export type LumeVm = {
  name: string
  status: string
  ipAddress?: string | null
  vncUrl?: string | null
  savedState?: boolean
  sshAvailable?: boolean | null
  memorySize?: number
  cpuCount?: number
  os?: string
}

/** Cubicle's own identity for a VM: its Lume machine identifier and MAC address, which a clone does not share. */
export function lumeUid(dir: string): string | null {
  try {
    const c = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    if (!c.machineIdentifier) return null
    return 'lume:' + createHash('sha256').update(`${c.machineIdentifier}|${c.macAddress ?? ""}`).digest('hex').slice(0, 24)
  } catch {
    return null
  }
}

/** A per-VM key installed explicitly by bin/lume-ssh-setup.ts, bound to its immutable identity. */
export function managedLumeSshKey(name: string): string | null {
  const dir = join(cubicleHome(), 'ssh', bareName(name))
  const key = join(dir, 'id_ed25519')
  if (!existsSync(key)) return null
  const binding = JSON.parse(readFileSync(join(dir, 'binding.json'), 'utf8'))
  const uid = lumeUid(join(lumeDirectHome(), bareName(name)))
  if (!uid || binding.uid !== uid) throw new Error(`managed SSH key for ${name} belongs to another VM; refusing reuse`)
  return key
}

function lumeImage(dir: string): string | null {
  try {
    const d = readFileSync(join(dir, '.manifest-digest'), 'utf8').trim()
    return d ? `lume-manifest@${d}`: null
  } catch {
    return null
  }
}

const serverUrl = () => (process.env.CUBICLE_LUME_URL ?? 'http://127.0.0.1:7777').replace(/\/$/, '')

async function api(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<{ ok: boolean; status: number; text: string } | null> {
  try {
    const r = await fetch(serverUrl() + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { ok: r.ok, status: r.status, text: await r.text() }
  } catch {
    return null
  }
}

/** How the host reaches the guest's shell and files. */
class GuestAccess {
  constructor(private readonly name: string, private readonly ip: string | null) {}

  private get key() {
    return process.env.CUBICLE_LUME_SSH_KEY || managedLumeSshKey(this.name)
  }
  get usesKey() {
    return !!this.key
  }
  private get user() {
    return process.env.CUBICLE_LUME_SSH_USER ?? 'lume'
  }

  private sshBase(): string[] {
    if (!this.ip) throw new Error(`${this.name} has no IP address yet`)
    const knownHosts = process.env.CUBICLE_LUME_SSH_KNOWN_HOSTS ?? `${this.key}.known_hosts`
    if (!existsSync(knownHosts)) throw new Error(`missing pinned SSH host key: ${knownHosts}; run bin/lume-ssh-setup.ts before using this VM`)
    return [
      process.env.CUBICLE_SSH_BIN ?? 'ssh', '-i', this.key!, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHosts}`, '-o', `HostKeyAlias=cubicle-lume-${this.name}`, '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10',
      `${this.user}@${this.ip}`,
    ]
  }

  private lumeCreds(): string[] {
    const a: string[] = []
    if (process.env.CUBICLE_LUME_SSH_USER) a.push('--user', process.env.CUBICLE_LUME_SSH_USER)
    if (process.env.CUBICLE_LUME_SSH_PASSWORD) a.push('--password', process.env.CUBICLE_LUME_SSH_PASSWORD)
    return a
  }

  /** argv that runs cmd under bash in the guest. */
  argv(cmd: string): string[] {
    if (this.key) return [...this.sshBase(), 'bash -c ' + q(cmd)]
    return [lumeBin(), 'ssh', this.name, ...this.lumeCreds(), '--', 'bash', '-c', cmd]
  }

  run(cmd: string, opts: { stdin?: string | Uint8Array; timeoutMs?: number } = {}) {
    return exec(this.argv(cmd), opts)
  }

  async put(path: string, bytes: Uint8Array) {
    const mk = 'mkdir -p "$(dirname ' + q(path) + ')"'
    if (this.key) {
      const r = await exec([...this.sshBase(), `${mk} && cat > ${q(path)}`], { stdin: bytes, timeoutMs: 120_000 })
      if (r.code !== 0) throw new Error(`write ${path} failed: ${r.stderr.trim()}`)
      return
    }
    // lume ssh is not relied on to forward stdin: go through lume cp with a private temp file.
    const mkr = await this.run(mk, { timeoutMs: 60_000 })
    if (mkr.code !== 0) throw new Error(`write ${path} failed: ${(mkr.stderr || text(mkr)).trim()}`)
    const tmp = join(tmpdir(), `cubicle-put-${randomBytes(6).toString("hex")}`)
    writeFileSync(tmp, bytes, { mode: 0o600 })
    try {
      const r = await exec([lumeBin(), 'cp', tmp, `${this.name}:${path}`, ...this.lumeCreds()], { timeoutMs: 120_000 })
      if (r.code !== 0) throw new Error(`write ${path} failed: ${(r.stderr || text(r)).trim()}`)
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  async get(path: string): Promise<Uint8Array> {
    if (this.key) {
      const r = await exec([...this.sshBase(), 'cat ' + q(path)], { timeoutMs: 120_000 })
      if (r.code !== 0) throw new Error(`read ${path} failed: ${r.stderr.trim()}`)
      return r.stdout
    }
    const tmp = join(tmpdir(), `cubicle-get-${randomBytes(6).toString("hex")}`)
    try {
      const r = await exec([lumeBin(), 'cp', `${this.name}:${path}`, tmp, ...this.lumeCreds()], { timeoutMs: 120_000 })
      if (r.code !== 0) throw new Error(`read ${path} failed: ${(r.stderr || text(r)).trim()}`)
      return new Uint8Array(readFileSync(tmp))
    } finally {
      rmSync(tmp, { force: true })
    }
  }
}

/** A running macOS VM: shell and files over ssh, desktop through the Cua Driver in the guest. */
export class LumeDirectTransport implements Transport {
  readonly display = ''
  private readonly guest: GuestAccess
  /** Streaming shell (profile archives); only with a key, because lume ssh is not relied on to forward stdin. */
  spawn?: (cmd: string, stdin?: ReadableStream<Uint8Array>) => Bun.Subprocess<any, 'pipe', 'pipe'>

  constructor(readonly id: string, readonly home: string, ip: string | null) {
    this.guest = new GuestAccess(bareName(id), ip)
    if (this.guest.usesKey)
      this.spawn = (cmd, stdin) =>
        Bun.spawn(this.guest.argv(cmd), { stdin: stdin ?? new Blob(['']), stdout: 'pipe', stderr: 'pipe' }) as Bun.Subprocess<any, 'pipe', 'pipe'>
  }

  private get driver() {
    return process.env.CUBICLE_GUEST_CUA_DRIVER ?? `${this.home}/.local/bin/cua-driver`
  }

  async sh(cmd: string, timeoutMs = 30_000) {
    const r = await this.guest.run(cmd, { stdin: '', timeoutMs })
    const out = (text(r) || r.stderr).trim()
    if (r.code !== 0 && !out) return `ERR exit ${r.code}`
    return out
  }

  writeFile(path: string, data: string | Uint8Array | ArrayBuffer) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer)
    return this.guest.put(path, bytes)
  }

  readFile(path: string) {
    return this.guest.get(path)
  }

  /** One Cua Driver tool call in the guest. Arguments that may be secret (typed text) go through a private guest file, not a command line. */
  async tool(tool: string, args: Record<string, unknown>, opts: { viaFile?: boolean; timeoutMs?: number } = {}): Promise<string> {
    const json = JSON.stringify(args)
    let cmd: string
    let file: string | null = null
    if (opts.viaFile) {
      file = `/tmp/.cubicle-args-${randomBytes(6).toString("hex")}`
      await this.guest.put(file, new TextEncoder().encode(json))
      cmd = `chmod 600 ${q(file)}; ${q(this.driver)} call ${tool} < ${q(file)}; c=$?; rm -f ${q(file)}; exit $c`
    } else cmd = `${q(this.driver)} call ${tool} ${q(json)}`
    const r = await this.guest.run(cmd, { stdin: '', timeoutMs: opts.timeoutMs ?? 60_000 })
    const out = (text(r) || r.stderr).trim()
    if (r.code !== 0) throw new Error(`cua-driver ${tool} failed (exit ${r.code}): ${out.slice(0, 300)}`)
    return out
  }

  async screenshot() {
    const file = `/tmp/.cubicle-shot-${randomBytes(6).toString("hex")}.png`
    try {
      await this.tool('get_desktop_state', { screenshot_out_file: file })
      return await this.guest.get(file)
    } finally {
      await this.guest.run('rm -f ' + q(file), { stdin: '', timeoutMs: 20_000 }).catch(() => {})
    }
  }

  // The VM has no human at its pointer. Background delivery refuses a desktop point over a background window.
  click = async (x: number, y: number) => void (await this.tool('click', { scope: 'desktop', x, y, delivery_mode: 'foreground' }))
  drag = async (x1: number, y1: number, x2: number, y2: number) =>
    void (await this.tool('drag', { scope: 'desktop', from_x: x1, from_y: y1, to_x: x2, to_y: y2, delivery_mode: 'foreground' }))
  typeText = async (text: string) => void (await this.tool('type_text', { scope: 'desktop', text }, { viaFile: true }))
  key = async (chord: string) => {
    const c = driverKey(chord)
    await this.tool(c.tool, c.args, { viaFile: c.tool === 'type_text' })
  }

  /** Put text on the guest's clipboard (VNC cut-text is not relied on). The text travels as a file, not a command line. */
  async setClipboard(value: string) {
    const f = `/tmp/.cubicle-clip-${randomBytes(6).toString("hex")}`
    await this.guest.put(f, new TextEncoder().encode(value))
    const r = await this.guest.run(`pbcopy < ${q(f)}; c=$?; rm -f ${q(f)}; exit $c`, { stdin: '', timeoutMs: 30_000 })
    if (r.code !== 0) throw new Error(`pbcopy failed: ${(r.stderr || text(r)).trim().slice(0, 200)}`)
  }

  async getClipboard(): Promise<string> {
    const r = await this.guest.run('pbpaste', { stdin: '', timeoutMs: 30_000 })
    if (r.code !== 0) throw new Error(`pbpaste failed: ${(r.stderr || text(r)).trim().slice(0, 200)}`)
    return text(r)
  }

  /** What the guest's Cua Driver can do: the daemon's grants, from the daemon that owns the permissions. */
  async driverStatus(): Promise<{ installed: boolean; accessibility: boolean; screenRecording: boolean; detail: string }> {
    const exists = await this.guest.run(`test -x ${q(this.driver)}`, { stdin: '', timeoutMs: 30_000 })
    if (exists.code !== 0) return { installed: false, accessibility: false, screenRecording: false, detail: `${this.driver} is not in the guest` }
    const r = await this.guest.run(`${q(this.driver)} permissions status --json`, { stdin: '', timeoutMs: 60_000 })
    const out = (text(r) || r.stderr).trim()
    try {
      const j = extractJson(out)
      return { installed: true, accessibility: j.accessibility === true, screenRecording: j.screen_recording === true, detail: out.slice(0, 300) }
    } catch {
      return { installed: true, accessibility: false, screenRecording: false, detail: out.slice(0, 300) }
    }
  }

  /** Where a human can see and drive the desktop: Lume's VNC server behind the shared noVNC viewer. */
  async viewerUrl() {
    return (await this.viewer()).url
  }

  async viewer(opts: { ttlMs?: number } = {}) {
    const vm = await getVm(bareName(this.id))
    const t = parseVncUrl(vm?.vncUrl)
    if (!t) throw new Error(`${this.id} reports no VNC endpoint (is it running?)`)
    return asGrant(await vncViewer().open(t, this.id, opts))
  }
}

async function getVm(name: string): Promise<LumeVm | null> {
  const r = await exec([lumeBin(), 'get', name, '--format', 'json'], { timeoutMs: 30_000 })
  const out = text(r)
  if (r.code !== 0) {
    const msg = (r.stderr + out).trim()
    if (/not found|does not exist|no such/i.test(msg)) return null
    throw new Error(msg.slice(0, 300) || `lume get ${name} exited ${r.code}`)
  }
  const j = extractJson(out)
  const vm = Array.isArray(j) ? j[0] : j
  return vm ?? null
}

export class LumeDirectBackend implements Backend {
  readonly kind = 'lume-direct'
  /** A macOS guest takes longer to boot than a Linux one. */
  protected bootTimeoutMs = 360_000

  /** The detected macOS VMs claim themselves for adopt only when CUBICLE_LUME_DIRECT=1; otherwise the Cua-based backend does. */
  owns(handle: string) {
    if (process.env.CUBICLE_LUME_DIRECT !== '1') return false
    try {
      return JSON.parse(readFileSync(join(lumeDirectHome(), bareName(handle), 'config.json'), 'utf8')).os === 'macOS'
    } catch {
      return false
    }
  }

  private guard(handle: string, opts: VmOpts) {
    if (!opts.adopted) throw new Error(`refusing to touch ${handle}: Cubicle only manages macOS VMs registered with cubicle adopt`)
  }

  vmDir(handle: string): string | null {
    const dir = join(lumeDirectHome(), bareName(handle))
    return existsSync(dir) ? dir : null
  }

  async diskPaths(handle: string) {
    const dir = this.vmDir(handle)
    return dir ? [dir] : []
  }

  async create(_name: string): Promise<Created> {
    throw new Error('Cubicle does not create macOS VMs; make one with lume (lume pull / lume create) and register it with cubicle adopt --backend lume-direct')
  }

  async restore(_dir: string, _name: string): Promise<Created> {
    throw new Error('restoring a macOS VM is not supported yet; its backup is an APFS clone of the Lume bundle (see manifest.json) that can be copied back by hand')
  }

  async destroy(handle: string, _opts: VmOpts = {}) {
    throw new Error(`refusing to delete ${handle}: Cubicle never deletes a macOS VM (delete it with lume yourself if you mean it)`)
  }

  async status(handle: string): Promise<BackendStatus> {
    const name = bareName(handle)
    let vm: LumeVm | null
    try {
      vm = await getVm(name)
    } catch (e: any) {
      return { status: 'unreachable', detail: String(e?.message ?? e).slice(0, 300) }
    }
    if (!vm) return { status: 'missing' }
    const dir = this.vmDir(name)
    const uid = dir ? lumeUid(dir) : null
    if (vm.status === 'running') return { status: 'running', uid }
    if (vm.status === 'stopped') return { status: 'stopped', uid }
    return { status: 'unreachable', detail: `lume reports state ${vm.status}` }
  }

  protected bootAdmit(name: string, secs = 240) {
    let ramGb = 8
    try {
      const bytes = JSON.parse(readFileSync(join(lumeDirectHome(), name, 'config.json'), 'utf8')).memorySize
      if (Number(bytes) > 0) ramGb = Number(bytes) / 2 ** 30
    } catch {}
    return { label: `cubicle boot ${name}`, ramGb, cores: 3, secs }
  }

  yieldCpu(handle: string) {
    try {
      lowerPriority(vmPids(this.vmDir(handle)))
    } catch {}
  }

  async start(handle: string) {
    const name = bareName(handle)
    const before = await getVm(name)
    if (!before) throw new Error(`no VM ${name}`)
    if (before.status !== 'running') {
      const admit = this.bootAdmit(name)
      const viaApi = process.env.CUBICLE_LUME_START !== 'cli' && (await api('GET', `/lume/vms/${name}`, undefined, 3000))?.ok
      if (viaApi) {
        // Wait for RAM and CPU headroom first, then let the server that can later suspend this VM run it.
        const gate = admitArgv(['/usr/bin/true'], admit)
        if (gate.length > 1) await exec(gate, { timeoutMs: 20 * 60_000 })
        const r = await api('POST', `/lume/vms/${name}/run`, { noDisplay: true, vnc: 'enabled', clipboard: false }, 120_000)
        if (!r?.ok) throw new Error(`lume serve could not start ${name}: ${r ? r.text.slice(0, 200) : "no answer"}`)
      } else {
        const r = await exec(admitArgv([lumeBin(), 'run', name, '--display', 'none', '--detach'], admit), { timeoutMs: 20 * 60_000 })
        if (r.code !== 0) throw new Error(`lume run ${name} failed: ${(r.stderr || text(r)).trim().slice(0, 300)}`)
      }
    }
    this.yieldCpu(name)
    const deadline = Date.now() + this.bootTimeoutMs
    let why = 'it never reported an IP address'
    while (Date.now() < deadline) {
      const vm = await getVm(name).catch(() => null)
      if (vm?.status === 'running' && vm.ipAddress) {
        why = 'its guest never answered over ssh'
        const t = new LumeDirectTransport(name, '/Users/lume', vm.ipAddress)
        if ((await t.sh('echo up', 15_000)) === 'up') {
          // SSH becomes available before login LaunchAgents have started the signed Driver app.
          // Do not hand the first screenshot/input call a transport whose daemon is still absent.
          why = 'its guest Driver never became ready (configure the guest login LaunchAgent)'
          try {
            await t.tool('list_apps', {}, { timeoutMs: 15_000 })
            return
          } catch (e: any) {
            // Only a missing daemon is a startup race. Permission/policy failures are not retried.
            if (!String(e?.message ?? e).includes('Cua Driver daemon is not running')) throw e
          }
        }
      }
      await sleep(Number(process.env.CUBICLE_LUME_POLL_MS ?? 2000))
    }
    // Do not leave a VM running whose guest cannot be used; its disk is kept.
    await exec([lumeBin(), 'stop', name, '--force'], { timeoutMs: 120_000 }).catch(() => {})
    throw new Error(`${handle} started but ${why}`)
  }

  async connect(handle: string): Promise<LumeDirectTransport> {
    const name = bareName(handle)
    const vm = await getVm(name)
    if (!vm || vm.status !== 'running') throw new Error(`${name} is not running`)
    const probe = new LumeDirectTransport(name, '/Users/lume', vm.ipAddress ?? null)
    const home = (await probe.sh('printf %s "$HOME"', 30_000)).trim()
    return new LumeDirectTransport(name, home.startsWith('/') ? home : '/Users/lume', vm.ipAddress ?? null)
  }

  private async waitStopped(name: string, ms: number) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      const vm = await getVm(name).catch(() => null)
      if (!vm || vm.status === 'stopped') return true
      await sleep(Number(process.env.CUBICLE_LUME_POLL_MS ?? 2000))
    }
    return false
  }

  private async syncGuest(name: string) {
    const vm = await getVm(name).catch(() => null)
    if (vm?.status !== 'running') return
    await new LumeDirectTransport(name, '/Users/lume', vm.ipAddress ?? null).sh('sync', 60_000).catch(() => {})
  }

  /** Flush the guest's disk, then power off; the disk stays. */
  async stop(handle: string, opts: VmOpts = {}) {
    this.guard(handle, opts)
    const name = bareName(handle)
    const st = await this.status(name)
    if (st.status === 'missing' || st.status === 'stopped') return
    await this.syncGuest(name)
    await exec([lumeBin(), 'stop', name, '--timeout', '60'], { timeoutMs: 180_000 })
    if (!(await this.waitStopped(name, 90_000))) {
      await exec([lumeBin(), 'stop', name, '--force'], { timeoutMs: 60_000 })
      if (!(await this.waitStopped(name, 60_000))) throw new Error(`${name} did not stop`)
    }
  }

  /** Sleep: Lume saves the VM's memory into its bundle and frees the host RAM; the next start resumes it. */
  async suspend(handle: string, opts: VmOpts = {}) {
    this.guard(handle, opts)
    const name = bareName(handle)
    const st = await this.status(name)
    if (st.status !== 'running') return
    await this.syncGuest(name)
    const r = await api('POST', `/lume/vms/${name}/suspend`, undefined, 180_000)
    if (r?.ok && (await this.waitStopped(name, 90_000))) return
    // Only the server that runs a VM can suspend it (a VM started with lume run --detach cannot); a plain stop still keeps the disk.
    await this.stop(name, opts)
  }

  async inspect(handle: string): Promise<Inspected> {
    const name = bareName(handle)
    const status = await this.status(name)
    if (status.status === 'missing') return { status, uid: null, image: null, diskPaths: [] }
    const dir = this.vmDir(name)
    if (!dir) throw new Error(`cannot find the bundle of ${name} under ${lumeDirectHome()}`)
    let os = 'macOS'
    try {
      os = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).os
    } catch {}
    if (os !== 'macOS') throw new Error(`${name} is a ${os} VM, not a macOS VM`)
    return { status, uid: lumeUid(dir), image: lumeImage(dir), diskPaths: [dir] }
  }

  /** APFS clones of every file in the VM's bundle (disk, nvram, config, saved memory): nearly free until the VM writes. */
  async backup(handle: string, dir: string, opts: VmOpts = {}): Promise<BackupResult> {
    this.guard(handle, opts)
    const name = bareName(handle)
    const st = await this.status(name)
    if (st.status !== 'stopped') throw new Error(`${name} must be stopped or suspended for a consistent backup (it is ${st.status})`)
    const src = this.vmDir(name)
    if (!src) throw new Error(`cannot find the bundle of ${name} under ${lumeDirectHome()}`)
    if (existsSync(dir)) throw new Error(`backup directory ${dir} already exists`)
    const files = readdirSync(src).filter((f) => statSync(join(src, f)).isFile()).sort()
    const bytes = files.reduce((n, f) => n + statSync(join(src, f)).size, 0)
    const { same } = checkSpace(src, dir, bytes)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    let clone = true
    try {
      for (const f of files) clone = cloneFile(join(src, f), join(dir, f)) && clone
    } catch (e) {
      rmSync(dir, { recursive: true, force: true })
      throw e
    }
    let cfg: any = {}
    try {
      cfg = JSON.parse(readFileSync(join(src, 'config.json'), 'utf8'))
    } catch {}
    const manifest = {
      version: 1, kind: 'lume-bundle', created_at: new Date().toISOString(), source_dir: src, files, bytes, clone, same_volume: same,
      lume_name: name, lume_uid: lumeUid(src), image: lumeImage(src),
      memory_mb: cfg.memorySize ? Math.round(Number(cfg.memorySize) / 2 ** 20) : null, cpu_count: cfg.cpuCount ?? null,
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    return { path: dir, bytes, clone, manifest }
  }
}

export type { VncTarget }
