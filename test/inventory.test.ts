/**
 * The migration inventory: verdicts from fake Cua output, a fake ledger and
 * fake session history, the hold list it writes, and an end-to-end run of the
 * CLI against fixture files. The inventory must never change anything.
 */
import { test, expect, describe } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from '../src/ledger'
import { buildInventory, holdFileOf, parseProfileScan, phraseOf, writeHoldFile, THRESHOLDS, type CuaSandbox, type HistoryReader, type HistorySession, type LedgerSnapshot, type Reminder, type Sources } from '../src/inventory'
import { HeldError, assertNotHeld, holdFor } from '../src/holds'
import { noSignals } from '../src/signals'

const NOW = Date.parse('2026-12-22T12:00:00Z')
const H = 3_600_000
const D = 24 * H
const ses = (n: string) => `ses_${n}`

const sb = (name: string, o: Partial<CuaSandbox> = {}): CuaSandbox => ({ id: `local:${name}`, name, kind: 'vm', runtime: 'qemu', location: 'local', state: 'stopped', size_bytes: 1000, ...o })
const rec = (name: string, o: any = {}) => ({ name, created_at: '2026-12-10T00:00:00+00:00', image_info: { digest: 'sha256:aaa' }, os_type: 'linux', bulk: `/vmm/${name}/bulk.img`, ...o })
const uidOf = (r: any) => `${r.created_at}|${r.image_info.digest}`

type Row = LedgerSnapshot['computers'][number]
const row = (id: string, cua: string, o: Partial<Row> = {}): Row => ({
  id, name: cua.replace(/^cubicle-/, '').replace(/-[0-9a-f]{4}$/, ''), owner: `opencode:${ses('owner')}`, backend: 'cua-qemu', cua_id: `local:${cua}`, cua_uid: uidOf(rec(cua)),
  state: 'stopped', created_at: '2026-12-10T00:00:00.000Z', last_used_at: new Date(NOW - 5 * D).toISOString(), profiles: [], adopted: false, ...o,
})
const snapshot = (computers: Row[], extra: Partial<LedgerSnapshot> = {}): LedgerSnapshot => ({ computers, claims: [], leases: [], lastEvent: {}, backups: {}, ...extra })

function history(sessions: Record<string, Partial<HistorySession>>, mentions: Record<string, string[]> = {}): HistoryReader {
  const get = (id: string): HistorySession | null => (sessions[id] ? { id, title: `title of ${id}`, updated: NOW - 3 * D, archived: false, ...sessions[id] } : null)
  return {
    info: get,
    lineage: (id) => [id],
    mentions: (phrase) => (mentions[phrase] ?? []).map((id) => get(id)!).filter(Boolean),
  }
}

function sources(o: {
  sandboxes?: CuaSandbox[] | Error
  records?: Record<string, any>
  ledger?: LedgerSnapshot | null
  history?: HistoryReader | null
  reminders?: Reminder[] | null
  paused?: string[]
  pids?: Record<string, number[]>
  profiles?: Record<string, string[]>
  orphans?: { name: string; dir: string }[]
  exclude?: string[]
  rawLeases?: Record<string, { session: string; until: number; note: string }[]>
}): Sources {
  const sandboxes = o.sandboxes ?? []
  const calls = { liveProfiles: [] as string[] }
  const s: Sources & { calls: typeof calls } = {
    calls,
    now: NOW,
    cuaList: async () => {
      if (sandboxes instanceof Error) throw sandboxes
      return sandboxes
    },
    record: (n) => o.records?.[n] ?? rec(n),
    vmDirs: (n) => [`/vmm/${n}`],
    disk: (d) => ({ logical: 4000, allocated: 2000 }),
    pids: (d) => o.pids?.[d.replace('/vmm/', '')] ?? [],
    ledger: () => (o.ledger === undefined ? snapshot([]) : o.ledger),
    rawLeases: (id) => o.rawLeases?.[id] ?? [],
    signals: o.paused ? { wakes: () => [], paused: (id) => o.paused!.includes(id) } : noSignals,
    reminders: o.reminders === undefined ? [] : o.reminders,
    history: o.history === undefined ? history({}) : o.history,
    liveProfiles: async (n) => {
      calls.liveProfiles.push(n)
      return (o.profiles?.[n] ?? []).map((p) => ({ path: p, profiles: 1 }))
    },
    vmmExtras: () => ({ orphans: o.orphans ?? [], golden: [] }),
    excludeSessions: o.exclude ?? [],
  }
  return s
}

