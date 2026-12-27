/**
 * Identity checkout, checkpoint, finish and retirement on a fake backend whose
 * VMs have real home directories (real tar, age and SQLite), a controlled
 * clock and crash injection at every boundary.
 */
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setup, gate } from './helpers'
import { FakeBackend } from '../src/backend/fake'
import { Cubicle, Blocked, InjectedCrash, NotYours, Retiring, AdoptedProtected } from '../src/service'
import { Lifecycle } from '../src/lifecycle'
import { exportProfiles, listArchive, closeBrowsers, BrowserWontClose } from '../src/profiles'
import { ADMIN } from '../src/identity'
import { StaleFence } from '../src/ledger'
import type { Caller } from '../src/identity'
import type { SessionSignals } from '../src/signals'

const MIN = 60_000
const DAY = 86_400_000

let root: string
const saved: Record<string, string | undefined> = {}
const ENV = ['CUBICLE_ARCHIVE_RECIPIENT_FILE', 'CUBICLE_ARCHIVE_IDENTITY', 'CUBICLE_ARCHIVE_DIR', 'CUBICLE_IDENTITY_DIR', 'CUBICLE_WORKSPACE_DIR', 'CUBICLE_SLEEP_IDLE_MS', 'CUBICLE_ARCHIVE_AFTER_MS', 'CUBICLE_HOLDS_FILE', 'PATH']

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cubicle-idn-'))
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.CUBICLE_SLEEP_IDLE_MS
  delete process.env.CUBICLE_ARCHIVE_AFTER_MS
  const key = join(root, 'key.txt')
  if (Bun.spawnSync(['age-keygen', '-o', key]).exitCode !== 0) throw new Error('age-keygen is needed for these tests (brew install age)')
  writeFileSync(join(root, 'recipient.txt'), Bun.spawnSync(['age-keygen', '-y', key]).stdout.toString().trim() + '\n')
  process.env.CUBICLE_ARCHIVE_RECIPIENT_FILE = join(root, 'recipient.txt')
  process.env.CUBICLE_ARCHIVE_IDENTITY = key
  process.env.CUBICLE_ARCHIVE_DIR = join(root, 'archives')
  process.env.CUBICLE_IDENTITY_DIR = join(root, 'identities')
  process.env.CUBICLE_WORKSPACE_DIR = join(root, 'workspaces')
})

afterAll(() => {
  for (const k of ENV) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))
  rmSync(root, { recursive: true, force: true })
})

/**
 * VM homes are host directories. pkill/pgrep/cubicle-browser/tar are stubs so nothing on this Mac is touched:
 * $HOME/.browser-alive makes pgrep report a browser, $HOME/.browser-stubborn makes the launcher report a kill,
 * $HOME/.tar-warn makes tar exit 1 ("file changed as we read it").
 */
function dirFake() {
  const fake = new FakeBackend()
  fake.root = mkdtempSync(join(root, 'vms-'))
  const bin = join(fake.root, 'bin')
  mkdirSync(bin)
  const realTar = Bun.which('tar')!
  const stubs: Record<string, string> = {
    pkill: 'exit 1',
    pgrep: '[ -e "$HOME/.browser-alive" ] && exit 0; exit 1',
    'cubicle-browser': 'if [ "$1" = stop ] && [ -e "$HOME/.browser-stubborn" ]; then echo "killed $2 (did not exit; recent cookies may be lost)"; fi; exit 0',
    tar: `${realTar} "$@"; c=$?; [ -e "$HOME/.tar-warn" ] && [ "$c" -eq 0 ] && exit 1; exit $c`,
  }
  for (const [n, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, n), 0o755)
  }
  process.env.PATH = `${bin}:${saved.PATH}`
  return fake
}

