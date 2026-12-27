/**
 * `cubicle inventory`: for every VM Cua knows about and every Cubicle ledger
 * row, is it safe to migrate, and who uses it? Strictly read-only: it lists,
 * stats and reads, and writes one file (the hold list, src/holds.ts). It never
 * starts, stops, renames or deletes a VM, opens a Cua record for writing or
 * touches a ledger row. Unknown always means unresolved (held), never delete.
 */
import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { vmPids } from './bouncer'
import { ledgerDbPath } from './paths'
import { fileSignals, rawLeases, remindersPath, sessionOf, type RawLease, type SessionSignals } from './signals'
import { HOLD_FILE_VERSION, holdsPath, type HoldFile, type Verdict } from './holds'
import { CuaTransport, bare, run, sandboxRecord, text } from './backend/cua'

// ---- shapes ---------------------------------------------------------------

export type CuaSandbox = {
  id: string
  name: string
  kind: string
  runtime: string
  location: string
  state: string
  size_bytes: number | null
}

export type LedgerRow = {
  id: string
  name: string
  owner: string
  backend: string
  cua_id: string | null
  cua_uid: string | null
  state: string
  created_at: string
  last_used_at: string | null
  profiles: string[]
  adopted: boolean
}
export type LedgerSnapshot = {
  computers: LedgerRow[]
  claims: { computer_id: string; holder: string; since: number; expires_at: number }[]
  leases: { computer_id: string; holder: string; expires_at: number }[]
  /** Latest event time (epoch ms) per computer id. */
  lastEvent: Record<string, number>
  backups: Record<string, number>
}

export type HistorySession = { id: string; title: string | null; updated: number; archived: boolean; /** A turn is in progress (busy more recently than idle). */ working?: boolean }
export interface HistoryReader {
  /** Sessions whose text mentions every word of the phrase, newest first. */
  mentions(phrase: string): HistorySession[]
  info(id: string): HistorySession | null
  /** The session and its parents, so the running inventory never counts itself. */
  lineage(id: string): string[]
}

export type Reminder = { id: string; session: string; due: string; text: string; status: string }
export type ProfileDir = { path: string; profiles: number }

export interface Sources {
  now: number
  cuaList(): Promise<CuaSandbox[]>
  record(name: string): any | null
  /** The VM's own directories on this Mac (a Lume VM has its Cua state and its disk bundle apart). */
  vmDirs(name: string, record: any | null, sb: CuaSandbox): string[]
  disk(dir: string): { logical: number; allocated: number } | null
  pids(dir: string): number[]
  ledger(): LedgerSnapshot | null
  rawLeases(cuaId: string, at: number): RawLease[]
  signals: SessionSignals
  reminders: Reminder[] | null
  history: HistoryReader | null
  /** Browser user-data directories inside a RUNNING VM, by name; never called for a stopped VM. */
  liveProfiles(name: string): Promise<ProfileDir[]>
  /** VM directories on disk that Cua does not list, and shared base images. */
  vmmExtras(known: Set<string>): { orphans: { name: string; dir: string }[]; golden: { dir: string }[] }
  excludeSessions: string[]
}

export type Thresholds = {
  /** A session updated this recently is working right now. */
  activeMs: number
  /** An owner session still open and updated this recently may come back to the VM. Older and idle, with no pending wake-up and not paused, counts as finished. */
  ownerMs: number
  /** A non-owner session that mentions the VM and was updated this recently might be using it. */
  mentionMs: number
  /** Last Cubicle activity this recently counts as in use. */
  activityMs: number
}
export const THRESHOLDS: Thresholds = { activeMs: 60 * 60_000, ownerMs: 24 * 3_600_000, mentionMs: 24 * 3_600_000, activityMs: 24 * 3_600_000 }

export type SessionRef = {
  id: string
  title: string | null
  updated_at: string | null
  /** active: updated within the hour; open: not archived; finished: archived; unknown: not in history. */
  state: 'active' | 'open' | 'finished' | 'unknown'
  via: string[]
  paused: boolean
  pending_wakes: string[]
}

export type VmEntry = {
  name: string
  handle: string
  /** name|created_at|image digest: immutable for this exact VM. */
  id: string
  uid: string | null
  kind: string
  runtime: string
  os: string | null
  state: string
  size: { logical_bytes: number | null; allocated_bytes: number | null; cua_reported_bytes: number | null; dirs: string[] }
  ledger: null | {
    id: string
    name: string
    owner: string
    state: string
    backend: string
    adopted: boolean
    shared: boolean
    last_used_at: string | null
    profile_names: string[]
    backups: number
    identity_matches: boolean | null
  }
  claim: null | { holder: string; until: string }
  leases: { holder: string; until: string; source: string }[]
  last_activity: string | null
  host_processes: number
  sessions: SessionRef[]
  sessions_total: number
  pending_wakes: { id: string; session: string; due: string }[]
  browser_profiles: { source: 'live' | 'ledger' | 'unknown'; names: string[]; dirs: ProfileDir[]; note?: string }
  verdict: Verdict
  reasons: string[]
}