const verdictOf = async (src: Sources, name: string) => (await buildInventory(src)).vms.find((v) => v.name === name)!

describe('verdicts', () => {
  test('a stopped Cubicle VM whose owner session is old and quiet is migratable', async () => {
    const v = await verdictOf(
      sources({ sandboxes: [sb('cubicle-a-1111')], ledger: snapshot([row('cmp_1', 'cubicle-a-1111')]), history: history({ [ses('owner')]: { updated: NOW - 3 * D } }) }),
      'cubicle-a-1111',
    )
    expect(v.verdict).toBe('migratable')
    expect(v.id).toBe('cubicle-a-1111|2026-12-10T00:00:00+00:00|sha256:aaa')
    expect(v.size).toMatchObject({ logical_bytes: 4000, allocated_bytes: 2000, cua_reported_bytes: 1000 })
  })

  test('adopted, shared and macOS VMs are protected', async () => {
    const inv = await buildInventory(
      sources({
        sandboxes: [sb('adopted-1'), sb('shared-1'), sb('mac-for-desktop-testing', { runtime: 'lume' }), sb('cubicle-lume-1', { runtime: 'lume' })],
        records: { 'cubicle-lume-1': rec('cubicle-lume-1', { os_type: 'macos' }) },
        ledger: snapshot([row('cmp_a', 'adopted-1', { adopted: true }), row('cmp_s', 'shared-1', { owner: 'shared' }), row('cmp_l', 'cubicle-lume-1')]),
      }),
    )
    expect(inv.vms.map((v) => [v.name, v.verdict])).toEqual([
      ['adopted-1', 'protected'],
      ['shared-1', 'protected'],
      ['mac-for-desktop-testing', 'protected'],
      ['cubicle-lume-1', 'protected'],
    ])
    expect(inv.vms[0]!.reasons.join()).toMatch(/adopted/)
    expect(inv.vms[2]!.reasons.join()).toMatch(/macOS/)
  })

  test('running, claimed, leased, process-held and active-session VMs are busy', async () => {
    const mk = (name: string, o: Partial<Row> = {}) => row(`cmp_${name}`, name, o)
    const names = ['cubicle-run-1', 'cubicle-claim-1', 'cubicle-lease-1', 'cubicle-pid-1', 'cubicle-raw-1', 'cubicle-act-1']
    const inv = await buildInventory(
      sources({
        sandboxes: [sb('cubicle-run-1', { state: 'running' }), ...names.slice(1).map((n) => sb(n))],
        ledger: snapshot(names.map((n) => mk(n, n === 'cubicle-act-1' ? { owner: `opencode:${ses('busy')}` } : {})), {
          claims: [{ computer_id: 'cmp_cubicle-claim-1', holder: `opencode:${ses('c')}`, since: NOW - H, expires_at: NOW + H }],
          leases: [{ computer_id: 'cmp_cubicle-lease-1', holder: 'agent-x', expires_at: NOW + H }],
        }),
        pids: { 'cubicle-pid-1': [4242] },
        rawLeases: { 'local:cubicle-raw-1': [{ session: ses('raw'), until: NOW + H, note: 'qa' }] },
        history: history({ [ses('owner')]: {}, [ses('busy')]: { updated: NOW - 10 * 60_000 }, [ses('c')]: {}, [ses('raw')]: {} }),
      }),
    )
    for (const n of names) expect(inv.vms.find((v) => v.name === n)!.verdict).toBe('busy')
    expect(inv.vms.find((v) => v.name === 'cubicle-claim-1')!.claim?.holder).toBe(`opencode:${ses('c')}`)
    expect(inv.vms.find((v) => v.name === 'cubicle-pid-1')!.host_processes).toBe(1)
  })

  test('a working session counts as active even when its last update is old', async () => {
    const h = history({ [ses('owner')]: { working: true, updated: NOW - 5 * D } })
    const v = await verdictOf(sources({ sandboxes: [sb('cubicle-w-1')], ledger: snapshot([row('cmp_1', 'cubicle-w-1')]), history: h }), 'cubicle-w-1')
    expect(v.verdict).toBe('busy')
  })

  test.each([
    ['no ledger row', { ledger: snapshot([]) }, /no Cubicle ledger row/],
    ['unassigned owner', { ledger: snapshot([row('c', 'cubicle-u-1', { owner: 'unassigned' })]) }, /unassigned/],
    ['ledger says unavailable', { ledger: snapshot([row('c', 'cubicle-u-1', { state: 'unavailable' })]) }, /unavailable/],
    ['recreated under the same name', { ledger: snapshot([row('c', 'cubicle-u-1', { cua_uid: '2026-01-01T00:00:00+00:00|sha256:old' })]) }, /different VM instance/],
    ['used by Cubicle an hour ago', { ledger: snapshot([row('c', 'cubicle-u-1', { last_used_at: new Date(NOW - H).toISOString() })]) }, /last Cubicle activity was 60 min ago/],
    ['an event an hour ago', { ledger: snapshot([row('c', 'cubicle-u-1')], { lastEvent: { c: NOW - H } }) }, /last Cubicle activity/],
    ['owner session open and recent', { history: history({ [ses('owner')]: { updated: NOW - 5 * H } }) }, /still open/],
    ['owner session missing from history', { history: history({}) }, /not in the OpenCode history/],
    ['pending wake-up from the owner', { reminders: [{ id: 'wl_1', session: ses('owner'), due: '2026-12-25T09:00-05:00', text: 'x', status: 'pending' }] }, /pending wake-up wl_1/],
    ['pending wake-up that names the VM', { reminders: [{ id: 'wl_2', session: ses('other'), due: '2026-12-25T09:00-05:00', text: 'check cubicle-u-1 again', status: 'pending' }] }, /pending wake-up wl_2/],
    ['paused owner session', { paused: [ses('owner')] }, /paused in BetterAgentView/],
    ['another session mentions it and is recent', { history: history({ [ses('owner')]: {}, [ses('m')]: { updated: NOW - 2 * H } }, { 'cubicle u 1': [ses('m')] }) }, /mentions it and is open/],
    ['another session mentions it and is working', { history: history({ [ses('owner')]: {}, [ses('m')]: { updated: NOW - 5 * 60_000 } }, { 'cubicle u 1': [ses('m')] }) }, /mentions it and is active/],
    ['history unreadable', { history: null }, /history is unreadable/],
    ['reminders unreadable', { reminders: null }, /reminders are unreadable/],
    ['Cua says it is starting', { sandboxes: [sb('cubicle-u-1', { state: 'starting' })] }, /Cua reports state "starting"/],
  ] as [string, Partial<Parameters<typeof sources>[0]>, RegExp][])('unresolved: %s', async (_t, o, why) => {
    const v = await verdictOf(
      sources({ sandboxes: [sb('cubicle-u-1')], ledger: snapshot([row('c', 'cubicle-u-1')]), history: history({ [ses('owner')]: {} }), ...o }),
      'cubicle-u-1',
    )
    expect(v.verdict).toBe('unresolved')
    expect(v.reasons.join('\n')).toMatch(why)
  })

  test('old finished sessions that mention a VM do not hold it', async () => {
    const h = history({ [ses('owner')]: {}, [ses('old')]: { updated: NOW - 9 * D }, [ses('arch')]: { updated: NOW - H, archived: true } }, { 'cubicle a 1111': [ses('old'), ses('arch')] })
    const v = await verdictOf(sources({ sandboxes: [sb('cubicle-a-1111')], ledger: snapshot([row('c', 'cubicle-a-1111')]), history: h }), 'cubicle-a-1111')
    expect(v.verdict).toBe('migratable')
    expect(v.sessions.map((s) => s.state).sort()).toEqual(['finished', 'open', 'open'])
  })

  test('the session running the inventory never holds a VM', async () => {
    const h = history({ [ses('owner')]: {}, [ses('me')]: { updated: NOW - 60_000 } }, { 'cubicle a 1111': [ses('me')] })
    const v = await verdictOf(sources({ sandboxes: [sb('cubicle-a-1111')], ledger: snapshot([row('c', 'cubicle-a-1111')]), history: h, exclude: [ses('me')] }), 'cubicle-a-1111')
    expect(v.verdict).toBe('migratable')
  })

  test('a VM with no ledger row is never migratable, even with no references', async () => {
    const v = await verdictOf(sources({ sandboxes: [sb('stray-1')], ledger: snapshot([]) }), 'stray-1')
    expect(v.verdict).toBe('unresolved')
  })

  test('an unreadable ledger or Cua leaves nothing migratable', async () => {
    const noLedger = await buildInventory(sources({ sandboxes: [sb('cubicle-a-1111')], ledger: null }))
    expect(noLedger.vms[0]!.verdict).toBe('unresolved')
    expect(holdFileOf(noLedger).holds['cubicle-a-1111']!.verdict).toBe('unresolved')

    const noCua = await buildInventory(sources({ sandboxes: new Error('cua exploded'), ledger: snapshot([row('c', 'cubicle-a-1111'), row('d', 'cubicle-gone-1', { state: 'erased' })]) }))
    expect(noCua.sources.cua).toMatch(/unavailable: cua exploded/)
    expect(noCua.vms).toEqual([])
    expect(noCua.ledger_only.find((l) => l.name === 'a')!.verdict).toBe('unresolved')
    expect(Object.values(holdFileOf(noCua).holds).some((h) => h.verdict === 'migratable')).toBe(false)
  })

  test('ledger rows without a VM: erased and archived are gone; others stay held', async () => {
    const inv = await buildInventory(
      sources({
        sandboxes: [],
        ledger: snapshot([row('c1', 'cubicle-e-1', { state: 'erased' }), row('c2', 'cubicle-r-1', { state: 'archived' }), row('c3', 'cubicle-l-1', { state: 'unavailable' }), row('c4', 'cubicle-s-1', { state: 'stopped' })]),
      }),
    )
    expect(inv.ledger_only.map((l) => [l.ledger_id, l.verdict])).toEqual([['c1', 'gone'], ['c2', 'gone'], ['c3', 'unresolved'], ['c4', 'unresolved']])
    expect(inv.summary).toMatchObject({ gone: 2, unresolved: 2 })
    const holds = holdFileOf(inv).holds
    expect(Object.keys(holds).sort()).toEqual(['cubicle-l-1', 'cubicle-s-1'])
  })

  test('VM directories Cua does not list are unresolved and held', async () => {
    const inv = await buildInventory(sources({ sandboxes: [], orphans: [{ name: 'cubicle-orphan-1', dir: '/vmm/cubicle-orphan-1' }] }))
    expect(inv.orphan_dirs[0]).toMatchObject({ name: 'cubicle-orphan-1', verdict: 'unresolved', allocated_bytes: 2000 })
    expect(holdFileOf(inv).holds['cubicle-orphan-1']!.verdict).toBe('unresolved')
  })

  test('direct host connections are protected, not VMs', async () => {
    const inv = await buildInventory(sources({ sandboxes: [sb('host', { id: 'direct:127.0.0.1:3211', kind: '', runtime: '', location: 'direct', state: 'running' })] }))
    expect(inv.vms[0]!.verdict).toBe('protected')
  })
})