function writeProfile(home: string, dir: string, cookies: string[]) {
  const p = join(home, dir)
  for (const d of ['Default/Network', 'Default/Cache/Cache_Data', 'Default/GPUCache', 'Default/Local Storage/leveldb', 'Default/IndexedDB/site.indexeddb.leveldb', 'Default/Service Worker/CacheStorage/a', 'Default/Service Worker/ScriptCache', 'Default/Service Worker/Database'])
    mkdirSync(join(p, d), { recursive: true })
  writeFileSync(join(p, 'Local State'), '{}')
  writeFileSync(join(p, 'Default', 'Preferences'), '{}')
  writeFileSync(join(p, 'Default', 'Local Storage', 'leveldb', '000003.log'), 'ls-value')
  writeFileSync(join(p, 'Default', 'IndexedDB', 'site.indexeddb.leveldb', '000003.log'), 'idb-value')
  writeFileSync(join(p, 'Default', 'Service Worker', 'CacheStorage', 'a', 'entry'), 'cs-value')
  writeFileSync(join(p, 'Default', 'Service Worker', 'ScriptCache', 'script'), 'sw-script')
  writeFileSync(join(p, 'Default', 'Service Worker', 'Database', '000003.log'), 'sw-reg')
  writeFileSync(join(p, 'Default', 'Cache', 'Cache_Data', 'data_1'), 'x'.repeat(50_000))
  writeFileSync(join(p, 'Default', 'GPUCache', 'g'), 'gpu')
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

const PROFILE = '.cubicle/profiles/main'
const COOKIES = `${PROFILE}/Default/Network/Cookies`

type Faults = (point: string, ctx: { computer: string }) => void | Promise<void>

function world(extra: Partial<ConstructorParameters<typeof Cubicle>[2]> = {}) {
  const T0 = Date.now()
  let clock = T0
  const faults: { fn: Faults | null } = { fn: null }
  const fake = dirFake()
  // each world keeps its saved bundles apart, as each has its own ledger
  process.env.CUBICLE_IDENTITY_DIR = mkdtempSync(join(root, 'idn-'))
  process.env.CUBICLE_WORKSPACE_DIR = mkdtempSync(join(root, 'wsp-'))
  const env = setup(undefined, { now: () => clock, fault: (p, c) => faults.fn?.(p, c), lockOpts: { manualHeartbeat: true, pollMs: 5 }, ...extra }, fake)
  env.ledger.clock = () => clock
  const opts = env.svc.opts
  const restart = () => new Cubicle(env.ledger, { fake }, opts)
  const home = (c: { cua_id: string | null }) => fake.homeOf(c.cua_id!)
  return { ...env, faults, restart, home, T0, at: (ms: number) => (clock = T0 + ms), advance: (ms: number) => (clock += ms), now: () => clock }
}
type W = ReturnType<typeof world>
const id = (c: Caller) => (c as any).agentId as string

/** A signed-in, labelled profile and a project file on a computer. */
async function signIn(w: W, who: Caller, name: string, cookies: string[], file = 'result-1') {
  const c = await w.svc.create(who, name)
  const h = w.home(c)
  writeProfile(h, PROFILE, cookies)
  w.svc.noteProfile(who, c.id, 'main', { path: join(h, PROFILE), sites: ['example.test'], accounts: ['me@example.test'], last_verified_login: 'now' })
  mkdirSync(join(h, 'work', 'output'), { recursive: true })
  writeFileSync(join(h, 'work', 'output', file), 'payload-' + file)
  return c
}

describe('identity round trip', () => {
  test('A signs in and finishes; B, another agent granted the identity, starts from it with the logins and the project file; A\'s VM is gone', async () => {
    const w = world()
    const A = w.agent('a')
    const B = w.agent('b')
    const a = await signIn(w, A, 'a-box', ['sess', 'prefs'])
    const done = await w.svc.finish(A, a.id, { identity: 'work-login', project: 'report' })
    expect(done.state).toBe('retired')
    expect(done.saved.identity).toMatchObject({ label: 'work-login', generation: 1, is_default: true })
    expect(w.fake.vms.has(a.cua_id!)).toBe(false)
    expect(w.ledger.computer(a.id)!.retire_state).toBe('retired')
    expect(w.svc.list(A).some((c) => c.id === a.id)).toBe(false)

    w.svc.grantAccess(A, 'identity', 'work-login', id(B))
    w.svc.grantAccess(A, 'workspace', 'report', id(B))
    const b = await w.svc.create(B, 'b-box', { identity: 'work-login', project: 'report' })
    const h = w.home(b)
    expect(cookieNames(join(h, COOKIES))).toEqual(['prefs', 'sess'])
    expect(existsSync(join(h, PROFILE, 'Default/IndexedDB/site.indexeddb.leveldb/000003.log'))).toBe(true)
    expect(existsSync(join(h, PROFILE, 'Default/Service Worker/CacheStorage/a/entry'))).toBe(true)
    expect(existsSync(join(h, PROFILE, 'Default/Service Worker/ScriptCache/script'))).toBe(true)
    expect(existsSync(join(h, PROFILE, 'Default/Cache'))).toBe(false)
    expect(existsSync(join(h, PROFILE, 'SingletonLock'))).toBe(false)
    expect(await Bun.file(join(h, 'work/output/result-1')).text()).toBe('payload-result-1')
    expect(await Bun.file(join(h, '.config/user-dirs.dirs')).text()).toContain(`XDG_DOWNLOAD_DIR="${h}/work/downloads"`)
    const row = w.ledger.computer(b.id)!
    expect(row.identity_id).not.toBeNull()
    expect(row.base_version).toBe(w.ledger.identity(row.identity_id!)!.default_version)
    expect(row.profiles[0]).toMatchObject({ name: 'main', sites: ['example.test'], accounts: ['me@example.test'], path: join(h, PROFILE) })
    expect(w.ledger.branch(row.branch_id!)!.state).toBe('active')
  })

  test('stop saves the identity first, so the logins survive a computer that never boots again', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.checkpoint(A, a.id, { identity: 'x' })
    const db = new Database(join(w.home(a), COOKIES))
    db.query("INSERT INTO cookies VALUES ('.example.test', 'later', 'v')").run()
    db.close()
    await w.svc.stop(A, a.id)
    const b = await w.svc.create(A, 'b-box', { identity: 'x' })
    expect(cookieNames(join(w.home(b), COOKIES))).toEqual(['later', 'sess'])
  })

  test('finish is idempotent: asking again reports it without touching anything', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.finish(A, a.id, { identity: 'x' })
    const again = await w.svc.finish(A, 'a-box')
    expect(again.note).toBe('already retired')
    expect(w.ledger.versions('identity', w.ledger.computer(a.id)!.identity_id!).length).toBe(1)
  })

  test('the next generation comes from the last checkpoint, and an older default is superseded, not deleted', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['one'])
    await w.svc.finish(A, a.id, { identity: 'x' })
    const b = await w.svc.create(A, 'b-box', { identity: 'x' })
    const h = w.home(b)
    const db = new Database(join(h, COOKIES))
    db.query("INSERT INTO cookies VALUES ('.example.test', 'two', 'v')").run()
    db.close()
    await w.svc.finish(A, b.id)
    const idn = w.ledger.identity(w.ledger.computer(b.id)!.identity_id!)!
    const vs = w.ledger.versions('identity', idn.id)
    expect(vs.map((v) => v.generation)).toEqual([1, 2])
    expect(idn.default_version).toBe(vs[1]!.id)
    expect(vs[1]!.parent_version).toBe(vs[0]!.id)
    expect(vs[0]!.retention_deadline).not.toBeNull()
    const c = await w.svc.create(A, 'c-box', { identity: 'x' })
    expect(cookieNames(join(w.home(c), COOKIES))).toEqual(['one', 'two'])
  })

  test('an identity without a usable default never opens an empty profile', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.finish(A, a.id, { identity: 'x' })
    const idn = w.svc.listIdentities(A)[0]!
    const v = w.ledger.defaultVersion('identity', idn.id)!
    writeFileSync(v.bundle_path!, 'corrupted')
    await expect(w.svc.create(A, 'b-box', { identity: 'x' })).rejects.toThrow(/checksum/)
    rmSync(v.bundle_path!)
    await expect(w.svc.create(A, 'b-box', { identity: 'x' })).rejects.toThrow(/missing/)
    expect(w.ledger.computers().filter((c) => c.name === 'b-box')).toEqual([])
    expect(w.fake.calls.filter((c) => c.startsWith('create'))).toHaveLength(1)
  })

  test('a newer Chromium profile is refused on an older Chromium, and the half-made computer is removed', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    w.ledger.updateComputer(a.id, { chromium_version: '160.0.1.2' })
    await w.svc.finish(A, a.id, { identity: 'x' })
    // fake VMs report no pinned version: compatible. Pin an older one through the guest file.
    const orig = w.fake.connect.bind(w.fake)
    w.fake.connect = async (h: string) => {
      const t = await orig(h)
      return { ...t, sh: async (cmd: string) => (cmd.includes('chromium-version') ? '150.0.0.1\n' : t.sh(cmd)) }
    }
    await expect(w.svc.create(A, 'b-box', { identity: 'x' })).rejects.toThrow(/older 150/)
    expect(w.fake.vms.size).toBe(0)
    expect(w.ledger.computers().some((c) => c.name === 'b-box')).toBe(false)
  })
})