export type LedgerOnly = { ledger_id: string; name: string; cua_id: string | null; state: string; owner: string; verdict: Verdict | 'gone'; reasons: string[] }
export type OrphanDir = { name: string; dir: string; logical_bytes: number | null; allocated_bytes: number | null; verdict: 'unresolved'; reasons: string[] }

export type Inventory = {
  generated_at: string
  generated_at_ms: number
  sources: Record<string, string>
  summary: Record<Verdict, number> & { gone: number; total_vms: number }
  totals: { logical_bytes: number; allocated_bytes: number; migratable_allocated_bytes: number }
  vms: VmEntry[]
  ledger_only: LedgerOnly[]
  orphan_dirs: OrphanDir[]
  shared_base_images: { count: number; allocated_bytes: number }
}

// ---- helpers --------------------------------------------------------------

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null)
const ago = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60_000))
  return m < 90 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`
}
export const MACS = new Set(['mac-for-desktop-testing', 'office-marketplace'])

/** FTS phrase for a name: its alphanumeric words, or null when too short to be specific. */
export function phraseOf(name: string): string | null {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  return words.join('').length >= 6 ? words.join(' ') : null
}

export function diskUsageOf(dir: string): { logical: number; allocated: number } | null {
  if (!existsSync(dir)) return null
  let logical = 0
  let allocated = 0
  let seen = 0
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (++seen > 200_000) return
      const p = join(d, e.name)
      try {
        const st = lstatSync(p)
        if (st.isDirectory()) walk(p)
        else {
          logical += st.size
          allocated += st.blocks * 512
        }
      } catch {}
    }
  }
  try {
    walk(dir)
  } catch {
    return null
  }
  return { logical, allocated }
}

// ---- live sources ---------------------------------------------------------

const cuaBin = () => {
  if (process.env.CUBICLE_CUA_BIN) return process.env.CUBICLE_CUA_BIN
  return Bun.which('cua') ?? '/Applications/Cua Spaces.app/Contents/MacOS/cua'
}

export async function cuaListLive(): Promise<CuaSandbox[]> {
  const r = await run(['--json', 'sandbox', 'ls'], { timeoutMs: 60_000 })
  if (r.code !== 0) throw new Error(`cua sandbox ls failed (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}`)
  const j = JSON.parse(text(r))
  const arr = Array.isArray(j) ? j : (j?.sandboxes ?? [])
  return arr.map((s: any) => ({
    id: String(s.id ?? ''),
    name: String(s.name ?? ''),
    kind: String(s.kind ?? ''),
    runtime: String(s.runtime ?? s.runtime_type ?? ''),
    location: String(s.location ?? ''),
    state: String(s.state ?? s.status ?? 'unknown'),
    size_bytes: typeof s.size_bytes === 'number' ? s.size_bytes : null,
  }))
}

export const vmmRoot = () => process.env.CUBICLE_CUA_VMM_DIR ?? `${process.env.HOME}/.cua/vmm`

function vmDirsLive(name: string, rec: any | null): string[] {
  if (rec?.bulk) return [dirname(rec.bulk)]
  return [join(vmmRoot(), 'qemu', name), join(vmmRoot(), 'lume', name), join(process.env.CUBICLE_LUME_HOME ?? `${process.env.HOME}/.lume`, name)].filter((d) => existsSync(d))
}

/** The ledger, opened read-only. Null when it cannot be read: callers then hold everything. */
export function readLedgerSnapshot(path = ledgerDbPath()): LedgerSnapshot | null {
  if (!existsSync(path)) return null
  let db: Database | undefined
  try {
    db = new Database(path, { readonly: true })
    const all = (sql: string) => {
      try {
        return db!.query(sql).all() as any[]
      } catch {
        return []
      }
    }
    const computers = all('SELECT * FROM computers ORDER BY created_at').map(
      (r): LedgerRow => ({
        id: r.id,
        name: r.name,
        owner: r.owner,
        backend: r.backend,
        cua_id: r.cua_id ?? null,
        cua_uid: r.cua_uid ?? null,
        state: r.state,
        created_at: r.created_at,
        last_used_at: r.last_used_at ?? null,
        profiles: (() => {
          try {
            return (JSON.parse(r.profiles) as any[]).map((p) => String(p?.name ?? '')).filter(Boolean)
          } catch {
            return []
          }
        })(),
        adopted: !!r.adopted,
      }),
    )
    const lastEvent: Record<string, number> = {}
    for (const r of all('SELECT computer_id, MAX(at) AS at FROM events WHERE computer_id IS NOT NULL GROUP BY computer_id')) {
      const t = Date.parse(r.at)
      if (Number.isFinite(t)) lastEvent[r.computer_id] = t
    }
    const backups: Record<string, number> = {}
    for (const r of all('SELECT computer_id, COUNT(*) AS n FROM backups GROUP BY computer_id')) backups[r.computer_id] = r.n
    return { computers, claims: all('SELECT * FROM claims'), leases: all('SELECT * FROM leases'), lastEvent, backups }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

export const historyDbPath = () =>
  process.env.CUBICLE_HISTORY_DB ?? `${homedir()}/.local/share/opencode-v2/data/opencode/history-v1.db`

/** OpenCode's session history (FTS index), opened read-only like ~/.claude/scripts/chat-search.py. */
export function openHistory(path = historyDbPath()): HistoryReader | null {
  if (!existsSync(path)) return null
  let db: Database
  try {
    db = new Database(path, { readonly: true })
    db.query('SELECT 1 FROM session_v2 LIMIT 1').get()
  } catch {
    return null
  }
  const toSession = (r: any): HistorySession => ({
    id: r.id,
    title: r.title ?? null,
    updated: Number(r.updated),
    archived: !!r.archived,
    working: r.busy != null && (r.idle == null || Number(r.busy) > Number(r.idle)),
  })
  return {
    mentions(phrase) {
      const q = '"' + phrase.replace(/"/g, '""') + '"'
      try {
        return (
          db
            .query(
              `SELECT d.session_id AS id, v.title AS title, v.time_updated AS updated, v.time_archived AS archived, v.time_busy AS busy, v.time_idle AS idle
               FROM session_search JOIN session_search_document d ON d.id = session_search.rowid
               JOIN session_v2 v ON v.id = d.session_id
               WHERE session_search MATCH ? GROUP BY d.session_id ORDER BY v.time_updated DESC LIMIT 300`,
            )
            .all(q) as any[]
        ).map(toSession)
      } catch (e) {
        throw new Error(`session history search failed: ${String((e as any)?.message ?? e).slice(0, 120)}`)
      }
    },
    info(id) {
      const r = db.query('SELECT id, title, time_updated AS updated, time_archived AS archived, time_busy AS busy, time_idle AS idle FROM session_v2 WHERE id = ?').get(id)
      return r ? toSession(r) : null
    },
    lineage(id) {
      const out: string[] = []
      let cur: string | null = id
      for (let i = 0; cur && i < 32 && !out.includes(cur); i++) {
        out.push(cur)
        cur = ((db.query('SELECT parent_id FROM session_v2 WHERE id = ?').get(cur) as any)?.parent_id as string | null) ?? null
      }
      return out
    },
  }
}

function readReminders(file = remindersPath()): Reminder[] | null {
  try {
    if (!existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(raw)) return null
    return raw.map((r) => ({ id: String(r.id ?? ''), session: String(r.session ?? ''), due: String(r.due ?? ''), text: String(r.text ?? ''), status: String(r.status ?? '') }))
  } catch {
    return null
  }
}

/** Names only: where a Local State file sits (a Chromium user-data directory) and how many profiles it holds. Reads no cookie or page data. */
const PROFILE_SCAN = String.raw`cd "$HOME" 2>/dev/null && find . -maxdepth 4 \( -name .cache -o -name node_modules -o -name snap \) -prune -o -name 'Local State' -type f -print 2>/dev/null | while IFS= read -r f; do d=$(dirname "$f"); n=$(find "$d" -maxdepth 1 -type d \( -name Default -o -name 'Profile *' \) 2>/dev/null | wc -l | tr -d ' '); printf '%s\t%s\n' "$d" "$n"; done; true`

export function parseProfileScan(out: string): ProfileDir[] {
  const dirs: ProfileDir[] = []
  for (const line of out.split('\n')) {
    const [p, n] = line.split('\t')
    if (p && /^\d+$/.test(n ?? '')) dirs.push({ path: p.replace(/^\.\//, ''), profiles: Number(n) })
  }
  return dirs.sort((a, b) => a.path.localeCompare(b.path))
}

export function liveSources(env = process.env): Sources {
  const signals = fileSignals()
  const exclude = (() => {
    const id = env.OPENCODE_SESSION_ID
    if (!id) return []
    try {
      return openHistory()?.lineage(id) ?? [id]
    } catch {
      return [id]
    }
  })()
  return {
    now: Date.now(),
    cuaList: cuaListLive,
    record: (n) => sandboxRecord(n),
    vmDirs: (n, rec) => vmDirsLive(n, rec),
    disk: diskUsageOf,
    pids: (d) => {
      try {
        return vmPids(d)
      } catch {
        return []
      }
    },
    ledger: () => readLedgerSnapshot(),
    rawLeases: (id, at) => rawLeases(id, at),
    signals,
    reminders: readReminders(),
    history: openHistory(),
    liveProfiles: async (name) => {
      const out = await new CuaTransport(name).sh(PROFILE_SCAN, 20_000)
      if (/^ERR /.test(out)) throw new Error(out)
      return parseProfileScan(out)
    },
    vmmExtras: (known) => {
      const orphans: { name: string; dir: string }[] = []
      const golden: { dir: string }[] = []
      for (const kind of ['qemu', 'lume']) {
        const root = join(vmmRoot(), kind)
        if (!existsSync(root)) continue
        for (const e of readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory()) continue
          if (e.name === '_golden') {
            for (const g of readdirSync(join(root, e.name), { withFileTypes: true })) if (g.isDirectory()) golden.push({ dir: join(root, e.name, g.name) })
          } else if (!e.name.startsWith('_') && e.name !== 'owned' && !known.has(e.name)) orphans.push({ name: e.name, dir: join(root, e.name) })
        }
      }
      return { orphans, golden }
    },
    excludeSessions: exclude,
  }
}

// ---- the analysis ---------------------------------------------------------

export async function buildInventory(src: Sources, th: Thresholds = THRESHOLDS): Promise<Inventory> {
  const now = src.now
  const sourceStatus: Record<string, string> = {}
  let sandboxes: CuaSandbox[] | null = null
  try {
    sandboxes = await src.cuaList()
    sourceStatus.cua = `ok (${sandboxes.length} sandboxes)`
  } catch (e: any) {
    sourceStatus.cua = `unavailable: ${String(e?.message ?? e).slice(0, 160)}`
  }
  const ledger = src.ledger()
  sourceStatus.ledger = ledger ? `ok (${ledger.computers.length} rows)` : 'unreadable'
  sourceStatus.history = src.history ? 'ok' : 'unreadable'
  sourceStatus.reminders = src.reminders ? `ok (${src.reminders.filter((r) => r.status === 'pending').length} pending)` : 'unreadable'

  const excluded = new Set(src.excludeSessions)
  const rowsByCua = new Map<string, LedgerRow[]>()
  for (const r of ledger?.computers ?? []) {
    if (!r.cua_id) continue
    const k = bare(r.cua_id)
    rowsByCua.set(k, [...(rowsByCua.get(k) ?? []), r])
  }

  const vms: VmEntry[] = []
  const known = new Set<string>()
  for (const sb of sandboxes ?? []) {
    const name = sb.location === 'direct' ? sb.name : bare(sb.id)
    known.add(name)
    vms.push(await analyseVm(sb, name))
  }

  async function analyseVm(sb: CuaSandbox, name: string): Promise<VmEntry> {
    const reasons: string[] = []
    const protect: string[] = []
    const busy: string[] = []
    const direct = sb.location === 'direct'
    const rec = direct ? null : src.record(name)
    const uid = rec?.created_at ? `${rec.created_at}|${rec.image_info?.digest ?? ''}` : null
    const os = rec?.os_type ?? rec?.image?.os_type ?? null
    const dirs = direct ? [] : src.vmDirs(name, rec, sb)
    const usages = dirs.map((d) => src.disk(d)).filter((u): u is { logical: number; allocated: number } => !!u)
    const usage = usages.length ? { logical: usages.reduce((n, u) => n + u.logical, 0), allocated: usages.reduce((n, u) => n + u.allocated, 0) } : null
    const rows = rowsByCua.get(name) ?? []
    const live = rows.filter((r) => r.state !== 'erased')
    const row = live.sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null
    const shared = row?.owner === 'shared'

    // ledger facts
    const claimRow = row ? ledger!.claims.find((c) => c.computer_id === row.id) : undefined
    const claimLive = claimRow && claimRow.expires_at > now ? claimRow : undefined
    const leaseRows = row ? ledger!.leases.filter((l) => l.computer_id === row.id && l.expires_at > now) : []
    const raw = direct ? [] : src.rawLeases(sb.id, now)
    const leases = [
      ...leaseRows.map((l) => ({ holder: l.holder, until: iso(l.expires_at)!, source: 'ledger lease' })),
      ...raw.map((l) => ({ holder: `opencode:${l.session}`, until: iso(l.until)!, source: 'raw cua lease (space-lease)' })),
    ]
    const lastActivity = Math.max(
      row ? Date.parse(row.last_used_at ?? '') || 0 : 0,
      row ? (ledger!.lastEvent[row.id] ?? 0) : 0,
      claimRow?.since ?? 0,
    )
    const pids = [...new Set(dirs.flatMap((d) => src.pids(d)))]

    // identity of the VM
    const identityMatches = row?.cua_uid && uid ? row.cua_uid === uid : null

    // protected
    if (direct) protect.push('not a VM: a direct connection to a host service; nothing to migrate or delete')
    if (row?.adopted) protect.push('adopted into Cubicle with cubicle adopt (protected from erase and recreate)')
    if (shared) protect.push('shared computer: every agent can claim it')
    if (MACS.has(name) || os === 'macos' || sb.runtime === 'lume') protect.push('a macOS VM (both Macs stay durable exceptions; Cubicle never deletes one)')

    // busy
    if (sb.state === 'running' || sb.state === 'ready') busy.push('running now')
    if (row && (row.state === 'running' || row.state === 'creating')) busy.push(`the ledger says it is ${row.state}`)
    if (pids.length) busy.push(`${pids.length} live host process(es) hold its disk (${pids.join(', ')})`)
    if (claimLive) busy.push(`claimed by ${claimLive.holder} until ${iso(claimLive.expires_at)}`)
    for (const l of leases) busy.push(`${l.source} held by ${l.holder} until ${l.until}`)

    // sessions
    const refs = new Map<string, SessionRef>()
    const addRef = (id: string, via: string) => {
      let r = refs.get(id)
      if (!r) {
        const info = src.history?.info(id) ?? null
        r = {
          id,
          title: info?.title ?? null,
          updated_at: iso(info?.updated),
          state: !info ? 'unknown' : info.archived ? 'finished' : info.working || now - info.updated <= th.activeMs ? 'active' : 'open',
          via: [],
          paused: src.signals.paused(id),
          pending_wakes: [],
        }
        refs.set(id, r)
      }
      if (!r.via.includes(via)) r.via.push(via)
      return r
    }
    const strong = new Set<string>() // sessions that own or hold it
    const addHolder = (agent: string | null | undefined, via: string) => {
      const s = sessionOf(agent)
      if (s) {
        addRef(s, via)
        strong.add(s)
      }
    }
    if (row) addHolder(row.owner, 'owner')
    if (claimRow) addHolder(claimRow.holder, 'claim holder')
    for (const l of leaseRows) addHolder(l.holder, 'lease holder')
    for (const l of raw) addHolder(`opencode:${l.session}`, 'raw cua lease')

    const terms = [phraseOf(name) && ['cua name', phraseOf(name)!], row && phraseOf(row.name) && phraseOf(row.name) !== phraseOf(name) ? ['ledger name', phraseOf(row.name)!] : null].filter(Boolean) as [string, string][]
    let historyOk = !!src.history
    if (!direct && src.history) {
      for (const [via, phrase] of terms) {
        try {
          for (const h of src.history.mentions(phrase)) if (!excluded.has(h.id)) addRef(h.id, `mentions ${via}`)
        } catch (e: any) {
          historyOk = false
          reasons.push(String(e?.message ?? e))
        }
      }
    }
    if (!src.history && !direct) reasons.push('OpenCode session history is unreadable, so who uses it is unknown')

    // pending wake-ups: by a referencing session, or a reminder text that names it
    const wakes: { id: string; session: string; due: string }[] = []
    const needles = [name, row?.name].filter((x): x is string => !!x && x.length >= 8).map((x) => x.toLowerCase())
    for (const r of src.reminders ?? []) {
      if (r.status !== 'pending') continue
      const byRef = refs.has(r.session) && !excluded.has(r.session)
      const byText = needles.some((n) => r.text.toLowerCase().includes(n))
      if (!byRef && !byText) continue
      wakes.push({ id: r.id, session: r.session, due: r.due })
      if (byText && !byRef) addRef(r.session, 'wake-up text')
      refs.get(r.session)?.pending_wakes.push(r.id)
    }
    if (!src.reminders) reasons.push('wake-later reminders are unreadable, so pending wake-ups are unknown')

    // reasons that hold it as unresolved
    if (!direct) {
      if (!row) reasons.push(rows.length ? `its only ledger row (${rows[0]!.name}) says ${rows[0]!.state}, but Cua still has the VM` : 'no Cubicle ledger row: Cubicle did not create or adopt it, so it is not provably Cubicle-owned')
      else {
        if (row.owner === 'unassigned') reasons.push('its ledger owner is "unassigned": no agent can vouch for it')
        if (row.state === 'unavailable') reasons.push('the ledger marks it unavailable')
        if (!['stopped', 'running', 'creating'].includes(row.state)) reasons.push(`unexpected ledger state "${row.state}"`)
        if (live.length > 1) reasons.push(`${live.length} ledger rows point at this VM`)
        if (identityMatches === false) reasons.push('the ledger row names a different VM instance (created_at or image digest differ): the name was reused')
        if (identityMatches === null && !row.adopted) reasons.push('the ledger row or Cua record has no VM identity to compare')
        if (row.state === 'stopped' && sb.state !== 'stopped') reasons.push(`the ledger says stopped but Cua says ${sb.state}`)
        if (lastActivity && now - lastActivity < th.activityMs) reasons.push(`last Cubicle activity was ${ago(now - lastActivity)} ago`)
        if (!lastActivity) reasons.push('no recorded Cubicle activity')
      }
      if (sb.state !== 'stopped' && !busy.length && !protect.length) reasons.push(`Cua reports state "${sb.state}"`)
      if (!dirs.length && sb.kind === 'vm') reasons.push('its directory on this Mac was not found, so its disk is unmeasured')
    }
    for (const r of refs.values()) {
      const label = `${r.id} "${(r.title ?? 'untitled').slice(0, 60)}"`
      const age = r.updated_at ? ago(now - Date.parse(r.updated_at)) : null
      const owns = strong.has(r.id)
      if (r.state === 'active' && owns) busy.push(`its session ${label} is active (updated ${age} ago)`)
      else if (r.state === 'active' && !excluded.has(r.id)) reasons.push(`session ${label} mentions it and is active (updated ${age} ago)`)
      else if (r.state === 'open' && owns && now - Date.parse(r.updated_at!) < th.ownerMs) reasons.push(`its session ${label} is still open (updated ${age} ago)`)
      else if (r.state === 'open' && !owns && now - Date.parse(r.updated_at!) < th.mentionMs) reasons.push(`session ${label} mentions it and is open (updated ${age} ago)`)
      else if (r.state === 'unknown' && owns) reasons.push(`its session ${r.id} is not in the OpenCode history`)
      if (r.paused && (owns || r.via.some((v) => v === 'mentions cua name'))) reasons.push(`session ${label} is paused in BetterAgentView and may resume`)
    }
    for (const w of wakes) reasons.push(`pending wake-up ${w.id} (session ${w.session}) due ${w.due}`)

    // browser profiles: only a running VM is looked into; a stopped one is never started
    let browser: VmEntry['browser_profiles'] = { source: 'unknown', names: row?.profiles ?? [], dirs: [], note: 'VM not running, so not looked into; profile names are from the ledger' }
    if (row && !(sb.state === 'running' || sb.state === 'ready')) browser = { source: 'ledger', names: row.profiles, dirs: [] }
    if (!direct && (sb.state === 'running' || sb.state === 'ready') && sb.kind === 'vm' && os !== 'macos') {
      try {
        const dirs = await src.liveProfiles(name)
        browser = { source: 'live', names: dirs.map((d) => basename(d.path)), dirs }
      } catch (e: any) {
        browser = { source: 'unknown', names: row?.profiles ?? [], dirs: [], note: `live scan failed: ${String(e?.message ?? e).slice(0, 100)}` }
      }
    }

    let verdict: Verdict
    let why: string[]
    if (protect.length) (verdict = 'protected'), (why = protect)
    else if (busy.length) (verdict = 'busy'), (why = busy)
    else if (reasons.length) (verdict = 'unresolved'), (why = reasons)
    else (verdict = 'migratable'), (why = ['Cubicle-owned, stopped, no live references'])

    const refList = [...refs.values()].sort((a, b) => Date.parse(b.updated_at ?? '') - Date.parse(a.updated_at ?? ''))
    return {
      name,
      handle: sb.id,
      id: `${name}|${uid ?? 'unknown'}`,
      uid,
      kind: sb.kind || (direct ? 'direct' : ''),
      runtime: sb.runtime,
      os,
      state: sb.state,
      size: { logical_bytes: usage?.logical ?? null, allocated_bytes: usage?.allocated ?? null, cua_reported_bytes: sb.size_bytes, dirs },
      ledger: row
        ? {
            id: row.id,
            name: row.name,
            owner: row.owner,
            state: row.state,
            backend: row.backend,
            adopted: row.adopted,
            shared,
            last_used_at: row.last_used_at,
            profile_names: row.profiles,
            backups: ledger!.backups[row.id] ?? 0,
            identity_matches: identityMatches,
          }
        : null,
      claim: claimLive ? { holder: claimLive.holder, until: iso(claimLive.expires_at)! } : null,
      leases,
      last_activity: iso(lastActivity),
      host_processes: pids.length,
      sessions: refList.slice(0, 8),
      sessions_total: refList.length,
      pending_wakes: wakes,
      browser_profiles: browser,
      verdict,
      reasons: [...new Set(why)],
    }
  }

  // ledger rows with no Cua VM behind them
  const ledgerOnly: LedgerOnly[] = []
  for (const r of ledger?.computers ?? []) {
    if (r.backend === 'qemu') continue // never a Cua VM, so its absence there says nothing
    const k = r.cua_id ? bare(r.cua_id) : null
    if (k && known.has(k)) continue
    if (r.state === 'erased' || r.state === 'archived') {
      ledgerOnly.push({ ledger_id: r.id, name: r.name, cua_id: r.cua_id, state: r.state, owner: r.owner, verdict: 'gone', reasons: [`${r.state}: no VM exists; nothing to migrate or delete`] })
    } else {
      const why = sandboxes
        ? [`ledger state "${r.state}" but Cua has no VM ${k ?? '(no cua id)'}: the VM may have been lost or never created`]
        : ['Cua could not be listed, so whether its VM exists is unknown']
      ledgerOnly.push({ ledger_id: r.id, name: r.name, cua_id: r.cua_id, state: r.state, owner: r.owner, verdict: 'unresolved', reasons: why })
    }
  }

  const extras = sandboxes ? src.vmmExtras(known) : { orphans: [], golden: [] }
  const orphanDirs: OrphanDir[] = extras.orphans.map((o) => {
    const u = src.disk(o.dir)
    return { name: o.name, dir: o.dir, logical_bytes: u?.logical ?? null, allocated_bytes: u?.allocated ?? null, verdict: 'unresolved', reasons: ['a VM directory Cua does not list: unknown owner and contents'] }
  })
  const golden = extras.golden.reduce((n, g) => n + (src.disk(g.dir)?.allocated ?? 0), 0)

  // Cua unreadable: nothing can be vouched for.
  if (!sandboxes) for (const l of ledgerOnly) if (l.verdict === 'gone') l.reasons.push('(Cua unreadable; ledger state only)')

  const summary = { protected: 0, busy: 0, migratable: 0, unresolved: 0, gone: 0, total_vms: vms.length }
  for (const v of vms) summary[v.verdict]++
  for (const l of ledgerOnly) if (l.verdict === 'gone') summary.gone++
  else summary[l.verdict]++
  summary.unresolved += orphanDirs.length
  const sum = (f: (v: VmEntry) => number | null) => vms.reduce((n, v) => n + (f(v) ?? 0), 0)
  return {
    generated_at: new Date(now).toISOString(),
    generated_at_ms: now,
    sources: sourceStatus,
    summary,
    totals: {
      logical_bytes: sum((v) => v.size.logical_bytes),
      allocated_bytes: sum((v) => v.size.allocated_bytes),
      migratable_allocated_bytes: vms.filter((v) => v.verdict === 'migratable').reduce((n, v) => n + (v.size.allocated_bytes ?? 0), 0),
    },
    vms,
    ledger_only: ledgerOnly,
    orphan_dirs: orphanDirs,
    shared_base_images: { count: extras.golden.length, allocated_bytes: golden },
  }
}

// ---- hold file ------------------------------------------------------------

/** What later steps consult. Unknown or unreadable inputs mean there is no migratable entry at all. */
export function holdFileOf(inv: Inventory): HoldFile {
  const holds: HoldFile['holds'] = {}
  const trusted = inv.sources.cua?.startsWith('ok') && inv.sources.ledger?.startsWith('ok') && inv.sources.history === 'ok' && inv.sources.reminders?.startsWith('ok')
  for (const v of inv.vms) {
    // a source we could not read must never produce "migratable"
    const verdict: Verdict = v.verdict === 'migratable' && !trusted ? 'unresolved' : v.verdict
    holds[v.name] = { id: v.id, uid: v.uid, verdict, reasons: verdict === v.verdict ? v.reasons : ['an input to the inventory was unreadable'] }
  }
  for (const l of inv.ledger_only) if (l.verdict !== 'gone' && l.cua_id) holds[bare(l.cua_id)] = { id: `${bare(l.cua_id)}|ledger-only`, uid: null, verdict: 'unresolved', reasons: l.reasons }
  for (const o of inv.orphan_dirs) holds[o.name] ??= { id: `${o.name}|orphan-dir`, uid: null, verdict: 'unresolved', reasons: o.reasons }
  return { version: HOLD_FILE_VERSION, generated_at: inv.generated_at, generated_at_ms: inv.generated_at_ms, holds }
}

/** Atomically replace the hold file. The only write the inventory makes. */
export function writeHoldFile(inv: Inventory, file = holdsPath()) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(holdFileOf(inv), null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
  return file
}

// ---- text and markdown ----------------------------------------------------

export const gb = (n: number | null) => (n == null ? '?' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${(n / 1e6).toFixed(0)} MB`)