describe('browser profiles', () => {
  test('only a running VM is looked into; a stopped VM keeps its ledger profile names and is never scanned', async () => {
    const src = sources({
      sandboxes: [sb('cubicle-run-1', { state: 'running' }), sb('cubicle-stop-1')],
      ledger: snapshot([row('c1', 'cubicle-run-1'), row('c2', 'cubicle-stop-1', { profiles: ['work-login'] })]),
      profiles: { 'cubicle-run-1': ['.cubicle/profiles/default', 'chromium-x'] },
    }) as Sources & { calls: { liveProfiles: string[] } }
    const inv = await buildInventory(src)
    expect(src.calls.liveProfiles).toEqual(['cubicle-run-1'])
    expect(inv.vms[0]!.browser_profiles).toMatchObject({ source: 'live', names: ['default', 'chromium-x'] })
    expect(inv.vms[1]!.browser_profiles).toMatchObject({ source: 'ledger', names: ['work-login'] })
  })

  test('a failed live scan is reported as unknown, not as empty', async () => {
    const src = sources({ sandboxes: [sb('cubicle-run-1', { state: 'running' })], ledger: snapshot([row('c1', 'cubicle-run-1')]) })
    src.liveProfiles = async () => {
      throw new Error('guest not answering')
    }
    const inv = await buildInventory(src)
    expect(inv.vms[0]!.browser_profiles).toMatchObject({ source: 'unknown' })
    expect(inv.vms[0]!.browser_profiles.note).toMatch(/guest not answering/)
  })

  test('the scan output is parsed into names and counts only', () => {
    expect(parseProfileScan('.cubicle/profiles/default\t2\nchromium-x\t1\nnoise without a tab\n')).toEqual([
      { path: '.cubicle/profiles/default', profiles: 2 },
      { path: 'chromium-x', profiles: 1 },
    ])
  })
})

