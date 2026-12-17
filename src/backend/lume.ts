/**
 * Local macOS VMs (Cua's Lume runtime) through the installed cua CLI.
 *
 * v1 manages macOS VMs that already exist: `cubicle adopt <name>` registers
 * one as it is (its disk stays where Lume keeps it, ~/.lume/<name>, so blocks
 * two VMs share stay shared). Cubicle can then claim, start, stop, sleep
 * (suspend) and back up such a VM, and drive its desktop through the guest's
 * cua-spacesd. It never creates or deletes a macOS VM: create and destroy
 * refuse, so an adopted Mac cannot be erased even with --force-adopted.
 * Archiving does not apply (the sweep never archives adopted computers).
 *
 * The browser tools (computer_browser, computer_page, computer_navigate,
 * computer_paste) are Linux-only; on a Mac use computer_shell (open -a ...),
 * computer_screenshot, computer_click, computer_type and computer_key.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendStatus, BackupResult, Created, Inspected, Transport, VmOpts } from './types'
import { CuaBackend, CuaTransport, bare, cuaJson, cuaUid, run, sandboxRecord } from './cua'
import { checkSpace, cloneFile } from '../backup'

export const lumeHome = () => process.env.CUBICLE_LUME_HOME ?? `${process.env.HOME}/.lume`

export const isLume = (handle: string) => sandboxRecord(handle)?.runtime_type === 'lume'

const MODS: Record<string, string> = {
  ctrl: 'KEY_CONTROL', control: 'KEY_CONTROL', shift: 'KEY_SHIFT', alt: 'KEY_ALT', option: 'KEY_ALT', opt: 'KEY_ALT',
  cmd: 'KEY_META', command: 'KEY_META', meta: 'KEY_META', super: 'KEY_META', win: 'KEY_META', fn: 'KEY_FN',
}
const NAMED: Record<string, string> = {
  return: 'KEY_ENTER', enter: 'KEY_ENTER', kp_enter: 'KEY_NUMPAD_ENTER', tab: 'KEY_TAB', escape: 'KEY_ESCAPE', esc: 'KEY_ESCAPE',
  space: 'KEY_SPACE', backspace: 'KEY_BACKSPACE', delete: 'KEY_DELETE', del: 'KEY_DELETE', insert: 'KEY_INSERT',
  home: 'KEY_HOME', end: 'KEY_END', pageup: 'KEY_PAGE_UP', page_up: 'KEY_PAGE_UP', prior: 'KEY_PAGE_UP',
  pagedown: 'KEY_PAGE_DOWN', page_down: 'KEY_PAGE_DOWN', next: 'KEY_PAGE_DOWN', up: 'KEY_ARROW_UP', down: 'KEY_ARROW_DOWN',
  left: 'KEY_ARROW_LEFT', right: 'KEY_ARROW_RIGHT', minus: 'KEY_MINUS', equal: 'KEY_EQUAL', comma: 'KEY_COMMA',
  period: 'KEY_PERIOD', slash: 'KEY_SLASH', backslash: 'KEY_BACKSLASH', semicolon: 'KEY_SEMICOLON', quote: 'KEY_QUOTE',
  apostrophe: 'KEY_QUOTE', grave: 'KEY_BACKQUOTE', backquote: 'KEY_BACKQUOTE', bracketleft: 'KEY_BRACKET_LEFT', bracketright: 'KEY_BRACKET_RIGHT',
  '-': 'KEY_MINUS', '=': 'KEY_EQUAL', ',': 'KEY_COMMA', '.': 'KEY_PERIOD', '/': 'KEY_SLASH', ';': 'KEY_SEMICOLON', "'": 'KEY_QUOTE', '`': 'KEY_BACKQUOTE', '[': 'KEY_BRACKET_LEFT', ']': 'KEY_BRACKET_RIGHT', '\\': 'KEY_BACKSLASH',
}

/** "ctrl+l", "Return", "cmd+shift+4" (xdotool-style names, as the Linux computers take) to a cua-spacesd key press. */
export function keyPress(chord: string) {
  const parts = chord.split('+').map((s) => s.trim()).filter(Boolean)
  if (chord.endsWith('++')) parts.push('+')
  const main = parts.pop()
  if (!main) throw new Error(`no key in "${chord}"`)
  const modifiers = parts.map((m) => MODS[m.toLowerCase()] ?? (() => { throw new Error(`unknown modifier "${m}" in "${chord}"`) })())
  const k = main.toLowerCase()
  let key: Record<string, string>
  if (NAMED[k]) key = { named: NAMED[k]! }
  else if (MODS[k]) key = { named: MODS[k]! }
  else if (/^f([1-9]|1\d|2[0-4])$/.test(k)) key = { named: `KEY_${k.toUpperCase()}` }
  else if (/^[a-z]$/.test(k)) key = { named: `KEY_${k.toUpperCase()}` }
  else if (/^[0-9]$/.test(k)) key = { named: `KEY_DIGIT_${k}` }
  else if ([...main].length === 1) key = { character: main }
  else throw new Error(`unknown key "${main}"`)
  return { press: modifiers.length ? { key, modifiers } : { key } }
}