const unresolvedExtra = (inv: Inventory) =>
  `incl. ${inv.ledger_only.filter((l) => l.verdict === 'unresolved').length} ledger rows without a VM and ${inv.orphan_dirs.length} VM directories Cua does not list`

export function formatText(inv: Inventory): string {
  const s = inv.summary
  const lines = [
    `Cubicle migration inventory ${inv.generated_at}`,
    `${s.total_vms} Cua sandboxes: ${s.protected} protected, ${s.busy} busy, ${s.migratable} migratable, ${s.unresolved} unresolved (${unresolvedExtra(inv)}); ${s.gone} ledger rows already gone`,
    `disk: ${gb(inv.totals.allocated_bytes)} allocated (${gb(inv.totals.logical_bytes)} logical); ${gb(inv.totals.migratable_allocated_bytes)} in migratable VMs; ${inv.shared_base_images.count} shared base images ${gb(inv.shared_base_images.allocated_bytes)}`,
    `sources: ${Object.entries(inv.sources).map(([k, v]) => `${k} ${v}`).join('; ')}`,
    '',
  ]
  for (const verdict of ['migratable', 'unresolved', 'busy', 'protected'] as Verdict[]) {
    const group = inv.vms.filter((v) => v.verdict === verdict)
    if (!group.length) continue
    lines.push(`${verdict.toUpperCase()} (${group.length})`)
    for (const v of group) {
      lines.push(`  ${v.name}  ${v.kind}/${v.runtime}  ${v.state}  ${gb(v.size.allocated_bytes ?? v.size.cua_reported_bytes)}  owner=${v.ledger?.owner ?? '-'}  sessions=${v.sessions_total}`)
      for (const r of v.reasons.slice(0, 6)) lines.push(`      - ${r}`)
      if (v.reasons.length > 6) lines.push(`      - ... ${v.reasons.length - 6} more`)
    }
    lines.push('')
  }
  const rows = inv.ledger_only.filter((l) => l.verdict !== 'gone')
  if (rows.length) {
    lines.push(`LEDGER ROWS WITHOUT A CUA VM (${rows.length})`)
    for (const l of rows) lines.push(`  ${l.name}  ${l.state}  ${l.cua_id ?? '-'}  - ${l.reasons[0]}`)
    lines.push('')
  }
  if (inv.orphan_dirs.length) {
    lines.push(`VM DIRECTORIES CUA DOES NOT LIST (${inv.orphan_dirs.length})`)
    for (const o of inv.orphan_dirs) lines.push(`  ${o.name}  ${gb(o.allocated_bytes)}`)
    lines.push('')
  }
  return lines.join('\n')
}