describe('grants and isolation', () => {
  test('an agent without a grant cannot see or use an identity, and another project\'s workspace never reaches it', async () => {
    const w = world()
    const A = w.agent('a')
    const C = w.agent('c')
    const a = await signIn(w, A, 'a-box', ['sess'], 'secret-file')
    await w.svc.finish(A, a.id, { identity: 'private', project: 'p' })
    expect(w.svc.listIdentities(C)).toEqual([])
    expect(w.svc.listProjects(C)).toEqual([])
    await expect(w.svc.create(C, 'c-box', { identity: 'private' })).rejects.toThrow(/No identity "private" among yours/)
    const ghost = await w.svc.create(C, 'c-box2', { identity: 'private' }).catch((e) => e.message)
    const none = await w.svc.create(C, 'c-box3', { identity: 'does-not-exist' }).catch((e) => e.message)
    expect(ghost.replace('private', 'X')).toBe(none.replace('does-not-exist', 'X'))
    expect(() => w.svc.identityFor(C, w.svc.listIdentities(A)[0]!.id)).toThrow(NotYours)
    expect(() => w.svc.grantAccess(C, 'identity', 'private', id(C))).toThrow(NotYours)
    // asking for a project of the same name makes C a project of its own: A's files are not in it
    const c = await w.svc.create(C, 'c-box4', { project: 'p' })
    expect(existsSync(join(w.home(c), 'work/output/secret-file'))).toBe(false)
    expect(w.ledger.computer(c.id)!.project_id).not.toBe(w.svc.listProjects(A)[0]!.id)
    expect(w.ledger.versions('identity', w.svc.listIdentities(A)[0]!.id).length).toBe(1)
  })

  test('only the owner grants; a granted agent can use but not regrant; a grant to everyone is admin only', async () => {
    const w = world()
    const A = w.agent('a')
    const B = w.agent('b')
    const C = w.agent('c')
    const idn = w.svc.createIdentity(A, 'shared-login')
    w.svc.grantAccess(A, 'identity', 'shared-login', id(B))
    expect(w.svc.listIdentities(B).map((i) => i.label)).toEqual(['shared-login'])
    expect(() => w.svc.grantAccess(B, 'identity', 'shared-login', id(C))).toThrow(/only its owner/)
    expect(() => w.svc.grantAccess(A, 'identity', 'shared-login', '*')).toThrow()
    w.svc.grantAccess(ADMIN, 'identity', idn.id, '*')
    expect(w.svc.listIdentities(C).map((i) => i.label)).toEqual(['shared-login'])
    w.svc.revokeAccess(A, 'identity', 'shared-login', id(B))
    expect(w.ledger.roleOf('identity', idn.id, id(B))).toBe('use') // still reachable through '*'
    expect(() => w.svc.revokeAccess(A, 'identity', 'shared-login', id(A))).toThrow(/owner keeps/)
  })
})

