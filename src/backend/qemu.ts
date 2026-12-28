/**
 * Local Linux computers on QEMU/HVF, driven directly. No Cua Spaces app, cua
 * CLI, cua daemon, cua-spacesd or ~/.cua record is used anywhere in this file.
 *
 *   ~/.cubicle/images/<base>.qcow2   immutable pinned base (see qemu-image.ts)
 *   ~/.cubicle/vms/<name>/           one directory per computer, owned by Cubicle
 *       vm.json        registry record (uid = created_at|base sha256, ports, pid)
 *       disk.qcow2     per-computer overlay on the base
 *       efivars.qcow2  UEFI variables
 *       seed.iso       cloud-init NoCloud seed (user key, host key, hostname)
 *       id_ed25519     SSH client key, host_ed25519: the guest host key we pinned
 *       (QMP and SSH-control sockets live in /tmp/cubicle-run-<uid>/, a short private path; see runDir)
 *       qemu.pid       pid of the daemonized QEMU (it is its own session leader)
 *
 * Network is QEMU user-mode NAT. The only host port is an SSH forward bound to
 * 127.0.0.1. The desktop is reached over that SSH connection (see
 * qemu-viewer.ts), so VNC is never exposed on a host port. Everything the
 * Transport does goes through the system ssh with a per-VM key, a pinned host
 * key and -F /dev/null. File contents and shell commands travel on stdin, never
 * on a command line.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, chmodSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Backend, BackendStatus, BackupResult, Created, Inspected, Transport, VmOpts } from './types'
import { installAgents, provisionCua } from './provision-cua'
import { backupQemuDisk, restoreQemuDisk } from '../backup'
import { admitArgv, lowerPriority, vmPids, type Admit } from '../bouncer'
import { cubicleHome } from '../paths'
import { installNetworkPolicy, netdevArg, netModeFor, type NetMode } from './qemu-net'
import { withImageLock } from './qemu-image-lock'
import { strictImageReferences } from './qemu-image-refs'

export const qemuPrefix = () => process.env.CUBICLE_QEMU_PREFIX ?? 'cubicle-'
export const vmsRoot = () => process.env.CUBICLE_QEMU_VMS ?? `${cubicleHome()}/vms`
export const imagesRoot = () => process.env.CUBICLE_QEMU_IMAGES ?? `${cubicleHome()}/images`
const QEMU = () => process.env.CUBICLE_QEMU_BIN ?? '/opt/homebrew/bin/qemu-system-aarch64'
const QEMU_IMG = () => process.env.CUBICLE_QEMU_IMG ?? '/opt/homebrew/bin/qemu-img'
const SSH = () => process.env.CUBICLE_SSH_BIN ?? '/usr/bin/ssh'
const SSH_KEYGEN = () => process.env.CUBICLE_SSH_KEYGEN_BIN ?? '/usr/bin/ssh-keygen'
const MEMORY_MB = () => Number(process.env.CUBICLE_QEMU_MEMORY_MB ?? 3072)
const CPUS = () => Number(process.env.CUBICLE_QEMU_CPUS ?? 2)
const DISK_GB = () => Number(process.env.CUBICLE_QEMU_DISK_GB ?? 20)
const ACCEL = () => process.env.CUBICLE_QEMU_ACCEL ?? 'hvf'
const CPU_MODEL = () => process.env.CUBICLE_QEMU_CPU ?? 'host'
const BOOT_TIMEOUT_MS = () => Number(process.env.CUBICLE_QEMU_BOOT_TIMEOUT_MS ?? 900_000)
/** Prints "up" once the desktop answers; a test with a fake guest overrides it. */
const READY_CMD = () => process.env.CUBICLE_QEMU_READY_CMD ?? 'DISPLAY=:1 xdotool getdisplaygeometry >/dev/null 2>&1 && echo up'
export const GUEST_USER = 'cua'

// ---- images -----------------------------------------------------------------

export type BaseImage = { path: string; sha256: string; size: number; manifest?: any }

export async function sha256File(path: string): Promise<string> {
  const h = new Bun.CryptoHasher('sha256')
  const reader = Bun.file(path).stream().getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    h.update(value)
  }
  return h.digest('hex')
}