test('phraseOf matches the FTS tokenizer and skips unspecific names', () => {
  expect(phraseOf('cubicle-cronus-qa-a0d6')).toBe('cubicle cronus qa a0d6')
  expect(phraseOf('host')).toBeNull()
})

describe('hold list', () => {
  const inv = async () =>
    buildInventory(
      sources({
        sandboxes: [sb('cubicle-ok-1'), sb('cubicle-busy-1', { state: 'running' })],
        ledger: snapshot([row('c1', 'cubicle-ok-1'), row('c2', 'cubicle-busy-1')]),
        history: history({ [ses('owner')]: {} }),
      }),
    )
  const tmp = () => mkdtempSync(join(tmpdir(), 'cubicle-holds-'))

  test('writes only the hold list, atomically, and holdFor fails closed', async () => {
    const dir = tmp()
    const file = join(dir, 'migration-holds.json')
    writeHoldFile(await inv(), file)
    expect(readdirSync(dir)).toEqual(['migration-holds.json'])
    expect(statSync(file).mode & 0o777).toBe(0o600)

    const at = NOW + 60_000
    expect(holdFor('cubicle-ok-1', { file, now: at })).toMatchObject({ held: false, verdict: 'migratable' })
    expect(holdFor('local:cubicle-ok-1', { file, now: at }).held).toBe(false)
    expect(holdFor('cubicle-busy-1', { file, now: at })).toMatchObject({ held: true, verdict: 'busy' })
    expect(holdFor('cubicle-unknown', { file, now: at })).toMatchObject({ held: true, verdict: 'unknown' })
    expect(holdFor('cubicle-ok-1', { file, now: NOW + 25 * H }).reasons[0]).toMatch(/old/)
    expect(holdFor('cubicle-ok-1', { file, now: at, uid: uidOf(rec('cubicle-ok-1')) }).held).toBe(false)
    expect(holdFor('cubicle-ok-1', { file, now: at, uid: '2026-12-21T00:00:00+00:00|sha256:new' }).reasons[0]).toMatch(/identity changed/)
    expect(holdFor('cubicle-ok-1', { file: join(dir, 'missing.json'), now: at }).held).toBe(true)
    writeFileSync(file, '{not json')
    expect(holdFor('cubicle-ok-1', { file, now: at }).held).toBe(true)
    writeFileSync(file, JSON.stringify({ version: 99, generated_at_ms: NOW, holds: { 'cubicle-ok-1': { verdict: 'migratable' } } }))
    expect(holdFor('cubicle-ok-1', { file, now: at }).held).toBe(true)
  })

  test('ephemeral identity-flow computers pass only when the inventory does not list them', async () => {
    const dir = tmp()
    const file = join(dir, 'h.json')
    writeHoldFile(await inv(), file)
    const at = NOW + 60_000
    expect(holdFor('cubicle-new-1', { file, now: at })).toMatchObject({ held: true, verdict: 'unknown' })
    expect(holdFor('cubicle-new-1', { file, now: at, ephemeral: true }).held).toBe(false)
    // listed VMs obey their entry, ephemeral or not
    expect(holdFor('cubicle-busy-1', { file, now: at, ephemeral: true })).toMatchObject({ held: true, verdict: 'busy' })
    // no inventory yet: nothing legacy to protect
    expect(holdFor('cubicle-new-1', { file: join(dir, 'none.json'), ephemeral: true }).held).toBe(false)
    // an unreadable file cannot prove the VM is unlisted
    writeFileSync(file, '{not json')
    expect(holdFor('cubicle-new-1', { file, now: at, ephemeral: true }).held).toBe(true)
  })

  test('assertNotHeld throws HeldError with the reasons', async () => {
    const dir = tmp()
    const file = join(dir, 'h.json')
    writeHoldFile(await inv(), file)
    expect(() => assertNotHeld('cubicle-ok-1', { file, now: NOW })).not.toThrow()
    expect(() => assertNotHeld('cubicle-busy-1', { file, now: NOW })).toThrow(HeldError)
    expect(() => assertNotHeld('cubicle-busy-1', { file, now: NOW })).toThrow(/running now/)
  })
})