describe('finish preconditions and failures', () => {
  test('refuses shared, adopted and non-cubicle computers, a live takeover or execution lease, and a held VM', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    w.svc.holdActivity(A, a.id, 'takeover', 600, 'login captcha')
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/takeover/)
    w.advance(11 * MIN)
    w.svc.holdActivity(A, a.id, 'execution', 600, 'long job')
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/execution/)
    w.svc.dropActivity(A, a.id, 'execution')
    expect(w.ledger.computer(a.id)!.retire_state).toBe('active')
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)

    const held = world({ holdCheck: () => ({ held: true, verdict: 'busy', reasons: ['a session is using it'] }) })
    const hA = held.agent('a')
    const hc = await signIn(held, hA, 'a-box', ['sess'])
    await expect(held.svc.finish(hA, hc.id, { identity: 'x' })).rejects.toThrow(/held by the migration inventory/)
    expect(held.fake.vms.has(hc.cua_id!)).toBe(true)
    expect(held.ledger.identity(held.ledger.computer(hc.id)!.identity_id ?? '')).toBeNull()

    const adopted = world()
    const aA = adopted.agent('a')
    adopted.fake.addExisting('local:old-vm', 'running')
    const ad = await adopted.svc.adopt(ADMIN, 'local:old-vm', { name: 'old', owner: id(aA), backend: 'fake' })
    await expect(adopted.svc.finish(aA, ad.id, { identity: 'x' })).rejects.toThrow(AdoptedProtected)

    const foreign = world({ prefix: 'other-' })
    const fA = foreign.agent('a')
    const fc = await signIn(foreign, fA, 'f-box', ['sess'])
    await expect(foreign.svc.finish(fA, fc.id, { identity: 'x' })).rejects.toThrow(/not named cubicle-/)
  })

  test('the real hold list: an old unlisted VM is held, a listed busy one is held, a disposable unlisted one passes', async () => {
    const file = join(root, 'holds.json')
    process.env.CUBICLE_HOLDS_FILE = file
    const w = world({ holdCheck: undefined })
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    // a computer from before this Cubicle could retire things is not "disposable": unlisted means held
    w.ledger.updateComputer(a.id, { disposable: false })
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/held by the migration inventory/)
    // one this Cubicle made itself is not held just for being newer than the snapshot...
    w.ledger.updateComputer(a.id, { disposable: true })
    const name = a.cua_id!
    // ...but a listed entry is obeyed
    writeFileSync(file, JSON.stringify({ version: 1, generated_at: new Date().toISOString(), generated_at_ms: Date.now(), holds: { [name]: { id: name, uid: a.cua_uid, verdict: 'busy', reasons: ['a session uses it'] } } }))
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/busy/)
    writeFileSync(file, JSON.stringify({ version: 1, generated_at: new Date().toISOString(), generated_at_ms: Date.now(), holds: {} }))
    expect((await w.svc.finish(A, a.id, { identity: 'x' })).state).toBe('retired')
    delete process.env.CUBICLE_HOLDS_FILE
  })

  test('the legacy hold list does not hold native QEMU computers it cannot list', async () => {
    process.env.CUBICLE_HOLDS_FILE = join(root, 'no-such-holds.json')
    const w = world({ holdCheck: undefined })
    const a = await w.svc.create(w.agent('a'), 'native')
    w.ledger.updateComputer(a.id, { disposable: false })
    const old = w.ledger.computer(a.id)!
    expect(() => w.svc.assertNotHeld(old, 'retirement')).toThrow(/held by the migration inventory/)
    expect(() => w.svc.assertNotHeld({ ...old, backend: 'qemu' }, 'retirement')).not.toThrow()
    delete process.env.CUBICLE_HOLDS_FILE
  })

  test('a plain computer needs an identity or project, or an explicit discard', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await expect(w.svc.finish(A, a.id)).rejects.toThrow(/Pass identity/)
    await expect(w.svc.finish(A, a.id, { discard: true })).rejects.toThrow(/labelled with sites/)
    const blank = await w.svc.create(A, 'blank')
    expect((await w.svc.finish(A, blank.id, { discard: true })).state).toBe('retired')
    expect(w.fake.vms.has(blank.cua_id!)).toBe(false)
  })

  test('a browser that will not exit keeps the VM and the old generation; a retry after it exits succeeds', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    writeFileSync(join(w.home(a), '.browser-alive'), '')
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(BrowserWontClose)
    let row = w.ledger.computer(a.id)!
    expect(row.retire_state).toBe('retained')
    expect(row.retire_reason).toMatch(/^browser-did-not-exit/)
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
    expect(w.ledger.versions('identity', row.identity_id!)).toEqual([])
    // still usable while retained
    await w.svc.use(A, a.id, async () => {})
    rmSync(join(w.home(a), '.browser-alive'))
    expect((await w.svc.finish(A, a.id)).state).toBe('retired')
    expect(w.ledger.versions('identity', row.identity_id!).length).toBe(1)
  })

  test('a browser the launcher had to kill is not clean: nothing is published', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    writeFileSync(join(w.home(a), '.browser-stubborn'), '')
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/did not close cleanly/)
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
  })

  test('a corrupt Cookies database fails closed before anything is copied', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    writeFileSync(join(w.home(a), COOKIES), 'this is not sqlite'.repeat(100))
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/not readable or consistent/)
    expect(readdirSync(process.env.CUBICLE_IDENTITY_DIR!).flatMap((d) => readdirSync(join(process.env.CUBICLE_IDENTITY_DIR!, d))).filter((f) => f.includes(w.ledger.ops(a.id)[0]!.id))).toEqual([])
  })

  test('tar reporting a changed file fails publication closed, while the old archive path still tolerates it', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    writeFileSync(join(w.home(a), '.tar-warn'), '')
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/tar 1/)
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
    const t = await w.fake.connect(a.cua_id!)
    const old = await exportProfiles(t, [PROFILE], join(root, 'tolerant.age'))
    expect(old.bytes).toBeGreaterThan(0)
  })

  test('files left outside the workspace keep the computer in recovery with a named reason', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    mkdirSync(join(w.home(a), 'Downloads'), { recursive: true })
    writeFileSync(join(w.home(a), 'Downloads', 'invoice.pdf'), 'pdf')
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(/outside the workspace/)
    const row = w.ledger.computer(a.id)!
    expect(row).toMatchObject({ retire_state: 'retained' })
    expect(row.retire_reason).toMatch(/^unsaved-files/)
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
    rmSync(join(w.home(a), 'Downloads'), { recursive: true })
    expect((await w.svc.finish(A, a.id)).state).toBe('retired')
  })

  test('while a computer is being retired, no new work starts on it', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    const reached = gate()
    const release = gate()
    w.faults.fn = async (p) => {
      if (p === 'checkpoint:after-bundle') {
        reached.open()
        await release.p
      }
    }
    const fin = w.svc.finish(A, a.id, { identity: 'x' })
    await reached.p
    // a call that arrives now queues behind the finish (it waits for in-flight work, it does not interleave) and then finds the computer retiring
    const late = w.svc.use(A, a.id, async () => 1)
    const lateResult = late.then(() => 'ran', (e) => e)
    release.open()
    await fin
    expect(await lateResult).toBeInstanceOf(Error)
    expect(String(await lateResult)).toMatch(/No computer|being saved and retired/)
  })
})