/**
 * The base image new computers start from: CUBICLE_QEMU_BASE (a file), or the
 * one images/current.json names. The file is hashed and compared with the
 * recorded sha256 before any computer is made from it; a hash that was already
 * checked for this exact size and mtime is not recomputed.
 */
export async function currentBase(): Promise<BaseImage> {
  const dir = imagesRoot()
  let path = process.env.CUBICLE_QEMU_BASE
  let want: string | null = null
  let manifest: any
  if (!path) {
    const cur = join(dir, 'current.json')
    if (!existsSync(cur)) throw new Error(`no base image: ${cur} is missing. Build one with vmagent/build-image.sh`)
    const j = JSON.parse(readFileSync(cur, 'utf8'))
    path = join(dir, j.file)
    want = j.sha256
    const mf = join(dir, `${j.file}.json`)
    if (existsSync(mf)) manifest = JSON.parse(readFileSync(mf, 'utf8'))
  }
  if (!existsSync(path)) throw new Error(`base image ${path} is missing`)
  path = realpathSync(path)
  const st = statSync(path)
  const stamp = `${path}.verified`
  let sha: string | null = null
  if (existsSync(stamp)) {
    const [size, mtime, h] = readFileSync(stamp, 'utf8').trim().split(':')
    if (Number(size) === st.size && Number(mtime) === Math.floor(st.mtimeMs) && h) sha = h
  }
  if (!sha) {
    sha = await sha256File(path)
    try {
      writeFileSync(stamp, `${st.size}:${Math.floor(st.mtimeMs)}:${sha}\n`)
    } catch {}
  }
  if (want && sha !== want) throw new Error(`base image ${path} has sha256 ${sha}, expected ${want}; refusing to boot from it`)
  return { path, sha256: sha, size: st.size, manifest }
}

// ---- registry ---------------------------------------------------------------

export type VmRecord = {
  version: 1
  name: string
  uid: string
  created_at: string
  base: { path: string; sha256: string }
  memory_mb: number
  cpus: number
  disk_gb: number
  /** Only while running. */
  ssh_port: number | null
  pid: number | null
  started_at: string | null
  /** Guest network: 'restricted' (default; absent means restricted) or 'open' (image builds only). See qemu-net.ts. */
  net?: NetMode
  /** Timing of the last boot, for measurements. */
  boot?: { launch_ms: number; ssh_ms: number; desktop_ms: number | null; total_ms: number }
}

export const vmDirOf = (name: string) => join(vmsRoot(), name)

/**
 * Unix socket paths are limited to 103 bytes, so the QMP and SSH-control sockets live in a short,
 * private runtime directory instead of the VM directory: /tmp/cubicle-run-<uid>/<12 hex of sha256(name)>.<kind>.
 */
export function runDir() {
  const dir = process.env.CUBICLE_QEMU_RUN ?? `/tmp/cubicle-run-${process.getuid?.() ?? 0}`
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== (process.getuid?.() ?? st.uid) || (st.mode & 0o077) !== 0) throw new Error(`${dir} must be a private directory owned by you`)
  return dir
}
const sockId = (name: string) => new Bun.CryptoHasher('sha256').update(name).digest('hex').slice(0, 12)
export const qmpSock = (name: string) => join(runDir(), `${sockId(name)}.qmp`)
export const ctlSock = (name: string) => join(runDir(), `${sockId(name)}.ssh`)
const recFile = (name: string) => join(vmDirOf(name), 'vm.json')

export function readRecord(name: string): VmRecord | null {
  try {
    return JSON.parse(readFileSync(recFile(name), 'utf8'))
  } catch {
    return null
  }
}

function writeRecord(r: VmRecord) {
  const f = recFile(r.name)
  writeFileSync(`${f}.tmp`, JSON.stringify(r, null, 2) + '\n', { mode: 0o600 })
  renameSync(`${f}.tmp`, f)
}

export const bare = (handle: string) => handle.replace(/^qemu:/, '')

export function assertOurs(handle: string) {
  const n = bare(handle)
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(n)) throw new Error(`bad computer name ${handle}`)
  if (!n.startsWith(qemuPrefix())) throw new Error(`refusing to touch ${handle}: Cubicle only manages computers named ${qemuPrefix()}*`)
}

