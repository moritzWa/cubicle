/**
 * Lifecycle rules on a fake backend with a pinned clock. Profile archives are
 * real: the fake gives each VM a host directory as its home, and tar, age and
 * python3 run on it, so "a cookie comes back" is checked in a real SQLite file.
 */
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setup } from './helpers'
import { FakeBackend } from '../src/backend/fake'
import { ADMIN, callerFromToken } from '../src/identity'
import { AdoptedProtected } from '../src/service'
import { Lifecycle, pruneNightly } from '../src/lifecycle'
import { listArchive } from '../src/profiles'
import type { SessionSignals, Wake } from '../src/signals'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

let root: string
const saved: Record<string, string | undefined> = {}
const ENV = ['CUBICLE_ARCHIVE_RECIPIENT_FILE', 'CUBICLE_ARCHIVE_IDENTITY', 'CUBICLE_ARCHIVE_DIR', 'CUBICLE_OFFSITE_DIR', 'CUBICLE_SLEEP_IDLE_MS', 'CUBICLE_ARCHIVE_AFTER_MS']

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cubicle-lc-'))
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.CUBICLE_SLEEP_IDLE_MS
  delete process.env.CUBICLE_ARCHIVE_AFTER_MS
  const key = join(root, 'key.txt')
  const gen = Bun.spawnSync(['age-keygen', '-o', key])
  if (gen.exitCode !== 0) throw new Error('age-keygen is needed for these tests (brew install age)')
  const pub = Bun.spawnSync(['age-keygen', '-y', key]).stdout.toString().trim()
  writeFileSync(join(root, 'recipient.txt'), pub + '\n')
  process.env.CUBICLE_ARCHIVE_RECIPIENT_FILE = join(root, 'recipient.txt')
  process.env.CUBICLE_ARCHIVE_IDENTITY = key
  process.env.CUBICLE_ARCHIVE_DIR = join(root, 'archives')
  process.env.CUBICLE_OFFSITE_DIR = join(root, 'offsite')
})

afterAll(() => {
  for (const k of ENV) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))
  rmSync(root, { recursive: true, force: true })
})

/** A fake backend whose VMs have real home directories, with browser tools stubbed so nothing on this Mac is touched. */
function dirFake() {
  const fake = new FakeBackend()
  fake.root = mkdtempSync(join(root, 'vms-'))
  const bin = join(fake.root, 'bin')
  mkdirSync(bin)
  for (const [n, body] of [['pkill', 'exit 1'], ['pgrep', 'exit 1'], ['cubicle-browser', 'exit 0']] as const) {
    writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, n), 0o755)
  }
  process.env.PATH = `${bin}:${process.env.PATH}`
  return fake
}

/** A Chromium profile with a real Cookies database and a cache that must not be archived. */
function writeProfile(home: string, dir: string, cookies: string[]) {
  const p = join(home, dir)
  mkdirSync(join(p, 'Default', 'Network'), { recursive: true })
  mkdirSync(join(p, 'Default', 'Cache', 'Cache_Data'), { recursive: true })
  mkdirSync(join(p, 'Default', 'Local Storage', 'leveldb'), { recursive: true })
  writeFileSync(join(p, 'Local State'), '{}')
  writeFileSync(join(p, 'Default', 'Preferences'), '{}')
  writeFileSync(join(p, 'Default', 'Local Storage', 'leveldb', '000003.log'), 'ls-value')
  writeFileSync(join(p, 'Default', 'Cache', 'Cache_Data', 'data_1'), 'x'.repeat(100_000))
  writeFileSync(join(p, 'SingletonLock'), 'host-1')
  const db = new Database(join(p, 'Default', 'Network', 'Cookies'))
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT)')
  for (const c of cookies) db.query('INSERT INTO cookies VALUES (?, ?, ?)').run('.example.test', c, 'v-' + c)
  db.close()
}

const cookieNames = (file: string) => {
  const db = new Database(file, { readonly: true })
  const rows = (db.query('SELECT name FROM cookies ORDER BY name').all() as any[]).map((r) => r.name)
  db.close()
  return rows
}

class Signals implements SessionSignals {
  w = new Map<string, Wake[]>()
  p = new Set<string>()
  wakes(s: string) {
    return this.w.get(s) ?? []
  }
  paused(s: string) {
    return this.p.has(s)
  }
}