describe('crash at every boundary', () => {
  const points = ['checkpoint:quiesced', 'checkpoint:after-bundle', 'checkpoint:after-commit', 'retire:after-destroy']

  for (const point of points) {
    test(`killed at ${point}: nothing committed is lost, nothing is deleted early, the sweep finishes it once`, async () => {
      const w = world()
      const A = w.agent('a')
      const a = await signIn(w, A, 'a-box', ['sess', 'two'])
      w.faults.fn = (p) => {
        if (p === point) throw new InjectedCrash(p)
      }
      await expect(w.svc.finish(A, a.id, { identity: 'x', project: 'p' })).rejects.toThrow(InjectedCrash)
      w.faults.fn = null
      const row = w.ledger.computer(a.id)!
      const idn = w.ledger.identity(row.identity_id!)!
      const committed = w.ledger.versions('identity', idn.id).length
      const vmGone = !w.fake.vms.has(a.cua_id!)
      if (point === 'checkpoint:quiesced' || point === 'checkpoint:after-bundle') {
        expect(committed).toBe(0)
        expect(vmGone).toBe(false) // never deleted before the checkpoint committed
        expect(row.retire_state).toBe('checkpointing')
      }
      if (point === 'checkpoint:after-bundle') {
        // a complete bundle exists on disk but no row points at it: an orphan until the retry replaces it
        const files = readdirSync(join(process.env.CUBICLE_IDENTITY_DIR!, idn.id))
        expect(files.length).toBe(1)
        expect(w.ledger.referencedBundles().size).toBe(0)
      }
      if (point === 'checkpoint:after-commit') {
        expect(committed).toBe(1)
        expect(vmGone).toBe(false)
      }
      if (point === 'retire:after-destroy') {
        expect(committed).toBe(1)
        expect(vmGone).toBe(true)
        expect(row.retire_state).toBe('deleting') // the ledger did not hear that it was deleted
      }

      // the sweep in a new process
      const svc2 = w.restart()
      const lc = new Lifecycle(svc2, { now: w.now, signals: { wakes: () => [], paused: () => false } as SessionSignals, nightlyWindow: [0, 0] })
      const out = await lc.sweep()
      expect(out.map((d) => d.action)).toContain('retire_resumed')
      const after = w.ledger.computer(a.id)!
      expect(after.retire_state).toBe('retired')
      expect(w.fake.vms.has(a.cua_id!)).toBe(false)
      const vs = w.ledger.versions('identity', idn.id)
      expect(vs.length).toBe(1) // exactly one generation, whichever side of the commit the crash was on
      expect(existsSync(vs[0]!.bundle_path!)).toBe(true)
      expect(w.ledger.versions('workspace', w.ledger.computer(a.id)!.project_id!).length).toBe(1)
      // the sweep again changes nothing
      expect((await lc.sweep()).map((d) => d.action)).not.toContain('retire_resumed')

      // and the saved state is whole: a new computer gets the logins and the file
      const b = await svc2.create(A, 'b-box', { identity: 'x', project: 'p' })
      expect(cookieNames(join(w.home(b), COOKIES))).toEqual(['sess', 'two'])
      expect(await Bun.file(join(w.home(b), 'work/output/result-1')).text()).toBe('payload-result-1')
    })
  }

  test('an operation whose lease is still live is left alone by the sweep', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    w.faults.fn = (p) => {
      if (p === 'checkpoint:after-bundle') throw new InjectedCrash(p)
    }
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(InjectedCrash)
    w.faults.fn = null
    // another process is (still) working on it
    expect(w.ledger.acquireLease(a.id, 'other-process', 5 * MIN).ok).toBe(true)
    expect(await w.restart().reconcile()).toEqual([])
    expect(w.ledger.computer(a.id)!.retire_state).toBe('checkpointing')
    w.advance(6 * MIN)
    expect((await w.restart().reconcile()).map((r) => r.action)).toEqual(['retire_resumed'])
    expect(w.ledger.computer(a.id)!.retire_state).toBe('retired')
  })

  test('a checkpoint that died before publishing is abandoned and the previous generation stays default', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.checkpoint(A, a.id, { identity: 'x' })
    const idn = w.svc.listIdentities(A)[0]!
    w.faults.fn = (p) => {
      if (p === 'checkpoint:after-bundle') throw new InjectedCrash(p)
    }
    await expect(w.svc.checkpoint(A, a.id)).rejects.toThrow(InjectedCrash)
    w.faults.fn = null
    expect((await w.restart().reconcile()).map((r) => r.action)).toEqual(['checkpoint_abandoned'])
    expect(w.ledger.versions('identity', idn.id).length).toBe(1)
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
    await w.svc.checkpoint(A, a.id) // and a later checkpoint works
    expect(w.ledger.versions('identity', idn.id).length).toBe(2)
  })
})

