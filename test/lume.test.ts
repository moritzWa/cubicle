/**
 * macOS (Lume) computers. Service rules run on a fake backend; LumeBackend
 * itself runs against a fake `cua` binary that records every call, so no VM
 * on this Mac is touched.
 */
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger, SHARED } from '../src/ledger'
import { Cubicle, AdoptedProtected } from '../src/service'
import { FakeBackend } from '../src/backend/fake'
import { LumeBackend, LumeTransport, keyPress } from '../src/backend/lume'
import { ADMIN, issueToken, callerFromToken } from '../src/identity'
import { Lifecycle } from '../src/lifecycle'
import type { VmOpts } from '../src/backend/types'

/** A fake that behaves like the Lume backend: owns its handles, sleeps by suspending, never deletes. */
class FakeLume extends FakeBackend {
  override readonly kind: any = 'fake-lume'
  owns(handle: string) {
    return handle.startsWith('mac:')
  }
  async suspend(handle: string, opts: VmOpts = {}) {
    if (!opts.adopted) throw new Error('not adopted')
    this.calls.push(`suspend ${handle}`)
    const vm = this.vms.get(handle)
    if (vm) vm.state = 'stopped'
  }
  override async destroy(handle: string) {
    this.calls.push(`destroy-refused ${handle}`)
    throw new Error('Cubicle never deletes a macOS VM')
  }
}

function world(leases: Record<string, { session: string; until: number; note: string }[]> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cubicle-lume-'))
  const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
  const linux = new FakeBackend()
  const mac = new FakeLume()
  let clock = Date.now()
  const svc = new Cubicle(ledger, { fake: linux, 'fake-lume': mac }, { defaultBackend: 'fake', prefix: 'cubicle-test-', now: () => clock, rawLeases: (id) => (id ? leases[id] ?? [] : []) })
  const agent = (name: string) => callerFromToken(ledger, issueToken(ledger, { name }).token, {})
  return { home, ledger, svc, linux, mac, agent, tick: (ms: number) => (clock += ms) }
}

describe('macOS computers in the service', () => {
  test('adopt picks the Lume backend by itself and registers without touching the VM', async () => {
    const w = world()
    const vm = w.mac.addExisting('mac:office', 'running')
    const c = await w.svc.adopt(ADMIN, 'mac:office', { name: 'office-mac' })
    expect(c).toMatchObject({ backend: 'fake-lume', owner: SHARED, adopted: true, state: 'running', cua_id: 'mac:office' })
    expect(w.mac.calls).toEqual(['inspect mac:office'])
    expect(vm.log).toEqual([])
    expect(vm.state).toBe('running')
  })

  test('agents claim it one at a time, and stop needs the claim', async () => {
    const w = world()
    w.mac.addExisting('mac:office', 'stopped')
    await w.svc.adopt(ADMIN, 'mac:office', { name: 'office-mac' })
    const A = w.agent('a')
    const B = w.agent('b')
    await w.svc.start(A, 'office-mac')
    expect(w.mac.vms.get('mac:office')!.state).toBe('running')
    await expect(w.svc.stop(B, 'office-mac')).rejects.toThrow(/busy/)
    expect(w.mac.vms.get('mac:office')!.state).toBe('running')
    await w.svc.stop(A, 'office-mac')
    expect(w.mac.calls).toContain('stop mac:office')
    expect(w.mac.calls).not.toContain('suspend mac:office')
  })

  test('the sweep sleeps an idle Mac by suspending it, not stopping it', async () => {
    const w = world()
    w.mac.addExisting('mac:office', 'running')
    const c = await w.svc.adopt(ADMIN, 'mac:office', { name: 'office-mac' })
    w.tick(2 * 60 * 60_000)
    const lc = new Lifecycle(w.svc, { now: () => Date.now() + 2 * 60 * 60_000, signals: { wakes: () => [], paused: () => false }, nightlyWindow: [0, 0] })
    const out = await lc.sweep()
    expect(out.map((d) => d.action)).toEqual(['slept'])
    expect(w.mac.calls).toContain('suspend mac:office')
    expect(w.mac.calls).not.toContain('stop mac:office')
    expect(w.ledger.computer(c.id)!.state).toBe('stopped')
    expect(w.ledger.events(c.id).filter((e) => e.action === 'stopped').at(-1)!.detail).toMatch(/^suspended/)
  })

  test('a session using the Mac directly through cua (space-lease) keeps it: no claim for others, no sleep', async () => {
    const leases: Record<string, any[]> = {}
    const w = world(leases)
    w.mac.addExisting('mac:office', 'running')
    const c = await w.svc.adopt(ADMIN, 'mac:office', { name: 'office-mac' })
    leases['mac:office'] = [{ session: 'ses_raycast', until: Date.now() + 3 * 60 * 60_000, note: 'Timeglass QA' }]
    const A = w.agent('a')
    await expect(w.svc.start(A, 'office-mac')).rejects.toThrow(/session ses_raycast is using it directly through cua \("Timeglass QA"\)/)
    // The raw user's own Cubicle identity is not blocked by its own lease.
    const own = callerFromToken(w.ledger, w.ledger.issueAgent('opencode:ses_raycast', 'ses_raycast', 'ses_raycast').token, {})
    await w.svc.start(own, 'office-mac')
    w.svc.release(own, 'office-mac')
    const lc = new Lifecycle(w.svc, { now: () => Date.now() + 2 * 60 * 60_000, signals: { wakes: () => [], paused: () => false }, nightlyWindow: [0, 0] })
    expect(await lc.sweep()).toEqual([])
    expect(w.mac.calls.filter((x) => /suspend|stop/.test(x))).toEqual([])
    expect(w.ledger.computer(c.id)!.state).toBe('running')
  })

  test('an adopted Mac is never erased, archived or recreated', async () => {
    const w = world()
    w.mac.addExisting('mac:office', 'stopped')
    const c = await w.svc.adopt(ADMIN, 'mac:office', { name: 'office-mac' })
    await expect(w.svc.erase(ADMIN, c.id, c.id)).rejects.toBeInstanceOf(AdoptedProtected)
    await expect(w.svc.archive(ADMIN, c.id)).rejects.toBeInstanceOf(AdoptedProtected)
    await expect(w.svc.recreate(ADMIN, c.id, c.id)).rejects.toBeInstanceOf(AdoptedProtected)
    // Even the admin's --force-adopted cannot delete a macOS VM: the backend refuses.
    await expect(w.svc.erase(ADMIN, c.id, c.id, { forceAdopted: true })).rejects.toThrow('never deletes')
    expect(w.mac.vms.has('mac:office')).toBe(true)
  })
})