function world(fake = dirFake()) {
  const T0 = Date.now()
  let clock = T0
  const env = setup(undefined, { now: () => clock }, fake)
  const signals = new Signals()
  const lc = (o = {}) => new Lifecycle(env.svc, { now: () => clock, signals, nightlyWindow: [0, 0], ...o })
  /** An agent whose id carries an OpenCode session, as harness identities do. */
  const sessionAgent = (ses: string) => {
    const { token } = env.ledger.issueAgent(`opencode:${ses}`, ses, ses)
    return callerFromToken(env.ledger, token, {})
  }
  return { ...env, signals, lc, sessionAgent, T0, at: (ms: number) => (clock = T0 + ms) }
}

describe('sleep', () => {
  test('a running computer is stopped after 1 h without tool activity, and a tool call starts it again', async () => {
    const w = world()
    const A = w.sessionAgent('ses_sleep1')
    const c = await w.svc.create(A, 'box')
    w.at(59 * MIN)
    expect(await w.lc().sweep()).toEqual([])
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('running')
    w.at(61 * MIN)
    const out = await w.lc().sweep()
    expect(out.map((d) => d.action)).toEqual(['slept'])
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('stopped')
    expect(w.ledger.computer(c.id)!.state).toBe('stopped')
    const ev = w.ledger.events(c.id).filter((e) => e.action === 'stopped')
    expect(ev.at(-1)!.actor).toBe('cubicle-sweep')
    expect(ev.at(-1)!.detail).toContain('idle 61 min')
    // Any tool call boots the same VM again.
    await w.svc.use(A, 'box', async (vm) => vm.sh('echo hi'))
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('running')
    expect(w.ledger.computer(c.id)!.state).toBe('running')
  })

  test('a live claim on a shared computer keeps it up; the shared computer sleeps once idle', async () => {
    const w = world()
    const A = w.sessionAgent('ses_sh1')
    const c = await w.svc.create(ADMIN, 'shared-box', { owner: (A as any).agentId })
    w.svc.share(ADMIN, c.id, { holder: (A as any).agentId })
    w.ledger.updateComputer(c.id, { last_used_at: new Date(w.T0).toISOString() })
    w.at(70 * MIN)
    // Claim idle time is 15 min, so it expired; nothing else holds it.
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['slept'])
  })

  test('a wake-later due within the next hour keeps it up until an hour after the wake', async () => {
    const w = world()
    const A = w.sessionAgent('ses_wake1')
    const c = await w.svc.create(A, 'box')
    w.signals.w.set('ses_wake1', [{ session: 'ses_wake1', due: w.T0 + 90 * MIN, status: 'pending' }])
    w.at(61 * MIN)
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['kept_awake'])
    w.at(149 * MIN)
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['kept_awake'])
    w.at(151 * MIN)
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['slept'])
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('stopped')
  })

  test('a wake further away than an hour does not keep it up', async () => {
    const w = world()
    const A = w.sessionAgent('ses_wake2')
    await w.svc.create(A, 'box')
    w.signals.w.set('ses_wake2', [{ session: 'ses_wake2', due: w.T0 + 5 * HOUR, status: 'pending' }])
    w.at(61 * MIN)
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['slept'])
  })

  test('dry run changes nothing', async () => {
    const w = world()
    const A = w.sessionAgent('ses_dry')
    const c = await w.svc.create(A, 'box')
    w.at(2 * HOUR)
    expect((await w.lc({ dryRun: true }).sweep()).map((d) => d.action)).toEqual(['would_sleep'])
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('running')
  })
})