/** Every record under vmsRoot, plus every base image a backup still needs: what image GC must not delete. */
export function imageReferences(): Map<string, string[]> {
  return strictImageReferences()
}

// ---- processes and ports ------------------------------------------------------

function cmdline(pid: number): string {
  return Bun.spawnSync(['ps', '-o', 'command=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString().trim()
}

/** Is pid our QEMU for this computer (not a recycled pid)? */
export function isQemuFor(pid: number | null, name: string): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  return cmdline(pid).includes(`-name ${name} `)
}

export async function freePort(): Promise<number> {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const p = l.port
  l.stop(true)
  return p
}

/** One QMP exchange: connect, negotiate, run the commands in order, return each reply. */
export function qmp(sock: string, cmds: { execute: string; arguments?: unknown }[], timeoutMs = 5000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    let buf = ''
    let stage = 0
    let next = 0
    const out: any[] = []
    let settled = false
    const fin = (e?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (e) reject(e)
      else resolve(out)
    }
    const timer = setTimeout(() => fin(new Error(`qmp ${sock} timed out`)), timeoutMs)
    const sendNext = (s: any) => {
      if (next >= cmds.length) {
        fin()
        s.end()
        return
      }
      s.write(JSON.stringify(cmds[next++]) + '\n')
    }
    Bun.connect({
      unix: sock,
      socket: {
        data(s, d) {
          buf += Buffer.from(d).toString()
          let i: number
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim()
            buf = buf.slice(i + 1)
            if (!line) continue
            const m = JSON.parse(line)
            if (m.event) continue
            if (m.QMP) {
              stage = 1
              s.write(JSON.stringify({ execute: 'qmp_capabilities' }) + '\n')
            } else if (m.error) {
              s.end()
              return fin(new Error(`qmp: ${m.error.desc}`))
            } else if ('return' in m) {
              if (stage === 1) {
                stage = 2
                sendNext(s)
              } else {
                out.push(m.return)
                sendNext(s)
              }
            }
          }
        },
        close() {
          // quit closes the socket right after its reply
          if (!settled) fin(out.length >= cmds.length - 1 && cmds.at(-1)?.execute === 'quit' ? undefined : new Error('qmp closed'))
        },
        error(_s, e) {
          fin(e)
        },
      },
    }).catch((e) => fin(e))
  })
}

// ---- ssh ----------------------------------------------------------------------

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function sshBase(name: string, port: number): string[] {
  const d = vmDirOf(name)
  return [
    SSH(), '-F', '/dev/null', '-i', join(d, 'id_ed25519'),
    '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no',
    '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${join(d, 'known_hosts')}`, '-o', `HostKeyAlias=${name}`,
    '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=15', '-o', 'LogLevel=ERROR',
    '-o', 'ControlMaster=auto', '-o', `ControlPath=${ctlSock(name)}`, '-o', 'ControlPersist=30',
    '-p', String(port), `${GUEST_USER}@127.0.0.1`,
  ]
}

export class QemuTransport implements Transport {
  readonly home = `/home/${GUEST_USER}`
  readonly display = ':1'
  constructor(readonly id: string) {}

  private args() {
    const r = readRecord(this.id)
    if (!r?.ssh_port) throw new Error(`${this.id} is not running (no SSH port)`)
    return sshBase(this.id, r.ssh_port)
  }

  /** The command is the stdin of a fixed wrapper, so it is on no command line. */
  async sh(cmd: string, timeoutMs = 30_000) {
    const bytes = new TextEncoder().encode(cmd)
    let argv: string[]
    try {
      argv = [...this.args(), `f=$(mktemp) && head -c ${bytes.length} > "$f" && bash "$f" </dev/null 2>&1; rc=$?; rm -f "$f"; exit $rc`]
    } catch (e: any) {
      return `ERR ${e.message}`
    }
    const p = Bun.spawn(argv, { stdin: new Blob([bytes]), stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs)
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    clearTimeout(timer)
    const text = (out + (err && !out.includes(err) ? err : '')).trim()
    if (code !== 0 && !text) return `ERR exit ${code}`
    return text
  }

  async writeFile(path: string, data: string | Uint8Array | ArrayBuffer) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer)
    const p = Bun.spawn([...this.args(), `mkdir -p "$(dirname ${q(path)})" && cat > ${q(path)}`], { stdin: new Blob([bytes as any]), stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => p.kill('SIGTERM'), 120_000)
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
    clearTimeout(timer)
    if (code !== 0) throw new Error(`write ${path} failed: ${err.trim()}`)
  }