export function formatMarkdown(inv: Inventory): string {
  const s = inv.summary
  const out: string[] = [
    '# Cubicle migration inventory',
    '',
    `Generated ${inv.generated_at}. Read-only: nothing was started, stopped, renamed or deleted.`,
    '',
    `**${s.total_vms} Cua sandboxes:** ${s.protected} protected, ${s.busy} busy, ${s.migratable} migratable, ${s.unresolved} unresolved (${unresolvedExtra(inv)}). ${s.gone} ledger rows are already erased or archived (nothing on disk).`,
    '',
    `Disk: ${gb(inv.totals.allocated_bytes)} allocated, ${gb(inv.totals.logical_bytes)} logical; ${gb(inv.totals.migratable_allocated_bytes)} sits in migratable VMs. ${inv.shared_base_images.count} shared base images use ${gb(inv.shared_base_images.allocated_bytes)} more.`,
    '',
    'Sources: ' + Object.entries(inv.sources).map(([k, v]) => `${k} ${v}`).join('; ') + '.',
    '',
    'Verdicts: **protected** = adopted, shared or a Mac, never touched. **busy** = in use right now. **migratable** = Cubicle-owned, stopped, no live references; safe to migrate (this is not permission to delete). **unresolved** = held, with the reasons listed; unknown means hold.',
    '',
    '| VM | verdict | state | allocated | owner | sessions | profiles |',
    '|---|---|---|---|---|---|---|',
  ]
  for (const v of inv.vms) {
    const prof = v.browser_profiles.source === 'live' ? `${v.browser_profiles.dirs.length} dir(s), live` : v.browser_profiles.names.length ? `${v.browser_profiles.names.length} (ledger)` : '-'
    out.push(`| ${v.name} | ${v.verdict} | ${v.state} | ${gb(v.size.allocated_bytes ?? v.size.cua_reported_bytes)} | ${(v.ledger?.owner ?? '-').slice(0, 28)} | ${v.sessions_total} | ${prof} |`)
  }
  for (const verdict of ['migratable', 'unresolved', 'busy', 'protected'] as Verdict[]) {
    const group = inv.vms.filter((v) => v.verdict === verdict)
    if (!group.length) continue
    out.push('', `## ${verdict[0]!.toUpperCase()}${verdict.slice(1)} (${group.length})`)
    for (const v of group) {
      out.push('', `### ${v.name}`)
      out.push(`- id: \`${v.id}\`; ${v.kind}/${v.runtime}${v.os ? ` ${v.os}` : ''}; ${v.state}; disk ${gb(v.size.allocated_bytes)} allocated / ${gb(v.size.logical_bytes)} logical`)
      if (v.ledger) out.push(`- ledger: ${v.ledger.name} (${v.ledger.id}), owner ${v.ledger.owner}, state ${v.ledger.state}${v.ledger.adopted ? ', adopted' : ''}${v.ledger.shared ? ', shared' : ''}, ${v.ledger.backups} backups, last used ${v.ledger.last_used_at ?? 'never'}`)
      else out.push('- ledger: no row')
      if (v.claim) out.push(`- claim: ${v.claim.holder} until ${v.claim.until}`)
      for (const l of v.leases) out.push(`- lease: ${l.source}, ${l.holder} until ${l.until}`)
      if (v.last_activity) out.push(`- last Cubicle activity: ${v.last_activity}`)
      if (v.browser_profiles.names.length || v.browser_profiles.dirs.length) out.push(`- browser profiles (${v.browser_profiles.source}): ${v.browser_profiles.dirs.length ? v.browser_profiles.dirs.map((d) => `${d.path} (${d.profiles})`).join(', ') : v.browser_profiles.names.join(', ')}`)
      else if (v.browser_profiles.note) out.push(`- browser profiles: ${v.browser_profiles.note}`)
      if (v.sessions.length) {
        out.push(`- sessions (${v.sessions_total}; newest ${v.sessions.length}):`)
        for (const r of v.sessions) out.push(`  - ${r.id} "${(r.title ?? 'untitled').slice(0, 70)}" ${r.state}, updated ${r.updated_at ?? '?'}, via ${r.via.join(', ')}${r.paused ? ', paused' : ''}${r.pending_wakes.length ? `, wake ${r.pending_wakes.join(',')}` : ''}`)
      }
      for (const r of v.reasons) out.push(`- ${verdict === 'migratable' ? 'why' : 'reason'}: ${r}`)
    }
  }
  const rows = inv.ledger_only.filter((l) => l.verdict !== 'gone')
  if (rows.length) {
    out.push('', `## Ledger rows without a Cua VM (${rows.length})`, '')
    for (const l of rows) out.push(`- ${l.name} (${l.ledger_id}, ${l.state}, ${l.cua_id ?? 'no cua id'}): ${l.reasons[0]}`)
  }
  if (inv.orphan_dirs.length) {
    out.push('', `## VM directories Cua does not list (${inv.orphan_dirs.length})`, '')
    for (const o of inv.orphan_dirs) out.push(`- ${o.name}: ${gb(o.allocated_bytes)} allocated, unresolved`)
  }
  out.push('')
  return out.join('\n')
}