describe('end to end against fixture files', () => {
  test('cubicle inventory reads fixtures, changes nothing but the hold list, and scans only the running VM', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cubicle-inv-'))
    const cubicle = join(home, '.cubicle')
    mkdirSync(cubicle, { recursive: true })
    const stateDir = join(home, 'cua-state')
    const vmm = join(home, 'vmm')
    mkdirSync(stateDir)
    const vmRec = (name: string, status: string) => ({ name, created_at: '2026-12-10T00:00:00+00:00', image_info: { digest: 'sha256:aaa' }, os_type: 'linux', status, bulk: join(vmm, 'qemu', name, 'bulk.img') })
    const vms = [
      ['cubicle-idle-1111', 'stopped'],
      ['cubicle-live-2222', 'running'],
      ['stray-3333', 'stopped'],
    ] as const
    for (const [n, st] of vms) {
      writeFileSync(join(stateDir, `${n}.json`), JSON.stringify(vmRec(n, st)))
      mkdirSync(join(vmm, 'qemu', n), { recursive: true })
      writeFileSync(join(vmm, 'qemu', n, 'disk.qcow2'), 'x'.repeat(5000))
    }
    mkdirSync(join(vmm, 'qemu', 'cubicle-orphan-4444'), { recursive: true })
    mkdirSync(join(vmm, 'qemu', '_golden', 'base1'), { recursive: true })

    const execLog = join(home, 'exec.log')
    const cua = join(home, 'cua')
    writeFileSync(
      cua,
      `#!/bin/bash
case "$*" in
  *"sandbox ls"*) cat <<'J'
${JSON.stringify(vms.map(([n, st]) => ({ id: `local:${n}`, name: n, kind: 'vm', location: 'local', runtime: 'qemu', runtime_type: 'qemu', state: st, size_bytes: 5000 })))}
J
  ;;
  *"sandbox exec"*) echo "$*" >> '${execLog}'; printf 'work/profile-a\\t2\\n' ;;
  *) echo "UNEXPECTED: $*" >> '${execLog}'; exit 9 ;;
esac
`,
    )
    chmodSync(cua, 0o755)

    const L = new Ledger(join(cubicle, 'ledger.db'), join(cubicle, 'ledger.json'))
    const owner = `opencode:${ses('own1')}`
    const mkRow = (id: string, n: string, state: any) =>
      L.insertComputer({ id, name: n.replace(/-\d+$/, ''), owner, backend: 'cua-qemu', cua_id: `local:${n}`, cua_uid: uidOf(vmRec(n, state)), state, image: null, chromium_version: null, profiles: [{ name: 'login-one', path: '/x', sites: ['example.com'], accounts: ['someone@example.com'], last_verified_login: null }], disk_paths: [] })
    mkRow('cmp_idle', 'cubicle-idle-1111', 'stopped')
    mkRow('cmp_live', 'cubicle-live-2222', 'running')
    L.insertComputer({ id: 'cmp_old', name: 'old', owner, backend: 'cua-qemu', cua_id: 'local:cubicle-old-0000', cua_uid: null, state: 'erased', image: null, chromium_version: null, profiles: [], disk_paths: [] })
    L.insertComputer({ id: 'cmp_native', name: 'native', owner, backend: 'qemu', cua_id: 'cubicle-native-5555', cua_uid: null, state: 'stopped', image: null, chromium_version: null, profiles: [], disk_paths: [] })
    L.db.query('UPDATE events SET at = ?').run(new Date(Date.now() - 10 * D).toISOString())
    L.db.query('UPDATE computers SET last_used_at = ?').run(new Date(Date.now() - 10 * D).toISOString())
    L.close()

    const hist = join(home, 'history.db')
    const h = new Database(hist)
    h.exec(`CREATE TABLE session_v2 (id text primary key, parent_id text, title text, time_updated integer, time_archived integer, time_busy integer, time_idle integer);
      CREATE TABLE session_search_document (id INTEGER PRIMARY KEY, source_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL);
      CREATE VIRTUAL TABLE session_search USING fts5(title, summary, user_text, assistant_text, content='', contentless_delete=1, tokenize='porter unicode61 remove_diacritics 2');`)
    h.query('INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, NULL, NULL)').run(ses('own1'), 'owner session', Date.now() - 5 * D)
    h.query('INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, NULL, NULL)').run(ses('talker'), 'talks about a VM', Date.now() - 4 * D)
    h.query('INSERT INTO session_search_document (id, source_id, session_id) VALUES (1, ?, ?)').run(ses('talker'), ses('talker'))
    h.query('INSERT INTO session_search (rowid, title, summary, user_text, assistant_text) VALUES (1, ?, ?, ?, ?)').run('talks', '', 'please use stray-3333 for the test', '')
    h.close()

    const wake = join(home, 'wake.json')
    writeFileSync(wake, '[]')
    const fingerprint = () => {
      const f = (p: string) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : '-')
      return [join(cubicle, 'ledger.db'), join(cubicle, 'ledger.json'), ...vms.map(([n]) => join(stateDir, `${n}.json`)), ...vms.map(([n]) => join(vmm, 'qemu', n, 'disk.qcow2'))].map(f).join('|')
    }
    const before = fingerprint()
    const holds = join(cubicle, 'migration-holds.json')
    const r = Bun.spawnSync(['bun', join(import.meta.dir, '../bin/cubicle.ts'), 'inventory', '--json'], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        CUBICLE_HOME: cubicle,
        CUBICLE_CUA_BIN: cua,
        CUBICLE_CUA_STATE_DIR: stateDir,
        CUBICLE_CUA_VMM_DIR: vmm,
        CUBICLE_LUME_HOME: join(home, 'lume'),
        CUBICLE_HISTORY_DB: hist,
        CUBICLE_WAKE_FILE: wake,
        CUBICLE_PAUSED_FILE: join(home, 'none.json'),
        CUBICLE_SPACE_LEASE_FILE: join(home, 'none.json'),
        E2B_API_KEY: 'unused',
      },
    })
    expect(r.stderr.toString()).toContain('hold list written')
    const inv = JSON.parse(r.stdout.toString())

    expect(fingerprint()).toBe(before)
    expect(readdirSync(cubicle).sort()).toEqual(['ledger.db', 'ledger.db-shm', 'ledger.db-wal', 'ledger.json', 'migration-holds.json'].filter((f) => existsSync(join(cubicle, f))).sort())
    expect(readFileSync(join(cubicle, 'ledger.json'), 'utf8')).not.toMatch(/"verdict"/)

    const by = Object.fromEntries(inv.vms.map((v: any) => [v.name, v]))
    expect(by['cubicle-idle-1111'].verdict).toBe('migratable')
    expect(by['cubicle-idle-1111'].browser_profiles).toMatchObject({ source: 'ledger', names: ['login-one'] })
    expect(by['cubicle-live-2222'].verdict).toBe('busy')
    expect(by['cubicle-live-2222'].browser_profiles).toMatchObject({ source: 'live', names: ['profile-a'] })
    expect(by['stray-3333'].verdict).toBe('unresolved')
    expect(by['stray-3333'].sessions.map((s: any) => s.id)).toEqual([ses('talker')])
    expect(by['cubicle-idle-1111'].size.allocated_bytes).toBeGreaterThan(0)
    expect(inv.ledger_only.map((l: any) => [l.ledger_id, l.verdict])).toEqual([['cmp_old', 'gone']])
    expect(inv.orphan_dirs.map((o: any) => o.name)).toEqual(['cubicle-orphan-4444'])
    expect(JSON.stringify(inv)).not.toMatch(/someone@example\.com|example\.com/)

    const log = readFileSync(execLog, 'utf8')
    expect(log.trim().split('\n')).toHaveLength(1)
    expect(log).toContain('local:cubicle-live-2222')
    expect(log).not.toMatch(/UNEXPECTED|\brm\b|start|stop/)

    const written = JSON.parse(readFileSync(holds, 'utf8'))
    expect(Object.fromEntries(Object.entries<any>(written.holds).map(([k, v]) => [k, v.verdict]))).toEqual({
      'cubicle-idle-1111': 'migratable',
      'cubicle-live-2222': 'busy',
      'stray-3333': 'unresolved',
      'cubicle-orphan-4444': 'unresolved',
    })
    expect(holdFor('cubicle-idle-1111', { file: holds }).held).toBe(false)
    expect(holdFor('cubicle-live-2222', { file: holds }).held).toBe(true)
  })
})

test('thresholds are what the report documents', () => {
  expect(THRESHOLDS).toEqual({ activeMs: H, ownerMs: D, mentionMs: D, activityMs: D })
})