  async readFile(path: string) {
    const p = Bun.spawn([...this.args(), `cat -- ${q(path)}`], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => p.kill('SIGTERM'), 120_000)
    const [out, err, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited])
    clearTimeout(timer)
    if (code !== 0) throw new Error(`read ${path} failed: ${err.trim()}`)
    return out
  }

  async screenshot() {
    const p = Bun.spawn([...this.args(), 'DISPLAY=:1 maim --format png 2>/dev/null'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => p.kill('SIGTERM'), 30_000)
    const [out, code] = await Promise.all([new Response(p.stdout).bytes(), p.exited])
    clearTimeout(timer)
    if (code !== 0 || out.length < 8 || out[0] !== 0x89 || out[1] !== 0x50) throw new Error(`screenshot failed (exit ${code}, ${out.length} bytes)`)
    return out
  }

  /** Put text on the guest clipboard. Xtigervnc's vncconfig pushes it to a connected viewer. The text travels on stdin. */
  async setClipboard(text: string) {
    const p = Bun.spawn([...this.args(), 'DISPLAY=:1 xclip -selection clipboard -i >/dev/null 2>&1'], { stdin: new Blob([new TextEncoder().encode(text)]), stdout: 'pipe', stderr: 'pipe' })
    if ((await p.exited) !== 0) throw new Error('setting the guest clipboard failed')
  }

  async getClipboard() {
    const p = Bun.spawn([...this.args(), 'DISPLAY=:1 xclip -selection clipboard -o 2>/dev/null'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(p.stdout).text()
    await p.exited
    return out
  }

  /** For profile archives: streaming stdin and stdout. The command line must not carry secrets. */
  spawn(cmd: string, stdin?: ReadableStream<Uint8Array>) {
    return Bun.spawn([...this.args(), `bash -c ${q(cmd)}`], {
      stdin: stdin ?? new Blob(['']),
      stdout: 'pipe',
      stderr: 'pipe',
    }) as Bun.Subprocess<any, 'pipe', 'pipe'>
  }

  /** A byte pipe to host:port inside the computer, over the same SSH connection (the viewer uses it for VNC). */
  tunnel(host: string, port: number) {
    return Bun.spawn([...this.args().slice(0, -1), '-W', `${host}:${port}`, ...this.args().slice(-1)], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  }

  async viewerUrl() {
    const { viewerFor } = await import('./qemu-viewer')
    return viewerFor(this)
  }

  async viewer(opts: { ttlMs?: number } = {}) {
    const { viewerGrantFor } = await import('./qemu-viewer')
    return viewerGrantFor(this, opts)
  }
}

// ---- backend ------------------------------------------------------------------

export type QemuOpts = {
  /** What makes a fresh computer a Cubicle computer. Default provisionCua; tests with a fake guest pass a no-op. */
  provision?: (t: Transport) => Promise<unknown>
  installAgents?: (t: Transport) => Promise<unknown>
}

export type CreateOpts = { base?: BaseImage; diskGb?: number; memoryMb?: number; desktop?: boolean; provision?: boolean; network?: NetMode }

const firmware = () => {
  const c = [process.env.CUBICLE_QEMU_FIRMWARE, '/opt/homebrew/share/qemu/edk2-aarch64-code.fd', '/usr/local/share/qemu/edk2-aarch64-code.fd'].filter(Boolean) as string[]
  const f = c.find((p) => existsSync(p))
  if (!f) throw new Error('edk2-aarch64-code.fd not found; set CUBICLE_QEMU_FIRMWARE')
  return f
}
const varsTemplate = () => firmware().replace('edk2-aarch64-code.fd', 'edk2-arm-vars.fd')

function run(argv: string[], cwd?: string) {
  const r = Bun.spawnSync(argv, { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (!r.success) throw new Error(`${argv[0]} failed: ${(r.stderr.toString() || r.stdout.toString()).trim().slice(0, 400)}`)
  return r.stdout.toString()
}

export class QemuBackend implements Backend {
  readonly kind: string = 'qemu'
  constructor(protected opts: QemuOpts = {}) {}

  owns(handle: string) {
    return readRecord(bare(handle)) !== null
  }

  private bootAdmit(name: string, memoryMb: number, secs = 120): Admit {
    return { label: `cubicle boot ${name}`, ramGb: memoryMb / 1024, cores: CPUS(), secs }
  }

  yieldCpu(handle: string) {
    try {
      lowerPriority(vmPids(vmDirOf(bare(handle))))
    } catch {}
  }

  async create(name: string, co: CreateOpts = {}): Promise<Created> {
    return withImageLock(() => this.createLocked(name, co))
  }

  private async createLocked(name: string, co: CreateOpts): Promise<Created> {
    assertOurs(name)
    name = bare(name)
    const dir = vmDirOf(name)
    if (existsSync(dir)) throw new Error(`a computer named ${name} already exists`)
    const base = co.base ?? (await currentBase())
    return this.build(name, base, co, null)
  }

  /** Make the VM directory (keys, overlay, efivars, seed) and boot it. A backup directory replaces the overlay. */
  private async build(name: string, base: BaseImage, co: CreateOpts, fromBackup: string | null): Promise<Created> {
    const dir = vmDirOf(name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      const created = new Date().toISOString()
      const rec: VmRecord = {
        version: 1, name, uid: `${created}|${base.sha256}`, created_at: created,
        base: { path: base.path, sha256: base.sha256 },
        memory_mb: co.memoryMb ?? MEMORY_MB(), cpus: CPUS(), disk_gb: co.diskGb ?? DISK_GB(),
        ssh_port: null, pid: null, started_at: null,
        ...(co.network === 'open' ? { net: 'open' as const } : {}),
      }
      chmodSync(dir, 0o700)
      const keygen = (f: string, c: string) => run([SSH_KEYGEN(), '-q', '-t', 'ed25519', '-N', '', '-C', c, '-f', join(dir, f)])
      keygen('id_ed25519', `cubicle-${name}`)
      keygen('host_ed25519', `host-${name}`)
      const hostPub = readFileSync(join(dir, 'host_ed25519.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ')
      writeFileSync(join(dir, 'known_hosts'), `${name} ${hostPub}\n`, { mode: 0o600 })
      run([QEMU_IMG(), 'convert', '-f', 'raw', '-O', 'qcow2', varsTemplate(), join(dir, 'efivars.qcow2')])
      if (fromBackup) {
        await restoreQemuDisk(fromBackup, dir)
      } else {
        run([QEMU_IMG(), 'create', '-q', '-f', 'qcow2', '-b', base.path, '-F', 'qcow2', join(dir, 'disk.qcow2'), `${rec.disk_gb}G`])
      }
      if (fromBackup && existsSync(join(dir, 'cubicle-base-0.qcow2'))) rec.base.path = join(dir, 'cubicle-base-0.qcow2')
      this.writeSeed(name, rec)
      writeRecord(rec)
      const t = await this.boot(name, { desktop: co.desktop !== false, secs: 300 })
      if (co.provision !== false) await (this.opts.provision ?? provisionCua)(t)
      if (co.provision !== false && !this.opts.provision && (await installNetworkPolicy(t))) this.closeSsh(name)
      return {
        handle: name, uid: readRecord(name)!.uid, image: `sha256:${base.sha256}`, diskPaths: [dir],
        events: [{ action: 'boot_timing', detail: JSON.stringify(readRecord(name)!.boot) }],
      }
    } catch (e) {
      await this.kill(name).catch(() => {})
      rmSync(dir, { recursive: true, force: true })
      throw e
    }
  }

  /** cloud-init NoCloud seed: this VM's SSH key, its pinned host key, its hostname. A new instance-id makes cloud-init apply it. */
  private writeSeed(name: string, rec: VmRecord) {
    const dir = vmDirOf(name)
    const seed = join(dir, 'seed')
    mkdirSync(seed, { recursive: true })
    const pub = readFileSync(join(dir, 'id_ed25519.pub'), 'utf8').trim()
    const hostPriv = readFileSync(join(dir, 'host_ed25519'), 'utf8').trimEnd().split('\n').map((l) => `    ${l}`).join('\n')
    const hostPub = readFileSync(join(dir, 'host_ed25519.pub'), 'utf8').trim()
    writeFileSync(join(seed, 'meta-data'), `instance-id: ${name}-${randomBytes(4).toString('hex')}\nlocal-hostname: ${name}\n`)
    writeFileSync(
      join(seed, 'user-data'),
      [
        '#cloud-config',
        `hostname: ${name}`,
        'manage_etc_hosts: true',
        'ssh_pwauth: false',
        'ssh_deletekeys: true',
        'users:',
        `  - name: ${GUEST_USER}`,
        '    shell: /bin/bash',
        '    lock_passwd: true',
        '    sudo: ALL=(ALL) NOPASSWD:ALL',
        '    ssh_authorized_keys:',
        `      - ${pub}`,
        'ssh_keys:',
        '  ed25519_private: |',
        hostPriv,
        `  ed25519_public: ${hostPub}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    rmSync(join(dir, 'seed.iso'), { force: true })
    run(['hdiutil', 'makehybrid', '-quiet', '-iso', '-joliet', '-iso-volume-name', 'CIDATA', '-joliet-volume-name', 'CIDATA', '-o', join(dir, 'seed.iso'), seed])
    chmodSync(join(dir, 'seed.iso'), 0o600)
  }

  private qemuArgv(rec: VmRecord, sshPort: number): string[] {
    const d = vmDirOf(rec.name)
    return [
      QEMU(), '-name', rec.name,
      '-machine', 'virt', '-cpu', CPU_MODEL(), '-accel', ACCEL(), '-smp', String(rec.cpus), '-m', String(rec.memory_mb),
      '-drive', `if=pflash,format=raw,unit=0,readonly=on,file=${firmware()}`,
      '-drive', `if=pflash,format=qcow2,unit=1,file=${join(d, 'efivars.qcow2')}`,
      '-drive', `file=${join(d, 'disk.qcow2')},if=none,id=disk0,format=qcow2,cache=writeback,discard=unmap`,
      '-device', 'virtio-blk-pci,drive=disk0,bootindex=1',
      '-drive', `file=${join(d, 'seed.iso')},if=none,id=cidata,format=raw,readonly=on`,
      '-device', 'virtio-blk-pci,drive=cidata',
      '-netdev', netdevArg(sshPort, netModeFor(rec.net)),
      '-device', 'virtio-net-pci,netdev=net0,romfile=',
      '-device', 'virtio-rng-pci',
      '-display', 'none', '-monitor', 'none', '-parallel', 'none',
      '-serial', `file:${join(d, 'console.log')}`,
      '-qmp', `unix:${qmpSock(rec.name)},server=on,wait=off`,
      '-pidfile', join(d, 'qemu.pid'),
      '-daemonize',
    ]
  }

  /** Start QEMU for an existing VM directory and wait, with bounded timeouts, until SSH (and the desktop) answer. */
  private async boot(name: string, o: { desktop: boolean; secs?: number }): Promise<QemuTransport> {
    const dir = vmDirOf(name)
    const rec = readRecord(name)
    if (!rec) throw new Error(`${name} has no record`)
    if (isQemuFor(rec.pid, name)) throw new Error(`${name} is already running`)
    rmSync(qmpSock(name), { force: true })
    rmSync(join(dir, 'qemu.pid'), { force: true })
    const t0 = Date.now()
    let lastErr = ''
    for (let attempt = 0; attempt < 3; attempt++) {
      const port = await freePort()
      const argv = admitArgv(this.qemuArgv(rec, port), this.bootAdmit(name, rec.memory_mb, o.secs))
      const p = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
      const [, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
      if (code !== 0) {
        if (code === 75) throw new Error(`no capacity to boot ${name}: agent-bouncer gave up waiting (the VM itself did not fail; retry to queue again)`)
        lastErr = err.trim().slice(-400)
        if (/address already in use|Could not set up host forwarding/i.test(err)) continue
        throw new Error(`qemu failed to start ${name}: ${lastErr}`)
      }
      const pid = Number(readFileSync(join(dir, 'qemu.pid'), 'utf8').trim())
      writeRecord({ ...rec, ssh_port: port, pid, started_at: new Date().toISOString() })
      break
    }
    if (!readRecord(name)?.pid) throw new Error(`qemu could not bind a host port for ${name}: ${lastErr}`)
    const launchMs = Date.now() - t0
    this.yieldCpu(name)

    const t = new QemuTransport(name)
    const deadline = t0 + BOOT_TIMEOUT_MS()
    let sshMs: number | null = null
    let desktopMs: number | null = null
    while (Date.now() < deadline) {
      if (!isQemuFor(readRecord(name)!.pid, name)) throw new Error(`${name}: qemu exited during boot; see ${join(dir, 'console.log')}`)
      const out = await t.sh('echo up', 8_000)
      if (out === 'up') {
        sshMs ??= Date.now() - t0
        if (!o.desktop) break
        if ((await t.sh(READY_CMD(), 8_000)) === 'up') {
          desktopMs = Date.now() - t0
          break
        }
      }
      await Bun.sleep(sshMs === null ? 1000 : 500)
    }
    if (sshMs === null || (o.desktop && desktopMs === null)) {
      const why = sshMs === null ? 'SSH never answered' : 'the desktop never came up'
      await this.kill(name).catch(() => {})
      throw new Error(`${name} booted but ${why} within ${BOOT_TIMEOUT_MS() / 1000}s; console: ${join(dir, 'console.log')}`)
    }
    const cur = readRecord(name)!
    writeRecord({ ...cur, boot: { launch_ms: launchMs, ssh_ms: sshMs, desktop_ms: desktopMs, total_ms: Date.now() - t0 } })
    return t
  }

  async status(handle: string): Promise<BackendStatus> {
    const name = bare(handle)
    const rec = readRecord(name)
    if (!rec) return existsSync(vmDirOf(name)) ? { status: 'unreachable', detail: `${vmDirOf(name)} has no readable vm.json` } : { status: 'missing' }
    if (!isQemuFor(rec.pid, name)) return { status: 'stopped', uid: rec.uid }
    try {
      const [s] = await qmp(qmpSock(name), [{ execute: 'query-status' }], 5000)
      return s.status === 'running' || s.status === 'paused' ? { status: 'running', uid: rec.uid } : { status: 'stopped', uid: rec.uid }
    } catch (e: any) {
      return { status: 'unreachable', detail: `qemu pid ${rec.pid} is alive but QMP failed: ${e.message}` }
    }
  }

  async start(handle: string) {
    assertOurs(handle)
    const name = bare(handle)
    if (!readRecord(name)) throw new Error(`${name} does not exist`)
    await this.boot(name, { desktop: true })
  }

  /** Close browsers gracefully and sync, then ACPI power off; QMP quit, then SIGKILL, only if the guest does not go. */
  async stop(handle: string, _opts: VmOpts = {}) {
    assertOurs(handle)
    const name = bare(handle)
    const rec = readRecord(name)
    if (!rec) return
    if (isQemuFor(rec.pid, name)) {
      await new QemuTransport(name).sh('cubicle-browser stop-all >/dev/null 2>&1; sync', 60_000).catch(() => {})
      try {
        await qmp(qmpSock(name), [{ execute: 'system_powerdown' }])
      } catch {}
      if (!(await this.waitGone(name, 90_000))) await this.kill(name)
    }
    this.closeSsh(name)
    ;(await import('./qemu-viewer')).closeViewer(name)
    const cur = readRecord(name)
    if (cur) writeRecord({ ...cur, ssh_port: null, pid: null })
  }

  private async waitGone(name: string, ms: number) {
    const pid = readRecord(name)?.pid ?? null
    for (const end = Date.now() + ms; Date.now() < end; ) {
      if (!isQemuFor(pid, name)) return true
      await Bun.sleep(300)
    }
    return !isQemuFor(pid, name)
  }

  private closeSsh(name: string) {
    const d = vmDirOf(name)
    const port = readRecord(name)?.ssh_port
    if (port && existsSync(ctlSock(name))) Bun.spawnSync([...sshBase(name, port).slice(0, -1), '-O', 'exit', `${GUEST_USER}@127.0.0.1`], { stdout: 'ignore', stderr: 'ignore' })
    rmSync(ctlSock(name), { force: true })
  }

  /** Immediate: QMP quit (flushes the disk), then the process group. Not a clean shutdown. */
  private async kill(name: string) {
    const d = vmDirOf(name)
    const pid = readRecord(name)?.pid ?? (existsSync(join(d, 'qemu.pid')) ? Number(readFileSync(join(d, 'qemu.pid'), 'utf8')) : null)
    if (!pid || !isQemuFor(pid, name)) return
    try {
      await qmp(qmpSock(name), [{ execute: 'quit' }], 3000)
    } catch {}
    if (await this.waitGone(name, 5000)) return
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
    await this.waitGone(name, 5000)
  }

  async connect(handle: string) {
    const name = bare(handle)
    const t = new QemuTransport(name)
    await (this.opts.installAgents ?? installAgents)(t)
    if (!this.opts.installAgents && (await installNetworkPolicy(t))) this.closeSsh(name)
    return t
  }

  async destroy(handle: string, _opts: VmOpts = {}) {
    return withImageLock(() => this.destroyLocked(handle))
  }

  private async destroyLocked(handle: string) {
    assertOurs(handle)
    const name = bare(handle)
    const dir = resolve(vmDirOf(name))
    if (!dir.startsWith(resolve(vmsRoot()) + sep)) throw new Error(`refusing to delete ${dir}: outside ${vmsRoot()}`)
    if (!existsSync(dir)) return
    await this.kill(name)
    this.closeSsh(name)
    const { closeViewer } = await import('./qemu-viewer')
    closeViewer(name)
    rmSync(qmpSock(name), { force: true })
    rmSync(dir, { recursive: true, force: true })
  }

  async diskPaths(handle: string) {
    const d = vmDirOf(bare(handle))
    return existsSync(d) ? [d] : []
  }

  async inspect(handle: string): Promise<Inspected> {
    const rec = readRecord(bare(handle))
    return { status: await this.status(handle), uid: rec?.uid ?? null, image: rec ? `sha256:${rec.base.sha256}` : null, diskPaths: await this.diskPaths(handle) }
  }

  async backup(handle: string, dir: string, _opts: VmOpts = {}): Promise<BackupResult> {
    return withImageLock(() => this.backupLocked(handle, dir))
  }

  private async backupLocked(handle: string, dir: string): Promise<BackupResult> {
    assertOurs(handle)
    const name = bare(handle)
    const st = await this.status(name)
    if (st.status !== 'stopped') throw new Error(`${name} must be stopped for a consistent backup (it is ${st.status})`)
    const rec = readRecord(name)!
    return backupQemuDisk(vmDirOf(name), dir, {
      qemu_name: name, qemu_uid: rec.uid, image: `sha256:${rec.base.sha256}`, memory_mb: rec.memory_mb, cpu_count: rec.cpus, disk_gb: rec.disk_gb,
    })
  }

  /** A new computer named name whose disk (keyring, profiles, everything) is the backup's. It gets fresh keys through a new cloud-init instance. */
  async restore(dir: string, name: string): Promise<Created> {
    return withImageLock(() => this.restoreLocked(dir, name))
  }

  private async restoreLocked(dir: string, name: string): Promise<Created> {
    assertOurs(name)
    name = bare(name)
    if (existsSync(vmDirOf(name))) throw new Error(`a computer named ${name} already exists; erase it or restore under another name`)
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
    const sha = String(m.image ?? '').replace(/^sha256:/, '')
    return this.build(name, { path: m.original_bases?.[0] ?? '', sha256: sha, size: 0 }, { memoryMb: m.memory_mb, diskGb: m.disk_gb }, dir)
  }
}