describe('archive', () => {
  async function stoppedBox(w: ReturnType<typeof world>, ses: string, cookies = ['sid']) {
    const A = w.sessionAgent(ses)
    const c = await w.svc.create(A, 'box')
    writeProfile(w.fake.homeOf(c.cua_id!), 'chrome-work', cookies)
    await w.svc.stop(A, 'box')
    return { A, c }
  }

  test('not before 14 days unused', async () => {
    const w = world()
    const { c } = await stoppedBox(w, 'ses_a1')
    w.at(13 * DAY + 23 * HOUR)
    expect(await w.lc().sweep()).toEqual([])
    expect(w.ledger.computer(c.id)!.state).toBe('stopped')
    expect(w.fake.vms.has(c.cua_id!)).toBe(true)
  })

  test('not while the owner has a pending wake-up, or is paused in BetterAgentView', async () => {
    const w = world()
    const { c } = await stoppedBox(w, 'ses_a2')
    w.at(20 * DAY)
    w.signals.w.set('ses_a2', [{ session: 'ses_a2', due: w.T0 + 40 * DAY, status: 'pending' }])
    expect(await w.lc().sweep()).toEqual([])
    w.signals.w.clear()
    w.signals.p.add('ses_a2')
    expect(await w.lc().sweep()).toEqual([])
    expect(w.ledger.computer(c.id)!.state).toBe('stopped')
    // A delivered (past) wake does not block.
    w.signals.p.clear()
    w.signals.w.set('ses_a2', [{ session: 'ses_a2', due: w.T0 + DAY, status: 'delivered' }])
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['archived'])
  })

  test('adopted and shared computers are never archived', async () => {
    const w = world()
    w.fake.addExisting('fake:personal', 'stopped')
    const adopted = await w.svc.adopt(ADMIN, 'fake:personal', { name: 'personal' })
    const A = w.sessionAgent('ses_a3')
    const own = await w.svc.create(A, 'box')
    await w.svc.stop(A, 'box')
    w.svc.share(ADMIN, own.id)
    w.at(60 * DAY)
    expect(await w.lc().sweep()).toEqual([])
    expect(w.ledger.computer(adopted.id)!.state).toBe('stopped')
    expect(w.ledger.computer(own.id)!.state).toBe('stopped')
    await expect(w.svc.archive(ADMIN, adopted.id)).rejects.toBeInstanceOf(AdoptedProtected)
    await expect(w.svc.archive(ADMIN, own.id)).rejects.toBeInstanceOf(AdoptedProtected)
  })

  test('profiles are saved (encrypted, without caches) before the VM is deleted', async () => {
    const w = world()
    const { c } = await stoppedBox(w, 'ses_a4', ['sid', 'pref'])
    w.at(15 * DAY)
    w.fake.calls = []
    expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['archived'])
    // Booted to read the profiles, stopped, then destroyed: in that order.
    expect(w.fake.calls).toEqual([`start ${c.cua_id}`, `stop ${c.cua_id}`, `destroy ${c.cua_id}`])
    const after = w.ledger.computer(c.id)!
    expect(after).toMatchObject({ state: 'archived', cua_id: null, disk_paths: [] })
    const actions = w.ledger.events(c.id).map((e) => e.action)
    expect(actions.indexOf('profiles_saved')).toBeLessThan(actions.indexOf('archived'))
    const b = w.svc.latestProfileArchive(c.id)!
    expect(b.manifest).toMatchObject({ kind: 'profiles', encrypted: 'age', profiles: ['chrome-work'], cookie_rows: 2 })
    // Encrypted at rest: no SQLite or tar header in the file.
    const raw = await Bun.file(b.path).text()
    expect(raw.startsWith('age-encryption.org')).toBe(true)
    expect(raw).not.toContain('SQLite format')
    const names = await listArchive(b.path)
    expect(names.some((n) => n.endsWith('Default/Network/Cookies'))).toBe(true)
    expect(names.some((n) => n.includes('Local Storage/leveldb/000003.log'))).toBe(true)
    expect(names.some((n) => n.includes('/Cache'))).toBe(false)
    expect(names.some((n) => n.includes('SingletonLock'))).toBe(false)
  })

  test('nothing is deleted when the profiles cannot be saved', async () => {
    const w = world()
    const { c } = await stoppedBox(w, 'ses_a5')
    const rcpt = process.env.CUBICLE_ARCHIVE_RECIPIENT_FILE
    process.env.CUBICLE_ARCHIVE_RECIPIENT_FILE = join(root, 'missing.txt')
    try {
      w.at(15 * DAY)
      expect((await w.lc().sweep()).map((d) => d.action)).toEqual(['sweep_error'])
    } finally {
      process.env.CUBICLE_ARCHIVE_RECIPIENT_FILE = rcpt
    }
    expect(w.fake.vms.has(c.cua_id!)).toBe(true)
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('stopped')
    expect(w.ledger.computer(c.id)!.state).toBe('stopped')
    expect(w.ledger.events(c.id).map((e) => e.action)).toContain('archive_failed')
  })

  test('using an archived computer restores it from the archive, cookie included', async () => {
    const w = world()
    const { A, c } = await stoppedBox(w, 'ses_a6', ['sid', 'session-cookie'])
    w.at(15 * DAY)
    await w.lc().sweep()
    expect(w.ledger.computer(c.id)!.state).toBe('archived')
    // Archived computers stay listed under their name.
    expect(w.svc.list(A).map((x) => x.name)).toEqual(['box'])
    await w.svc.use(A, 'box', async () => 'ok')
    const back = w.ledger.computer(c.id)!
    expect(back.state).toBe('running')
    expect(back.id).toBe(c.id)
    expect(back.cua_id).not.toBe(c.cua_id)
    const home = w.fake.homeOf(back.cua_id!)
    expect(cookieNames(join(home, 'chrome-work', 'Default', 'Network', 'Cookies'))).toEqual(['session-cookie', 'sid'])
    expect(existsSync(join(home, 'chrome-work', 'Default', 'Cache'))).toBe(false)
    expect(w.ledger.events(c.id).map((e) => e.action)).toContain('unarchived')
  })

  test('computer_create with an archived name restores it instead of starting blank', async () => {
    const w = world()
    const { A, c } = await stoppedBox(w, 'ses_a7', ['sid'])
    w.at(15 * DAY)
    await w.lc().sweep()
    const again = await w.svc.create(A, 'box')
    expect(again.id).toBe(c.id)
    expect(again.state).toBe('running')
    expect(cookieNames(join(w.fake.homeOf(again.cua_id!), 'chrome-work', 'Default', 'Network', 'Cookies'))).toEqual(['sid'])
  })
})