describe('key chords', () => {
  test('xdotool-style names map to cua-spacesd keys', () => {
    expect(keyPress('Return')).toEqual({ press: { key: { named: 'KEY_ENTER' } } })
    expect(keyPress('cmd+space')).toEqual({ press: { key: { named: 'KEY_SPACE' }, modifiers: ['KEY_META'] } })
    expect(keyPress('ctrl+shift+l')).toEqual({ press: { key: { named: 'KEY_L' }, modifiers: ['KEY_CONTROL', 'KEY_SHIFT'] } })
    expect(keyPress('F5')).toEqual({ press: { key: { named: 'KEY_F5' } } })
    expect(keyPress('cmd+1')).toEqual({ press: { key: { named: 'KEY_DIGIT_1' }, modifiers: ['KEY_META'] } })
    expect(keyPress('é')).toEqual({ press: { key: { character: 'é' } } })
    expect(() => keyPress('hyper+x')).toThrow('unknown modifier')
  })
})

describe('LumeBackend against a fake cua', () => {
  let root: string
  const saved: Record<string, string | undefined> = {}
  const ENV = ['CUBICLE_CUA_BIN', 'CUBICLE_CUA_STATE_DIR', 'CUBICLE_LUME_HOME', 'CUBICLE_MIN_FREE_GB', 'CUBICLE_BOUNCER']
  let log: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cubicle-lumebk-'))
    for (const k of ENV) saved[k] = process.env[k]
    const state = join(root, 'sandboxes')
    const lume = join(root, 'lume')
    mkdirSync(state)
    mkdirSync(join(lume, 'office'), { recursive: true })
    for (const f of ['disk.img', 'nvram.bin', 'config.json']) writeFileSync(join(lume, 'office', f), f)
    const rec = { name: 'office', runtime_type: 'lume', host: '127.0.0.1', api_port: 3211, env_token: 'TOKEN123', created_at: '2026-11-04T01:49:27Z', image_info: { digest: 'sha256:abc', pinned_ref: 'ghcr.io/trycua/macos@sha256:abc' } }
    writeFileSync(join(state, 'office.json'), JSON.stringify(rec))
    writeFileSync(join(state, 'linuxbox.json'), JSON.stringify({ ...rec, name: 'linuxbox', runtime_type: 'qemu' }))
    log = join(root, 'calls.log')
    const st = join(root, 'state')
    writeFileSync(st, 'running')
    const bin = join(root, 'cua')
    const script = [
      '#!/bin/bash',
      `LOG=${JSON.stringify(log)}`,
      `ST=${JSON.stringify(st)}`,
      'echo "token=${CUA_ENV_TOKEN:-none} $*" >> "$LOG"',
      'args="$*"',
      'case "$args" in',
      '  *"sandbox info"*) printf \'{"state":"%s"}\\n\' "$(cat "$ST")" ;;',
      '  *"spaces stop"*) echo stopped > "$ST"; echo "{}" ;;',
      '  *"spaces start"*) echo running > "$ST"; echo "{}" ;;',
      '  *"sandbox suspend"*) echo suspended > "$ST" ;;',
      '  *"spacesd call"*) echo "{}" ;;',
      '  *HOME*) printf %s /Users/lume ;;',
      '  *"echo up"*) echo up ;;',
      '  *"sandbox exec"*) echo ok ;;',
      '  *) echo "unexpected: $args" >&2; exit 2 ;;',
      'esac',
    ].join('\n')
    writeFileSync(bin, script + '\n')
    chmodSync(bin, 0o755)
    process.env.CUBICLE_CUA_BIN = bin
    process.env.CUBICLE_CUA_STATE_DIR = state
    process.env.CUBICLE_LUME_HOME = lume
    process.env.CUBICLE_MIN_FREE_GB = '0'
    process.env.CUBICLE_BOUNCER = 'off'
  })

  afterAll(() => {
    for (const k of ENV) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))
    rmSync(root, { recursive: true, force: true })
  })

  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  const st = () => readFileSync(join(root, 'state'), 'utf8').trim()

  test('owns only Lume sandboxes; inspect reads identity and the bundle path', async () => {
    const b = new LumeBackend()
    expect(b.owns('office')).toBe(true)
    expect(b.owns('linuxbox')).toBe(false)
    const seen = await b.inspect('office')
    expect(seen).toMatchObject({ status: { status: 'running' }, uid: '2026-11-04T01:49:27Z|sha256:abc', image: 'ghcr.io/trycua/macos@sha256:abc', diskPaths: [join(root, 'lume', 'office')] })
    await expect(b.inspect('linuxbox')).rejects.toThrow('not a Lume VM')
  })

  test('create, restore and destroy refuse; stop and suspend need adopted', async () => {
    const b = new LumeBackend()
    await expect(b.create('cubicle-mac')).rejects.toThrow('does not create macOS VMs')
    await expect(b.destroy('local:office', { adopted: true })).rejects.toThrow('never deletes')
    await expect(b.restore('/x', 'y')).rejects.toThrow('not supported')
    await expect(b.stop('local:office')).rejects.toThrow('cubicle adopt')
    await expect(b.suspend('local:office')).rejects.toThrow('cubicle adopt')
    expect(calls().some((l) => / rm /.test(l) || /delete/.test(l))).toBe(false)
  })

  test('suspend saves memory, start resumes, stop powers off; status maps suspended to stopped', async () => {
    const b = new LumeBackend()
    writeFileSync(join(root, 'state'), 'running')
    await b.suspend('local:office', { adopted: true })
    expect(st()).toBe('suspended')
    expect((await b.status('local:office')).status).toBe('stopped')
    await b.start('local:office')
    expect(st()).toBe('running')
    await b.stop('local:office', { adopted: true })
    expect(st()).toBe('stopped')
    const c = calls()
    expect(c.some((l) => l.includes('sandbox suspend local:office'))).toBe(true)
    expect(c.some((l) => l.includes('spaces stop local:office'))).toBe(true)
  })

  test('desktop input goes over cua-spacesd with the token in the environment, never in argv', async () => {
    const t = new LumeTransport('local:office', '/Users/lume')
    await t.click(10, 20)
    await t.key('cmd+space')
    await t.typeText('hello')
    const rpc = calls().filter((l) => l.includes('spacesd call'))
    expect(rpc).toHaveLength(3)
    for (const l of rpc) {
      expect(l.startsWith('token=TOKEN123 ')).toBe(true)
      expect(l.replace(/^token=\S+ /, '')).not.toContain('TOKEN123')
    }
    expect(rpc[0]).toContain('ComputerService/Pointer {"click":{"position":{"x":10,"y":20},"button":"MOUSE_BUTTON_LEFT"}}')
    expect(rpc[1]).toContain('ComputerService/Keyboard {"press":{"key":{"named":"KEY_SPACE"},"modifiers":["KEY_META"]}}')
  })

  test('connect reads the guest home', async () => {
    const t = await new LumeBackend().connect('local:office')
    expect(t.home).toBe('/Users/lume')
  })

  test('backup clones every bundle file while stopped, and refuses while running', async () => {
    const b = new LumeBackend()
    writeFileSync(join(root, 'state'), 'running')
    await expect(b.backup('local:office', join(root, 'bk0'), { adopted: true })).rejects.toThrow('must be stopped')
    writeFileSync(join(root, 'state'), 'suspended')
    const res = await b.backup('local:office', join(root, 'bk1'), { adopted: true })
    expect(res.manifest).toMatchObject({ kind: 'lume-bundle', files: ['config.json', 'disk.img', 'nvram.bin'] })
    expect(readFileSync(join(root, 'bk1', 'disk.img'), 'utf8')).toBe('disk.img')
    expect(existsSync(join(root, 'lume', 'office', 'disk.img'))).toBe(true)
  })
})