describe('parallel branches and fencing', () => {
  test('two computers from one generation checkpoint in parallel; the delayed earlier upload does not replace the newer default; both branches are kept', async () => {
    const w = world()
    const A = w.agent('a')
    const seed = await signIn(w, A, 'seed', ['base'])
    await w.svc.finish(A, seed.id, { identity: 'x' })
    const a = await w.svc.create(A, 'a-box', { identity: 'x' })
    const b = await w.svc.create(A, 'b-box', { identity: 'x' })
    for (const [c, name] of [[a, 'only-a'], [b, 'only-b']] as const) {
      const db = new Database(join(w.home(c), COOKIES))
      db.query('INSERT INTO cookies VALUES (?, ?, ?)').run('.example.test', name, 'v')
      db.close()
    }
    const aReached = gate()
    const aGo = gate()
    w.faults.fn = async (p, ctx) => {
      if (p === 'checkpoint:after-bundle' && ctx.computer === a.id) {
        aReached.open()
        await aGo.p
      }
    }
    const pa = w.svc.checkpoint(A, a.id) // takes its sequence first, then stalls before publishing
    await aReached.p
    await w.svc.checkpoint(A, b.id) // quiesces later, publishes first
    const idn = w.svc.listIdentities(A)[0]!
    const bVer = w.ledger.defaultVersion('identity', idn.id)!
    expect(bVer.source_runtime).toBe(b.id)
    aGo.open()
    await pa
    const vs = w.ledger.versions('identity', idn.id)
    expect(vs.map((v) => v.source_runtime).sort()).toEqual([seed.id, a.id, b.id].sort())
    expect(w.ledger.defaultVersion('identity', idn.id)!.id).toBe(bVer.id)
    const aVer = vs.find((v) => v.source_runtime === a.id)!
    expect(aVer.seq).toBeLessThan(bVer.seq)
    expect(aVer.retention_deadline).not.toBeNull()
    expect(aVer.parent_version).toBe(w.ledger.computer(a.id)!.base_version ?? null)
    // a computer made now gets the newer branch
    const c = await w.svc.create(A, 'c-box', { identity: 'x' })
    expect(cookieNames(join(w.home(c), COOKIES))).toEqual(['base', 'only-b'])
    // after the recovery window the older branch goes, the default stays
    w.advance(8 * DAY)
    const pruned = await w.svc.pruneStores()
    expect(pruned.discarded).toBeGreaterThanOrEqual(1)
    expect(w.ledger.version('identity', aVer.id)!.state).toBe('discarded')
    expect(existsSync(aVer.bundle_path!)).toBe(false)
    expect(existsSync(bVer.bundle_path!)).toBe(true)
  })

  test('a holder whose lease was taken over while it uploaded cannot publish: the VM and old generation survive', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    w.faults.fn = (p, ctx) => {
      if (p === 'checkpoint:after-bundle') {
        w.advance(6 * MIN) // the frozen holder missed every heartbeat
        expect(w.ledger.acquireLease(ctx.computer, 'new-holder', 5 * MIN).ok).toBe(true)
      }
    }
    await expect(w.svc.finish(A, a.id, { identity: 'x' })).rejects.toThrow(StaleFence)
    w.faults.fn = null
    const row = w.ledger.computer(a.id)!
    expect(row.retire_reason).toMatch(/^lease-lost/)
    expect(w.ledger.versions('identity', row.identity_id!)).toEqual([])
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
  })

  test('a lease kept by heartbeats outlives the old fixed 5 minute TTL; without them it lapses', async () => {
    const w = world()
    await w.svc.locks.run('cmp_x', async (lease) => {
      for (let i = 0; i < 16; i++) {
        w.advance(30_000)
        expect(w.svc.locks.heartbeatNow('cmp_x')).toBe(0)
        expect(w.ledger.acquireLease('cmp_x', 'intruder', 5 * MIN).ok).toBe(false)
      }
      expect(lease.lost()).toBe(false)
    })
    await w.svc.locks.run('cmp_y', async (lease) => {
      w.advance(5 * MIN + 1000) // no heartbeat
      const taken = w.ledger.acquireLease('cmp_y', 'intruder', 5 * MIN)
      expect(taken.ok).toBe(true)
      expect(w.svc.locks.heartbeatNow('cmp_y')).toBe(1)
      expect(lease.lost()).toBe(true)
      expect(() => lease.assertHeld()).toThrow(/lost/)
      expect((taken as any).fence).toBeGreaterThan(lease.fence)
    })
  })
})