describe('nightly backups', () => {
  async function personal(w: ReturnType<typeof world>, name = 'personal-chromium') {
    w.fake.addExisting(`fake:${name}`, 'stopped')
    const c = await w.svc.adopt(ADMIN, `fake:${name}`, { name, profile: { name: 'personal', path: '/home/cua/chromium-personal' } })
    // The adopted VM's home gets a real profile (started, written, stopped).
    w.fake.vms.get(c.cua_id!)!.state = 'running'
    writeProfile(w.fake.homeOf(c.cua_id!), 'chromium-personal', ['a', 'b', 'c'])
    w.fake.vms.get(c.cua_id!)!.state = 'stopped'
    return c
  }

  test('once per night, off this Mac, from a stopped computer that is left stopped', async () => {
    const w = world()
    const c = await personal(w)
    const offsite = mkdtempSync(join(root, 'icloud-'))
    const lc = () => w.lc({ nightlyWindow: [0, 24], offsiteDir: offsite, localDate: () => '2026-12-16' })
    const out = await lc().sweep()
    expect(out.map((d) => d.action)).toEqual(['nightly_saved'])
    expect(w.fake.vms.get(c.cua_id!)!.state).toBe('stopped')
    const files = readdirSync(join(offsite, 'personal-chromium'))
    expect(files).toHaveLength(1)
    expect(files[0]!).toMatch(/^2026-12-16-bak_.*\.tar\.gz\.age$/)
    const b = lc().nightlies(c)[0]!
    expect(b.manifest).toMatchObject({ schedule: 'nightly', night: '2026-12-16', offsite: true, cookie_rows: 3 })
    expect(await lc().sweep()).toEqual([])
  })

  test('a computer in use is retried, never interrupted', async () => {
    const w = world()
    const c = await personal(w)
    const A = w.sessionAgent('ses_n2')
    await w.svc.claim(A, 'personal-chromium')
    const lc = w.lc({ nightlyWindow: [0, 24], offsiteDir: mkdtempSync(join(root, 'icloud-')) })
    expect((await lc.sweep()).map((d) => d.action)).toEqual(['nightly_retry'])
    expect(lc.nightlies(c)).toHaveLength(0)
  })

  test('outside the night window nothing runs', async () => {
    const w = world()
    await personal(w)
    expect(await w.lc({ nightlyWindow: [1, 7], localHour: () => 12 }).sweep()).toEqual([])
  })

  test('work-account computers keep their archives on this Mac', async () => {
    const w = world()
    await personal(w, 'arca-work-browser')
    const offsite = mkdtempSync(join(root, 'icloud-'))
    await w.lc({ nightlyWindow: [0, 24], offsiteDir: offsite }).sweep()
    expect(readdirSync(offsite)).toEqual([])
    expect(readdirSync(join(process.env.CUBICLE_ARCHIVE_DIR!, 'nightly', 'arca-work-browser'))).toHaveLength(1)
  })

  test('keeps the last 7 nightly and 4 weekly copies', () => {
    const start = Date.UTC(2026, 9, 1, 3)
    const copies = Array.from({ length: 60 }, (_, i) => ({ created_at: new Date(start + i * DAY).toISOString(), i }))
    const del = new Set(pruneNightly(copies))
    const kept = copies.filter((c) => !del.has(c)).map((c) => c.i)
    expect(kept.slice(-7)).toEqual([53, 54, 55, 56, 57, 58, 59])
    expect(kept).toHaveLength(11)
    // The 4 weekly copies are one per distinct older week.
    const weekly = kept.slice(0, 4)
    expect(new Set(weekly.map((i) => Math.floor((i + 3) / 7))).size).toBe(4)
  })
})