/** A running macOS VM: shell through cua sandbox exec, desktop input through its cua-spacesd. */
export class LumeTransport extends CuaTransport implements Transport {
  override readonly display = ''
  constructor(id: string, override readonly home: string) {
    super(id)
  }

  /** One cua.env.v1 RPC. The guest token goes in the environment, never on a command line. */
  async rpc(method: string, body: unknown) {
    const rec = sandboxRecord(this.id)
    if (!rec?.host || !rec?.api_port || !rec?.env_token) throw new Error(`${this.id} has no cua-spacesd address in Cua's record`)
    const p = Bun.spawn([process.env.CUBICLE_CUA_BIN ?? 'cua', 'spacesd', 'call', `http://${rec.host}:${rec.api_port}`, method, JSON.stringify(body)], {
      env: { ...process.env, CUA_ENV_TOKEN: rec.env_token },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    if (code !== 0) throw new Error(`${method} failed: ${(err || out).trim().slice(0, 300)}`)
    return out.trim() ? JSON.parse(out) : {}
  }

  click = async (x: number, y: number) => void (await this.rpc('ComputerService/Pointer', { click: { position: { x, y }, button: 'MOUSE_BUTTON_LEFT' } }))
  drag = async (x1: number, y1: number, x2: number, y2: number) =>
    void (await this.rpc('ComputerService/Pointer', { drag: { from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, button: 'MOUSE_BUTTON_LEFT' } }))
  typeText = async (s: string) => void (await this.rpc('ComputerService/Keyboard', { type: { text: s } }))
  key = async (chord: string) => void (await this.rpc('ComputerService/Keyboard', keyPress(chord)))
}

export class LumeBackend extends CuaBackend {
  override readonly kind = 'cua-lume'
  // A macOS guest takes longer to boot than a Linux one.
  protected override bootTimeoutMs = 360_000

  protected override bootAdmit(handle: string, secs = 240) {
    let ramGb = 8
    try {
      const bytes = JSON.parse(readFileSync(join(lumeHome(), bare(handle), 'config.json'), 'utf8')).memorySize
      if (Number(bytes) > 0) ramGb = Number(bytes) / 2 ** 30
    } catch {}
    return { label: `cubicle boot ${bare(handle)}`, ramGb, cores: 3, secs }
  }

  /** Whether a Cua sandbox is a Lume VM, so `cubicle adopt` picks this backend for it. */
  owns(handle: string) {
    return isLume(handle)
  }

  override async create(_name: string): Promise<Created> {
    throw new Error('Cubicle does not create macOS VMs; make one with cua (cua sb create macos --runtime lume) and register it with cubicle adopt')
  }

  override async status(handle: string): Promise<BackendStatus> {
    if (!isLume(handle) && sandboxRecord(handle)) return { status: 'unreachable', detail: `${handle} is not a Lume VM` }
    return super.status(handle)
  }

  override async connect(handle: string): Promise<LumeTransport> {
    const probe = new CuaTransport(handle)
    const home = (await probe.sh('printf %s "$HOME"', 30_000)).trim()
    return new LumeTransport(handle, home.startsWith('/') ? home : '/Users/lume')
  }

  /** Flush the guest's disk, then power off; the disk stays. */
  override async stop(handle: string, opts: VmOpts = {}) {
    this.guard(handle, opts)
    const st = await this.status(handle)
    if (st.status === 'running') await new CuaTransport(handle).sh('sync', 60_000)
    if (st.status !== 'missing') await cuaJson(['spaces', 'stop', `local:${bare(handle)}`], 180_000)
  }

  /** Sleep: Lume saves the VM's memory to its bundle and frees the host RAM; the next start resumes it. */
  async suspend(handle: string, opts: VmOpts = {}) {
    this.guard(handle, opts)
    const st = await this.status(handle)
    if (st.status !== 'running') return
    await new CuaTransport(handle).sh('sync', 60_000)
    const r = await run(['sandbox', 'suspend', `local:${bare(handle)}`], { timeoutMs: 180_000 })
    if (r.code !== 0) {
      // Not every Lume build can save memory; a plain stop still keeps the disk.
      await cuaJson(['spaces', 'stop', `local:${bare(handle)}`], 180_000)
    }
  }

  override async restore(_dir: string, _name: string): Promise<Created> {
    throw new Error('restoring a macOS VM is not supported yet; its backup is an APFS clone of the Lume bundle (see manifest.json) that can be copied back by hand')
  }

  override async destroy(handle: string, _opts: VmOpts = {}) {
    throw new Error(`refusing to delete ${handle}: Cubicle never deletes a macOS VM (delete it with cua yourself if you mean it)`)
  }

  override vmDir(handle: string): string | null {
    const dir = join(lumeHome(), bare(handle))
    return existsSync(dir) ? dir : null
  }

  override async inspect(handle: string): Promise<Inspected> {
    const rec = sandboxRecord(handle)
    if (!rec) {
      const status = await super.status(handle)
      if (status.status === 'missing') return { status, uid: null, image: null, diskPaths: [] }
      throw new Error(`no Cua record for ${handle}`)
    }
    if (rec.runtime_type !== 'lume') throw new Error(`${handle} is a ${rec.runtime_type} sandbox, not a Lume VM`)
    const status = await super.status(handle)
    return { status, uid: cuaUid(handle), image: rec.image_info?.pinned_ref ?? null, diskPaths: await this.diskPaths(handle) }
  }

  /** APFS clones of every file in the VM's bundle (disk, nvram, config, saved memory): nearly free until the VM writes. */
  override async backup(handle: string, dir: string, opts: VmOpts = {}): Promise<BackupResult> {
    this.guard(handle, opts)
    const st = await this.status(handle)
    if (st.status !== 'stopped') throw new Error(`${handle} must be stopped or suspended for a consistent backup (it is ${st.status})`)
    const src = this.vmDir(handle)
    if (!src) throw new Error(`cannot find the bundle of ${handle} under ${lumeHome()}`)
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
    const rec = sandboxRecord(handle)
    const manifest = {
      version: 1, kind: 'lume-bundle', created_at: new Date().toISOString(), source_dir: src, files, bytes, clone, same_volume: same,
      cua_name: bare(handle), cua_uid: cuaUid(handle), image: rec?.image_info?.pinned_ref ?? null, memory_mb: rec?.memory_mb ?? null, cpu_count: rec?.cpu_count ?? null,
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    return { path: dir, bytes, clone, manifest }
  }

  /** Only adopted macOS VMs are ever touched. */
  private guard(handle: string, opts: VmOpts) {
    if (!opts.adopted) throw new Error(`refusing to touch ${handle}: Cubicle only manages macOS VMs registered with cubicle adopt`)
  }
}