describe('bundles', () => {
  test('a saved bundle keeps service-worker, IndexedDB and storage state and drops only rebuildable caches', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.finish(A, a.id, { identity: 'x' })
    const v = w.ledger.defaultVersion('identity', w.svc.listIdentities(A)[0]!.id)!
    const names = (await listArchive(v.bundle_path!)).join('\n')
    for (const keep of ['Service Worker/CacheStorage/a/entry', 'Service Worker/ScriptCache/script', 'Service Worker/Database', 'IndexedDB/site.indexeddb.leveldb', 'Local Storage/leveldb', 'Network/Cookies', 'Local State'])
      expect(names).toContain(keep)
    for (const drop of ['Cache/Cache_Data', 'GPUCache', 'SingletonLock']) expect(names).not.toContain(drop)
    expect(v.manifest).toMatchObject({ kind: 'identity-bundle', tar: 'strict' })
    expect(JSON.stringify(v.manifest)).not.toContain('v-sess')
    expect(v.validation).toBe('checksum+listed')
  })

  test('closeBrowsers now fails when a browser survives, instead of reporting success', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'a-box')
    const t = await w.fake.connect(a.cua_id!)
    await closeBrowsers(t)
    writeFileSync(join(w.home(a), '.browser-alive'), '')
    await expect(closeBrowsers(t)).rejects.toThrow(BrowserWontClose) // waits its full 10 s for the browser first
  }, 30_000)

  test('the old archive of a computer now includes its ~/work files', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    const row = await w.svc.archive(ADMIN, a.id)
    expect(row.state).toBe('archived')
    const b = w.svc.latestProfileArchive(a.id)!
    expect((await listArchive(b.path)).some((n) => n.includes('work/output/result-1'))).toBe(true)
  })

  test('orphan bundle files are removed after the recovery window; referenced and recent ones stay', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.finish(A, a.id, { identity: 'x' })
    const idn = w.svc.listIdentities(A)[0]!
    const dir = join(process.env.CUBICLE_IDENTITY_DIR!, idn.id)
    const old = join(dir, 'op_deadbeef.tar.gz.age.partial')
    const fresh = join(dir, 'op_cafe.tar.gz.age')
    writeFileSync(old, 'partial')
    writeFileSync(fresh, 'fresh')
    const longAgo = new Date(Date.now() - 30 * DAY)
    utimesSync(old, longAgo, longAgo)
    w.advance(0)
    const res = await w.svc.pruneStores()
    expect(res.orphans).toBe(1)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(w.ledger.defaultVersion('identity', idn.id)!.bundle_path!)).toBe(true)
  })
})

describe('sweep', () => {
  const none: SessionSignals = { wakes: () => [], paused: () => false }

  test('an identity computer is checkpointed before it sleeps, then retired after the expiry window; a plain one is archived as before', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.checkpoint(A, a.id, { identity: 'x' })
    const plain = await w.svc.create(A, 'plain')
    const lc = new Lifecycle(w.svc, { now: w.now, signals: none, nightlyWindow: [0, 0] })
    w.advance(61 * MIN)
    const out = await lc.sweep()
    expect(out.filter((d) => d.computer === 'a-box').map((d) => d.action)).toEqual(['checkpointed', 'slept'])
    expect(w.ledger.versions('identity', w.ledger.computer(a.id)!.identity_id!).length).toBe(2)
    expect(w.fake.vms.get(a.cua_id!)!.state).toBe('stopped')
    w.advance(15 * DAY)
    const later = await lc.sweep()
    expect(later.find((d) => d.computer === 'a-box')!.action).toBe('retired')
    expect(later.find((d) => d.computer === 'plain')!.action).toBe('archived')
    expect(w.fake.vms.has(a.cua_id!)).toBe(false)
    expect(w.ledger.versions('identity', w.ledger.computer(a.id)!.identity_id!, { discarded: true }).length).toBe(3)
    expect(plain.id).toBeTruthy()
  })

  test('idle alone never retires: before the expiry window nothing is deleted, and a pending wake-up blocks expiry', async () => {
    const w = world()
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    await w.svc.checkpoint(A, a.id, { identity: 'x' })
    await w.svc.stop(A, a.id)
    const lc = new Lifecycle(w.svc, { now: w.now, signals: none, nightlyWindow: [0, 0] })
    w.advance(13 * DAY)
    expect((await lc.sweep()).filter((d) => d.action !== 'pruned')).toEqual([]) // stop saved a second generation; the first expires
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
    const waiting = new Lifecycle(w.svc, { now: w.now, signals: { wakes: () => [{ session: 's', due: w.now() + DAY, status: 'pending' }], paused: () => false }, nightlyWindow: [0, 0] })
    w.advance(10 * DAY)
    w.ledger.reassign(a.id, 'opencode:ses_x')
    expect((await waiting.sweep()).map((d) => d.action)).not.toContain('retired')
  })

  test('a held VM is reported, not retired, and not logged every sweep', async () => {
    const w = world({ holdCheck: () => ({ held: true, verdict: 'unresolved', reasons: ['not in the inventory'] }) })
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    w.ledger.updateComputer(a.id, { state: 'stopped' })
    w.fake.vms.get(a.cua_id!)!.state = 'stopped'
    w.ledger.updateComputer(a.id, { identity_id: w.svc.createIdentity(A, 'x').id })
    const lc = new Lifecycle(w.svc, { now: w.now, signals: none, nightlyWindow: [0, 0] })
    w.advance(15 * DAY)
    const out = await lc.sweep()
    expect(out.find((d) => d.computer === 'a-box')).toMatchObject({ action: 'retire_blocked' })
    expect(w.fake.vms.has(a.cua_id!)).toBe(true)
  })
})
describe('session cookies', () => {
  /** A guest whose policy directory answers the way a provisioned computer does. */
  const withPolicy = (w: W, on: boolean) => {
    const orig = w.fake.connect.bind(w.fake)
    w.fake.connect = async (h: string) => {
      const t = await orig(h)
      return { ...t, sh: async (cmd: string) => (cmd.includes('RestoreOnStartup') ? (on ? 'restore-on\n' : 'restore-off\n') : t.sh(cmd)) }
    }
  }

  test('a computer with the session-restore policy saves a generation marked as keeping session cookies', async () => {
    const w = world()
    withPolicy(w, true)
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    const done = await w.svc.finish(A, a.id, { identity: 'x' })
    expect((done.saved.identity as any).session_cookies).toBeUndefined()
    const v = w.ledger.defaultVersion('identity', w.svc.listIdentities(A)[0]!.id)!
    expect(v.manifest.session_cookies).toBe(true)
    expect(w.ledger.events(a.id).some((e) => e.action === 'session_cookies_not_retained')).toBe(false)
  })

  test('a computer without it says so in the result, the manifest and the audit log instead of implying they were saved', async () => {
    const w = world()
    withPolicy(w, false)
    const A = w.agent('a')
    const a = await signIn(w, A, 'a-box', ['sess'])
    const done = await w.svc.finish(A, a.id, { identity: 'x' })
    expect((done.saved.identity as any).session_cookies).toMatch(/not saved/)
    const v = w.ledger.defaultVersion('identity', w.svc.listIdentities(A)[0]!.id)!
    expect(v.manifest.session_cookies).toBe(false)
    expect(w.ledger.events(a.id).some((e) => e.action === 'session_cookies_not_retained')).toBe(true)
  })
})
