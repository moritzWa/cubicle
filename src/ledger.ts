/**
 * The durable ledger: which computers exist, who owns them, their profiles,
 * disks and backups. SQLite (WAL) so several MCP server processes and the CLI
 * can write at once; every change also rewrites a read-only JSON export
 * (ledger.json) atomically, inside the same write transaction, so the export
 * is never older than the database and never half written.
 * Schema of the export: docs/ledger.md.
 */
import { Database } from 'bun:sqlite'
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { ensureHome, ledgerDbPath, ledgerJsonPath } from './paths'

/** Owner of computers no agent may see, until `cubicle reassign` gives them to one. */
export const UNASSIGNED = 'unassigned'

/**
 * Owner of shared computers (for example an adopted VM with a signed-in
 * browser): every agent sees them, and one agent at a time holds a claim.
 */
export const SHARED = 'shared'

/** Who holds a shared computer right now. Times are epoch milliseconds. */
export type Claim = { computer_id: string; holder: string; since: number; expires_at: number }

export type ClaimResult = { ok: true; claim: Claim; renewed: boolean } | { ok: false; claim: Claim }

/** archived: VM and disk deleted after its browser profiles were saved; using the name restores it. */
export type ComputerState = 'creating' | 'running' | 'stopped' | 'unavailable' | 'erased' | 'archived'

export type Profile = {
  name: string
  path: string
  sites: string[]
  accounts: string[]
  last_verified_login: string | null
}

export type Computer = {
  id: string
  name: string
  owner: string
  backend: string
  cua_id: string | null
  cua_uid: string | null
  state: ComputerState
  created_at: string
  last_used_at: string | null
  image: string | null
  chromium_version: string | null
  profiles: Profile[]
  disk_paths: string[]
  /** An existing VM registered with `cubicle adopt`: protected from erase and recreate. */
  adopted: boolean
  /** Where the browser's traffic leaves: 'mac' (through the owner's Mac), 'direct', or null for the backend default. See docs/egress.md. */
  egress?: 'mac' | 'direct' | null
  /** The persistent identity this runtime was checked out from (or saved to), and its private branch. docs/browser-profiles.md. */
  identity_id?: string | null
  branch_id?: string | null
  /** The identity version this runtime started from. */
  base_version?: string | null
  project_id?: string | null
  /** Retirement progress: see RetireState. Undefined or 'active' for every computer that is not being finished. */
  retire_state?: RetireState
  retire_reason?: string | null
  /** Made by a Cubicle that could save and retire it (computer_create since identities): the migration hold list does not need to know it. */
  disposable?: boolean
}

/** active -> draining -> checkpointing -> ready-to-retire -> deleting -> retired; retained = needs recovery, with a named reason. */
export type RetireState = 'active' | 'draining' | 'checkpointing' | 'ready-to-retire' | 'deleting' | 'retired' | 'retained'

export type Identity = {
  id: string
  label: string
  owner: string
  platform: string
  storage_policy: string
  default_version: string | null
  default_seq: number
  retention_ms: number
  health: string
  created_at: string
}

export type Project = {
  id: string
  label: string
  owner: string
  default_version: string | null
  default_seq: number
  retention_ms: number
  created_at: string
}

/** One immutable saved generation (identity: browser profiles; workspace: project files). Never holds cookie contents. */
export type Version = {
  id: string
  /** identity_id for identity versions, project_id for workspace versions. */
  subject_id: string
  generation: number
  parent_version: string | null
  seq: number
  branch_id: string | null
  op_id: string
  bundle_path: string | null
  bytes: number
  sha256: string
  browser_version: string | null
  source_runtime: string | null
  manifest: Record<string, unknown>
  profiles: Profile[]
  validation: string
  state: 'committed' | 'discarded'
  retention_deadline: number | null
  created_at: string
}

export type Branch = {
  id: string
  identity_id: string
  base_version: string | null
  runtime_id: string
  agent_id: string
  state: 'active' | 'closed'
  head_version: string | null
  created_at: string
  closed_at: string | null
}

export type OpKind = 'checkpoint' | 'finish'
export type Operation = {
  seq: number
  id: string
  kind: OpKind
  computer_id: string
  identity_id: string | null
  project_id: string | null
  state: string
  ckpt_seq: number | null
  version_id: string | null
  workspace_version_id: string | null
  actor: string
  detail: string
  created_at: string
  updated_at: string
}

export type ActivityKind = 'takeover' | 'execution' | 'wake'
export type Activity = { id: string; computer_id: string; kind: ActivityKind; holder: string; note: string; expires_at: number }

/** A lease on a computer and the fencing token of its current holder. */
export type LeaseInfo = { holder: string; expires_at: number; fence: number }

export class StaleFence extends Error {}
export class NoAccess extends Error {}

export type Agent = { id: string; label: string; session_key: string | null; created_at: string }

export type Backup = {
  id: string
  computer_id: string
  path: string
  created_at: string
  bytes: number
  clone: boolean
  manifest: Record<string, unknown>
}

export type LedgerEvent = { at: string; actor: string; computer_id: string | null; action: string; detail: string }

export type VersionKind = 'identity' | 'workspace'
export type NewVersion = {
  bundle_path: string
  bytes: number
  sha256: string
  browser_version?: string | null
  manifest?: Record<string, unknown>
  profiles?: Profile[]
  validation: string
}

const KINDS = {
  identity: { versions: 'identity_versions', subjects: 'identities', grants: 'identity_grants', gcol: 'identity_id' },
  workspace: { versions: 'workspace_versions', subjects: 'projects', grants: 'project_grants', gcol: 'project_id' },
} as const

const rowToVersion = (r: any): Version => ({ ...r, manifest: JSON.parse(r.manifest), profiles: JSON.parse(r.profiles) })

const now = () => new Date().toISOString()
export const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  session_key TEXT UNIQUE,
  token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS computers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner TEXT NOT NULL,
  backend TEXT NOT NULL,
  cua_id TEXT,
  cua_uid TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  image TEXT,
  chromium_version TEXT,
  profiles TEXT NOT NULL DEFAULT '[]',
  disk_paths TEXT NOT NULL DEFAULT '[]',
  adopted INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS computers_owner_name ON computers(owner, name) WHERE state != 'erased';
CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  clone INTEGER NOT NULL,
  manifest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leases (
  computer_id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS claims (
  computer_id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  since INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  computer_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  owner TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'linux-chromium',
  storage_policy TEXT NOT NULL DEFAULT 'local-encrypted',
  default_version TEXT,
  default_seq INTEGER NOT NULL DEFAULT 0,
  retention_ms INTEGER NOT NULL,
  health TEXT NOT NULL DEFAULT 'ok',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS identity_grants (
  identity_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (identity_id, agent_id)
);
CREATE TABLE IF NOT EXISTS identity_versions (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  parent_version TEXT,
  seq INTEGER NOT NULL,
  branch_id TEXT,
  op_id TEXT NOT NULL UNIQUE,
  bundle_path TEXT,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  browser_version TEXT,
  source_runtime TEXT,
  manifest TEXT NOT NULL DEFAULT '{}',
  profiles TEXT NOT NULL DEFAULT '[]',
  validation TEXT NOT NULL,
  state TEXT NOT NULL,
  retention_deadline INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_versions (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  parent_version TEXT,
  seq INTEGER NOT NULL,
  branch_id TEXT,
  op_id TEXT NOT NULL UNIQUE,
  bundle_path TEXT,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  browser_version TEXT,
  source_runtime TEXT,
  manifest TEXT NOT NULL DEFAULT '{}',
  profiles TEXT NOT NULL DEFAULT '[]',
  validation TEXT NOT NULL,
  state TEXT NOT NULL,
  retention_deadline INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS identity_branches (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL,
  base_version TEXT,
  runtime_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  state TEXT NOT NULL,
  head_version TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  owner TEXT NOT NULL,
  default_version TEXT,
  default_seq INTEGER NOT NULL DEFAULT 0,
  retention_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_grants (
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, agent_id)
);
CREATE TABLE IF NOT EXISTS operations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  computer_id TEXT NOT NULL,
  identity_id TEXT,
  project_id TEXT,
  state TEXT NOT NULL,
  ckpt_seq INTEGER,
  version_id TEXT,
  workspace_version_id TEXT,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_leases (
  id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  holder TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fence_counters (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
`

const rowToComputer = (r: any): Computer => ({
  ...r,
  profiles: JSON.parse(r.profiles),
  disk_paths: JSON.parse(r.disk_paths),
  adopted: !!r.adopted,
  disposable: !!r.disposable,
})

export class Ledger {
  readonly db: Database
  /** Time source for leases and retention; tests replace it. */
  clock: () => number = Date.now

  constructor(
    readonly dbPath = ledgerDbPath(),
    readonly jsonPath = ledgerJsonPath(),
  ) {
    ensureHome()
    this.db = new Database(dbPath, { create: true })
    try {
      chmodSync(dbPath, 0o600)
    } catch {}
    this.db.exec('PRAGMA busy_timeout = 10000')
    // Switching a brand-new file to WAL can fail with SQLITE_BUSY while another
    // process does the same; the busy handler does not cover it, so retry.
    for (let i = 0; ; i++) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL')
        break
      } catch (e: any) {
        if (e?.code !== 'SQLITE_BUSY' || i >= 200) throw e
        Bun.sleepSync(10 + Math.random() * 40)
      }
    }
    this.db.exec('PRAGMA synchronous = FULL')
    this.write(() => {
      this.db.exec(SCHEMA)
      const cols = (this.db.query('PRAGMA table_info(computers)').all() as any[]).map((c) => c.name)
      if (!cols.includes('adopted')) this.db.exec('ALTER TABLE computers ADD COLUMN adopted INTEGER NOT NULL DEFAULT 0')
      if (!cols.includes('egress')) this.db.exec('ALTER TABLE computers ADD COLUMN egress TEXT')
      for (const [col, ddl] of [
        ['identity_id', 'TEXT'],
        ['branch_id', 'TEXT'],
        ['base_version', 'TEXT'],
        ['project_id', 'TEXT'],
        ['retire_state', "TEXT NOT NULL DEFAULT 'active'"],
        ['retire_reason', 'TEXT'],
        ['disposable', 'INTEGER NOT NULL DEFAULT 0'],
      ] as const)
        if (!cols.includes(col)) this.db.exec(`ALTER TABLE computers ADD COLUMN ${col} ${ddl}`)
      const leaseCols = (this.db.query('PRAGMA table_info(leases)').all() as any[]).map((c) => c.name)
      if (!leaseCols.includes('fence')) this.db.exec('ALTER TABLE leases ADD COLUMN fence INTEGER NOT NULL DEFAULT 0')
    }, false)
  }

  close() {
    this.db.close()
  }

  /** Run fn under the write lock (BEGIN IMMEDIATE), then re-export the JSON while still holding it. */
  write<T>(fn: () => T, exportJson = true): T {
    return this.db
      .transaction(() => {
        const out = fn()
        if (exportJson) this.exportJson()
        return out
      })
      .immediate()
  }

  // ---- agents -------------------------------------------------------------

  agentByToken(token: string): Agent | null {
    return (this.db.query('SELECT id, label, session_key, created_at FROM agents WHERE token = ?').get(token) as Agent) ?? null
  }

  agent(id: string): Agent | null {
    return (this.db.query('SELECT id, label, session_key, created_at FROM agents WHERE id = ?').get(id) as Agent) ?? null
  }

  agents(): Agent[] {
    return this.db.query('SELECT id, label, session_key, created_at FROM agents ORDER BY created_at').all() as Agent[]
  }

  /** Returns the existing identity for a session key or a named agent, or creates it. */
  issueAgent(id: string, label: string, sessionKey: string | null): { agent: Agent; token: string } {
    return this.write(() => {
      const existing = this.db.query('SELECT id, label, session_key, created_at, token FROM agents WHERE id = ?').get(id) as any
      if (existing) {
        const { token, ...agent } = existing
        return { agent, token }
      }
      const token = `cbt_${randomBytes(32).toString('base64url')}`
      const agent: Agent = { id, label, session_key: sessionKey, created_at: now() }
      this.db
        .query('INSERT INTO agents (id, label, session_key, token, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, label, sessionKey, token, agent.created_at)
      this.logLocked('admin', null, 'agent_issued', id)
      return { agent, token }
    })
  }

  // ---- computers ----------------------------------------------------------

  computer(id: string): Computer | null {
    const r = this.db.query('SELECT * FROM computers WHERE id = ?').get(id)
    return r ? rowToComputer(r) : null
  }

  computers(opts: { owner?: string; includeErased?: boolean } = {}): Computer[] {
    const where: string[] = []
    const args: string[] = []
    if (opts.owner) {
      where.push('owner = ?')
      args.push(opts.owner)
    }
    if (!opts.includeErased) where.push("state != 'erased'")
    const sql = `SELECT * FROM computers ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at`
    return (this.db.query(sql).all(...args) as any[]).map(rowToComputer)
  }

  insertComputer(
    c: Omit<Computer, 'created_at' | 'last_used_at' | 'adopted'> & { created_at?: string; adopted?: boolean },
  ): Computer {
    return this.write(() => {
      const full: Computer = { ...c, adopted: !!c.adopted, created_at: c.created_at ?? now(), last_used_at: null }
      this.db
        .query(
          `INSERT INTO computers (id, name, owner, backend, cua_id, cua_uid, state, created_at, last_used_at, image, chromium_version, profiles, disk_paths, adopted, identity_id, branch_id, base_version, project_id, disposable)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          full.id, full.name, full.owner, full.backend, full.cua_id, full.cua_uid, full.state, full.created_at,
          full.last_used_at, full.image, full.chromium_version, JSON.stringify(full.profiles), JSON.stringify(full.disk_paths),
          full.adopted ? 1 : 0, full.identity_id ?? null, full.branch_id ?? null, full.base_version ?? null, full.project_id ?? null, full.disposable ? 1 : 0,
        )
      this.logLocked(full.adopted ? 'admin' : c.owner, c.id, full.adopted ? 'adopted' : 'created', full.adopted ? `${c.name} <- ${c.cua_id}` : c.name)
      return full
    })
  }

  updateComputer(id: string, patch: Partial<Omit<Computer, 'id'>>) {
    const keys = Object.keys(patch) as (keyof Computer)[]
    if (!keys.length) return
    const sets = keys.map((k) => `${k} = ?`).join(', ')
    const vals = keys.map((k) => {
      const v = (patch as any)[k]
      if (k === 'adopted' || k === 'disposable') return v ? 1 : 0
      return k === 'profiles' || k === 'disk_paths' ? JSON.stringify(v) : v
    })
    this.write(() => this.db.query(`UPDATE computers SET ${sets} WHERE id = ?`).run(...vals, id))
  }

  /** Change ownership. Only the CLI calls this; there is no MCP tool for it. */
  reassign(id: string, toAgent: string, actor = 'admin') {
    this.write(() => {
      const c = this.db.query('SELECT owner FROM computers WHERE id = ?').get(id) as any
      if (!c) throw new Error(`no computer ${id}`)
      this.db.query('UPDATE computers SET owner = ? WHERE id = ?').run(toAgent, id)
      this.db.query('DELETE FROM leases WHERE computer_id = ?').run(id)
      this.db.query('DELETE FROM claims WHERE computer_id = ?').run(id)
      this.logLocked(actor, id, 'reassigned', `${c.owner} -> ${toAgent}`)
    })
  }

  /**
   * Make a computer shared. holder optionally keeps whoever is using it now
   * (for example its previous owner) as the first claim holder.
   */
  share(id: string, opts: { holder?: string; now: number; idleMs: number }, actor = 'admin') {
    this.write(() => {
      const c = this.db.query('SELECT owner FROM computers WHERE id = ?').get(id) as any
      if (!c) throw new Error(`no computer ${id}`)
      this.db.query('UPDATE computers SET owner = ? WHERE id = ?').run(SHARED, id)
      this.db.query('DELETE FROM claims WHERE computer_id = ?').run(id)
      if (opts.holder)
        this.db.query('INSERT INTO claims (computer_id, holder, since, expires_at) VALUES (?, ?, ?, ?)').run(id, opts.holder, opts.now, opts.now + opts.idleMs)
      this.logLocked(actor, id, 'shared', `${c.owner} -> ${SHARED}${opts.holder ? `, claimed by ${opts.holder}` : ''}`)
    })
  }

  // ---- claims on shared computers (survive restarts) -----------------------

  claimOf(computerId: string): Claim | null {
    return (this.db.query('SELECT computer_id, holder, since, expires_at FROM claims WHERE computer_id = ?').get(computerId) as Claim) ?? null
  }

  /**
   * Take or renew the claim. Free, expired, or taken over because its holder
   * is gone (holderGone): the caller gets it. Held by someone else: refused,
   * with the current claim.
   */
  claim(computerId: string, holder: string, opts: { now: number; idleMs: number; holderGone?: (h: string) => boolean }): ClaimResult {
    return this.write(() => {
      const cur = this.claimOf(computerId)
      if (cur && cur.holder === holder) {
        const claim = { ...cur, expires_at: opts.now + opts.idleMs }
        this.db.query('UPDATE claims SET expires_at = ? WHERE computer_id = ?').run(claim.expires_at, computerId)
        return { ok: true as const, claim, renewed: true }
      }
      if (cur && cur.expires_at > opts.now && !opts.holderGone?.(cur.holder)) return { ok: false as const, claim: cur }
      const claim = { computer_id: computerId, holder, since: opts.now, expires_at: opts.now + opts.idleMs }
      this.db
        .query('INSERT INTO claims (computer_id, holder, since, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(computer_id) DO UPDATE SET holder = excluded.holder, since = excluded.since, expires_at = excluded.expires_at')
        .run(computerId, holder, claim.since, claim.expires_at)
      const why = cur ? (cur.expires_at <= opts.now ? `, ${cur.holder}'s claim had expired` : `, ${cur.holder} is gone`) : ''
      this.logLocked(holder, computerId, 'claimed', `until idle${why}`)
      return { ok: true as const, claim, renewed: false }
    })
  }

  /** Release a claim. holder null: whoever holds it (admin). Returns whether one was released. */
  releaseClaim(computerId: string, holder: string | null, actor = holder ?? 'admin'): boolean {
    return this.write(() => {
      const r = holder
        ? this.db.query('DELETE FROM claims WHERE computer_id = ? AND holder = ?').run(computerId, holder)
        : this.db.query('DELETE FROM claims WHERE computer_id = ?').run(computerId)
      if (r.changes) this.logLocked(actor, computerId, 'released', '')
      return r.changes > 0
    })
  }

  // ---- backups ------------------------------------------------------------

  insertBackup(b: Backup) {
    this.write(() => {
      this.db
        .query('INSERT INTO backups (id, computer_id, path, created_at, bytes, clone, manifest) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(b.id, b.computer_id, b.path, b.created_at, b.bytes, b.clone ? 1 : 0, JSON.stringify(b.manifest))
      const profiles = (b.manifest as any)?.kind === 'profiles'
      this.logLocked(profiles ? 'cubicle' : 'admin', b.computer_id, profiles ? 'profiles_saved' : 'backup', b.path)
    })
  }

  backups(computerId?: string): Backup[] {
    const rows = (computerId
      ? this.db.query('SELECT * FROM backups WHERE computer_id = ? ORDER BY created_at').all(computerId)
      : this.db.query('SELECT * FROM backups ORDER BY created_at').all()) as any[]
    return rows.map((r) => ({ ...r, clone: !!r.clone, manifest: JSON.parse(r.manifest) }))
  }

  backup(id: string): Backup | null {
    return this.backups().find((b) => b.id === id) ?? null
  }

  /** Forget a backup whose file was removed (retention pruning). */
  deleteBackup(id: string, actor = 'cubicle') {
    this.write(() => {
      const b = this.db.query('SELECT computer_id, path FROM backups WHERE id = ?').get(id) as any
      if (!b) return
      this.db.query('DELETE FROM backups WHERE id = ?').run(id)
      this.logLocked(actor, b.computer_id, 'backup_pruned', b.path)
    })
  }

  /** When an event with this action last happened for a computer, or null. */
  lastEventAt(computerId: string, action: string): string | null {
    const r = this.db.query('SELECT at FROM events WHERE computer_id = ? AND action = ? ORDER BY seq DESC LIMIT 1').get(computerId, action) as any
    return r?.at ?? null
  }

  /** The lease holder, expiry and fencing token for a computer, if any (expired ones included). */
  leaseOf(computerId: string): LeaseInfo | null {
    return (this.db.query('SELECT holder, expires_at, fence FROM leases WHERE computer_id = ?').get(computerId) as any) ?? null
  }

  // ---- leases (cross-process, per computer) -------------------------------

  /**
   * Take the lease if it is free, expired, or already ours. A new holder gets a
   * higher fencing token than any holder before it (the counter outlives the
   * lease row); the same holder asking again keeps its token and its lease is
   * extended.
   */
  acquireLease(computerId: string, holder: string, ttlMs: number): { ok: true; fence: number } | { ok: false } {
    return this.write(() => {
      const t = this.clock()
      const r = this.db.query('SELECT holder, expires_at, fence FROM leases WHERE computer_id = ?').get(computerId) as any
      if (r && r.holder !== holder && r.expires_at > t) return { ok: false as const }
      let fence = r?.holder === holder ? r.fence : 0
      if (!fence) {
        this.db.query('INSERT INTO fence_counters (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1').run(`lease:${computerId}`)
        fence = (this.db.query('SELECT n FROM fence_counters WHERE key = ?').get(`lease:${computerId}`) as any).n
      }
      this.db
        .query(
          'INSERT INTO leases (computer_id, holder, expires_at, fence) VALUES (?, ?, ?, ?) ON CONFLICT(computer_id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at, fence = excluded.fence',
        )
        .run(computerId, holder, t + ttlMs, fence)
      return { ok: true as const, fence }
    }, false)
  }

  tryLease(computerId: string, holder: string, ttlMs: number): boolean {
    return this.acquireLease(computerId, holder, ttlMs).ok
  }

  /** Extend a lease we still hold. False when it was lost (expired and taken, or released). */
  renewLease(computerId: string, holder: string, fence: number, ttlMs: number): boolean {
    return this.write(() => {
      const r = this.db.query('SELECT holder, fence, expires_at FROM leases WHERE computer_id = ?').get(computerId) as any
      if (!r || r.holder !== holder || r.fence !== fence) return false
      this.db.query('UPDATE leases SET expires_at = ? WHERE computer_id = ?').run(this.clock() + ttlMs, computerId)
      return true
    }, false)
  }

  releaseLease(computerId: string, holder: string) {
    this.write(() => this.db.query('DELETE FROM leases WHERE computer_id = ? AND holder = ?').run(computerId, holder), false)
  }

  /** Inside a write transaction: is this still the live lease of its computer? Else a stale holder is trying to publish. */
  private assertFenceLocked(computerId: string, holder: string, fence: number) {
    const r = this.db.query('SELECT holder, fence, expires_at FROM leases WHERE computer_id = ?').get(computerId) as any
    if (!r || r.holder !== holder || r.fence !== fence || r.expires_at <= this.clock())
      throw new StaleFence(`the operation lease on ${computerId} was lost (token ${fence}); nothing was published`)
  }

  // ---- activity leases: a human at the viewer, a computation that must continue ----

  holdActivity(a: { computer_id: string; kind: ActivityKind; holder: string; note?: string; ttlMs: number }): Activity {
    return this.write(() => {
      const id = `${a.computer_id}:${a.kind}:${a.holder}`
      const act: Activity = { id, computer_id: a.computer_id, kind: a.kind, holder: a.holder, note: a.note ?? '', expires_at: this.clock() + a.ttlMs }
      this.db
        .query('INSERT INTO activity_leases (id, computer_id, kind, holder, note, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET note = excluded.note, expires_at = excluded.expires_at')
        .run(act.id, act.computer_id, act.kind, act.holder, act.note, act.expires_at)
      this.logLocked(a.holder, a.computer_id, `${a.kind}_lease`, a.note ?? '')
      return act
    })
  }

  dropActivity(computerId: string, kind: ActivityKind, holder: string | null) {
    this.write(() => {
      if (holder) this.db.query('DELETE FROM activity_leases WHERE computer_id = ? AND kind = ? AND holder = ?').run(computerId, kind, holder)
      else this.db.query('DELETE FROM activity_leases WHERE computer_id = ? AND kind = ?').run(computerId, kind)
    })
  }

  liveActivity(computerId: string): Activity[] {
    return this.db.query('SELECT * FROM activity_leases WHERE computer_id = ? AND expires_at > ?').all(computerId, this.clock()) as Activity[]
  }

  // ---- identities and project workspaces ----------------------------------

  private iso() {
    return new Date(this.clock()).toISOString()
  }

  createSubject(kind: VersionKind, label: string, owner: string, retentionMs: number): Identity | Project {
    return this.write(() => {
      const k = KINDS[kind]
      const id = newId(kind === 'identity' ? 'idn' : 'prj')
      const created_at = this.iso()
      if (kind === 'identity')
        this.db.query('INSERT INTO identities (id, label, owner, retention_ms, created_at) VALUES (?, ?, ?, ?, ?)').run(id, label, owner, retentionMs, created_at)
      else this.db.query('INSERT INTO projects (id, label, owner, retention_ms, created_at) VALUES (?, ?, ?, ?, ?)').run(id, label, owner, retentionMs, created_at)
      this.db.query(`INSERT INTO ${k.grants} (${k.gcol}, agent_id, role, granted_by, created_at) VALUES (?, ?, 'owner', ?, ?)`).run(id, owner, owner, created_at)
      this.logLocked(owner, null, `${kind}_created`, `${id} ${label}`)
      return this.subject(kind, id)!
    })
  }

  subject(kind: VersionKind, id: string): any {
    return this.db.query(`SELECT * FROM ${KINDS[kind].subjects} WHERE id = ?`).get(id) ?? null
  }

  identity(id: string): Identity | null {
    return this.subject('identity', id)
  }

  project(id: string): Project | null {
    return this.subject('workspace', id)
  }

  /** Subjects an agent may use. agent null: all of them (admin). A grant to '*' reaches every agent. */
  subjectsFor(kind: VersionKind, agentId: string | null): any[] {
    const k = KINDS[kind]
    if (agentId === null) return this.db.query(`SELECT * FROM ${k.subjects} ORDER BY created_at`).all() as any[]
    return this.db
      .query(`SELECT s.* FROM ${k.subjects} s WHERE s.id IN (SELECT ${k.gcol} FROM ${k.grants} WHERE agent_id IN (?, '*')) ORDER BY s.created_at`)
      .all(agentId) as any[]
  }

  grantsOf(kind: VersionKind, id: string): { agent_id: string; role: string; granted_by: string; created_at: string }[] {
    const k = KINDS[kind]
    return this.db.query(`SELECT agent_id, role, granted_by, created_at FROM ${k.grants} WHERE ${k.gcol} = ? ORDER BY created_at`).all(id) as any[]
  }

  roleOf(kind: VersionKind, id: string, agentId: string): 'owner' | 'use' | null {
    const k = KINDS[kind]
    const rows = this.db.query(`SELECT role FROM ${k.grants} WHERE ${k.gcol} = ? AND agent_id IN (?, '*')`).all(id, agentId) as any[]
    return rows.some((r) => r.role === 'owner') ? 'owner' : rows.length ? 'use' : null
  }

  grant(kind: VersionKind, id: string, agentId: string, role: 'owner' | 'use', by: string) {
    this.write(() => {
      const k = KINDS[kind]
      this.db
        .query(`INSERT INTO ${k.grants} (${k.gcol}, agent_id, role, granted_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(${k.gcol}, agent_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by`)
        .run(id, agentId, role, by, this.iso())
      this.logLocked(by, null, `${kind}_granted`, `${id} -> ${agentId} (${role})`)
    })
  }

  revoke(kind: VersionKind, id: string, agentId: string, by: string) {
    this.write(() => {
      const k = KINDS[kind]
      this.db.query(`DELETE FROM ${k.grants} WHERE ${k.gcol} = ? AND agent_id = ?`).run(id, agentId)
      this.logLocked(by, null, `${kind}_revoked`, `${id} -x ${agentId}`)
    })
  }

  setRetention(kind: VersionKind, id: string, retentionMs: number) {
    this.write(() => this.db.query(`UPDATE ${KINDS[kind].subjects} SET retention_ms = ? WHERE id = ?`).run(retentionMs, id))
  }

  versions(kind: VersionKind, subjectId: string, opts: { discarded?: boolean } = {}): Version[] {
    const rows = this.db
      .query(`SELECT * FROM ${KINDS[kind].versions} WHERE subject_id = ? ${opts.discarded ? '' : "AND state = 'committed'"} ORDER BY seq, generation`)
      .all(subjectId) as any[]
    return rows.map(rowToVersion)
  }

  version(kind: VersionKind, id: string): Version | null {
    const r = this.db.query(`SELECT * FROM ${KINDS[kind].versions} WHERE id = ?`).get(id) as any
    return r ? rowToVersion(r) : null
  }

  /** The newest committed generation: what a fresh runtime copies. */
  defaultVersion(kind: VersionKind, subjectId: string): Version | null {
    const s = this.subject(kind, subjectId)
    return s?.default_version ? this.version(kind, s.default_version) : null
  }

  // ---- branches (one per runtime checked out from an identity) --------------

  createBranch(b: { identity_id: string; base_version: string | null; runtime_id: string; agent_id: string }): Branch {
    return this.write(() => {
      const row: Branch = { id: newId('brn'), ...b, state: 'active', head_version: null, created_at: this.iso(), closed_at: null }
      this.db
        .query('INSERT INTO identity_branches (id, identity_id, base_version, runtime_id, agent_id, state, head_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, row.identity_id, row.base_version, row.runtime_id, row.agent_id, row.state, row.head_version, row.created_at)
      this.logLocked(b.agent_id, b.runtime_id, 'branch_opened', `${row.id} on ${b.identity_id} from ${b.base_version ?? 'nothing'}`)
      return row
    })
  }

  branch(id: string): Branch | null {
    return (this.db.query('SELECT * FROM identity_branches WHERE id = ?').get(id) as Branch) ?? null
  }

  branches(identityId: string): Branch[] {
    return this.db.query('SELECT * FROM identity_branches WHERE identity_id = ? ORDER BY created_at').all(identityId) as Branch[]
  }

  closeBranch(id: string) {
    this.write(() => this.db.query("UPDATE identity_branches SET state = 'closed', closed_at = ? WHERE id = ? AND state = 'active'").run(this.iso(), id))
  }

  // ---- operations journal --------------------------------------------------

  /** The unfinished operation of this kind on a computer, or a new one: retries after a crash continue the same operation. */
  beginOp(o: { kind: OpKind; computer_id: string; identity_id: string | null; project_id: string | null; actor: string; state: string }): Operation {
    return this.write(() => {
      const open = this.db
        .query("SELECT * FROM operations WHERE kind = ? AND computer_id = ? AND state NOT IN ('done', 'failed') ORDER BY seq DESC LIMIT 1")
        .get(o.kind, o.computer_id) as Operation | null
      if (open) return open
      const id = newId('op')
      const t = this.iso()
      this.db
        .query('INSERT INTO operations (id, kind, computer_id, identity_id, project_id, state, actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, o.kind, o.computer_id, o.identity_id, o.project_id, o.state, o.actor, t, t)
      this.logLocked(o.actor, o.computer_id, `${o.kind}_started`, id)
      return this.op(id)!
    })
  }

  op(id: string): Operation | null {
    return (this.db.query('SELECT * FROM operations WHERE id = ?').get(id) as Operation) ?? null
  }

  openOps(): Operation[] {
    return this.db.query("SELECT * FROM operations WHERE state NOT IN ('done', 'failed') ORDER BY seq").all() as Operation[]
  }

  ops(computerId: string): Operation[] {
    return this.db.query('SELECT * FROM operations WHERE computer_id = ? ORDER BY seq').all(computerId) as Operation[]
  }

  updateOp(id: string, patch: Partial<Pick<Operation, 'state' | 'identity_id' | 'project_id' | 'detail'>>) {
    const keys = Object.keys(patch)
    if (!keys.length) return
    this.write(() =>
      this.db
        .query(`UPDATE operations SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...keys.map((k) => (patch as any)[k]), this.iso(), id),
    )
  }

  /**
   * The host-assigned checkpoint sequence, taken once the browser is quiet.
   * Strictly increasing across all processes (assigned under the write lock).
   * Called again after a retry, it takes a newer number: the retry reads newer state.
   */
  assignCheckpointSeq(opId: string): number {
    return this.write(() => {
      const next = ((this.db.query('SELECT COALESCE(MAX(ckpt_seq), 0) AS m FROM operations').get() as any).m as number) + 1
      this.db.query('UPDATE operations SET ckpt_seq = ?, updated_at = ? WHERE id = ?').run(next, this.iso(), opId)
      return next
    }, false)
  }

  /**
   * Register a saved checkpoint: the identity bundle, the project workspace
   * bundle, or both, in one short transaction. Only the live holder of the
   * runtime's operation lease may do it. The default pointer moves only to a
   * strictly newer checkpoint sequence, so a delayed upload cannot replace a
   * newer default; it becomes a retained branch instead. Calling it again for
   * an operation that already published returns that result.
   */
  publish(p: {
    op_id: string
    holder: string
    fence: number
    identity?: NewVersion & { identity_id: string; branch_id: string | null }
    workspace?: NewVersion & { project_id: string }
    final_state: string
  }): { identity: Version | null; workspace: Version | null; replay: boolean; became_default: { identity: boolean; workspace: boolean } } {
    return this.write(() => {
      const op = this.op(p.op_id)
      if (!op) throw new Error(`no operation ${p.op_id}`)
      if (op.version_id || op.workspace_version_id)
        return {
          identity: op.version_id ? this.version('identity', op.version_id) : null,
          workspace: op.workspace_version_id ? this.version('workspace', op.workspace_version_id) : null,
          replay: true,
          became_default: { identity: false, workspace: false },
        }
      this.assertFenceLocked(op.computer_id, p.holder, p.fence)
      if (op.ckpt_seq === null) throw new Error(`operation ${op.id} has no checkpoint sequence`)
      const seq = op.ckpt_seq
      const became = { identity: false, workspace: false }
      let identity: Version | null = null
      let workspace: Version | null = null
      if (p.identity) {
        const br = p.identity.branch_id ? this.branch(p.identity.branch_id) : null
        if (p.identity.branch_id && (!br || br.state !== 'active' || br.runtime_id !== op.computer_id))
          throw new StaleFence(`branch ${p.identity.branch_id} is closed or belongs to another runtime; nothing was published`)
        const parent = br ? (br.head_version ?? br.base_version) : null
        const r = this.insertVersion('identity', p.identity.identity_id, p.identity, { op, seq, parent, branch: br?.id ?? null })
        identity = r.version
        became.identity = r.became_default
        if (br) this.db.query('UPDATE identity_branches SET head_version = ? WHERE id = ?').run(identity.id, br.id)
      }
      if (p.workspace) {
        const r = this.insertVersion('workspace', p.workspace.project_id, p.workspace, { op, seq, parent: null, branch: null })
        workspace = r.version
        became.workspace = r.became_default
      }
      this.db
        .query('UPDATE operations SET version_id = ?, workspace_version_id = ?, state = ?, updated_at = ? WHERE id = ?')
        .run(identity?.id ?? null, workspace?.id ?? null, p.final_state, this.iso(), op.id)
      this.logLocked(
        op.actor,
        op.computer_id,
        'checkpoint_published',
        [identity ? `identity ${identity.id} g${identity.generation}${became.identity ? ' (default)' : ' (kept as a branch)'}` : '', workspace ? `workspace ${workspace.id}${became.workspace ? ' (default)' : ' (kept as a branch)'}` : '']
          .filter(Boolean)
          .join(', '),
      )
      return { identity, workspace, replay: false, became_default: became }
    })
  }

  private insertVersion(kind: VersionKind, subjectId: string, v: NewVersion, ctx: { op: Operation; seq: number; parent: string | null; branch: string | null }) {
    const k = KINDS[kind]
    const s = this.subject(kind, subjectId)
    if (!s) throw new Error(`no ${kind} ${subjectId}`)
    const generation = ((this.db.query(`SELECT COALESCE(MAX(generation), 0) AS m FROM ${k.versions} WHERE subject_id = ?`).get(subjectId) as any).m as number) + 1
    const id = newId(kind === 'identity' ? 'ver' : 'wsv')
    const newer = ctx.seq > s.default_seq
    const deadline = newer ? null : this.clock() + s.retention_ms
    this.db
      .query(
        `INSERT INTO ${k.versions} (id, subject_id, generation, parent_version, seq, branch_id, op_id, bundle_path, bytes, sha256, browser_version, source_runtime, manifest, profiles, validation, state, retention_deadline, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
      )
      .run(
        id, subjectId, generation, ctx.parent, ctx.seq, ctx.branch, ctx.op.id, v.bundle_path, v.bytes, v.sha256, v.browser_version ?? null,
        ctx.op.computer_id, JSON.stringify(v.manifest ?? {}), JSON.stringify(v.profiles ?? []), v.validation, deadline, this.iso(),
      )
    if (newer) {
      if (s.default_version)
        this.db.query(`UPDATE ${k.versions} SET retention_deadline = ? WHERE id = ? AND retention_deadline IS NULL`).run(this.clock() + s.retention_ms, s.default_version)
      this.db.query(`UPDATE ${k.subjects} SET default_version = ?, default_seq = ? WHERE id = ?`).run(id, ctx.seq, subjectId)
    }
    return { version: this.version(kind, id)!, became_default: newer }
  }

  /** Superseded checkpoints past their recovery window that nothing needs: not a default, not the base of a live branch. */
  expiredVersions(kind: VersionKind): Version[] {
    const k = KINDS[kind]
    const rows = this.db
      .query(
        `SELECT v.* FROM ${k.versions} v JOIN ${k.subjects} s ON s.id = v.subject_id
         WHERE v.state = 'committed' AND v.retention_deadline IS NOT NULL AND v.retention_deadline <= ? AND s.default_version IS NOT v.id`,
      )
      .all(this.clock()) as any[]
    const inUse = new Set(
      kind === 'identity' ? (this.db.query("SELECT base_version FROM identity_branches WHERE state = 'active' AND base_version IS NOT NULL").all() as any[]).map((r) => r.base_version) : [],
    )
    return rows.map(rowToVersion).filter((v) => !inUse.has(v.id))
  }

  markDiscarded(kind: VersionKind, id: string, actor = 'cubicle-sweep') {
    this.write(() => {
      const r = this.db.query(`UPDATE ${KINDS[kind].versions} SET state = 'discarded', bundle_path = NULL WHERE id = ? AND state = 'committed'`).run(id)
      if (r.changes) this.logLocked(actor, null, `${kind}_version_discarded`, id)
    })
  }

  /** Every bundle file a committed version still points at (everything else under the stores is an orphan). */
  referencedBundles(): Set<string> {
    const out = new Set<string>()
    for (const t of ['identity_versions', 'workspace_versions'])
      for (const r of this.db.query(`SELECT bundle_path FROM ${t} WHERE state = 'committed' AND bundle_path IS NOT NULL`).all() as any[]) out.add(r.bundle_path)
    return out
  }

  // ---- audit --------------------------------------------------------------

  log(actor: string, computerId: string | null, action: string, detail = '') {
    this.write(() => this.logLocked(actor, computerId, action, detail), false)
  }

  private logLocked(actor: string, computerId: string | null, action: string, detail: string) {
    this.db.query('INSERT INTO events (at, actor, computer_id, action, detail) VALUES (?, ?, ?, ?, ?)').run(now(), actor, computerId, action, detail)
  }

  events(computerId?: string): LedgerEvent[] {
    return (computerId
      ? this.db.query('SELECT at, actor, computer_id, action, detail FROM events WHERE computer_id = ? ORDER BY seq').all(computerId)
      : this.db.query('SELECT at, actor, computer_id, action, detail FROM events ORDER BY seq').all()) as LedgerEvent[]
  }

  // ---- export -------------------------------------------------------------

  /** Identities and projects for the export: labels, counts and generations only, never paths, cookies or manifests. */
  private subjectSummaries() {
    const sum = (kind: VersionKind) =>
      this.subjectsFor(kind, null).map((s: any) => {
        const vs = this.versions(kind, s.id)
        const d = vs.find((v) => v.id === s.default_version)
        return {
          id: s.id,
          label: s.label,
          owner: s.owner,
          default_generation: d?.generation ?? null,
          versions_kept: vs.length,
          retention_days: s.retention_ms / 86_400_000,
          granted_to: this.grantsOf(kind, s.id).map((g) => g.agent_id),
        }
      })
    return { identities: sum('identity'), projects: sum('workspace') }
  }

  snapshot() {
    const backups = this.backups()
    return {
      version: 1,
      generated_at: now(),
      ...this.subjectSummaries(),
      computers: this.computers({ includeErased: true }).map((c) => ({
        id: c.id,
        name: c.name,
        cua_id: c.cua_id,
        cua_uid: c.cua_uid,
        backend: c.backend,
        owner: c.owner,
        owner_label:
          c.owner === UNASSIGNED
            ? 'unassigned (admin only, no agent can see it)'
            : c.owner === SHARED
              ? 'shared (every agent sees it; one claims it at a time)'
              : (this.agent(c.owner)?.label ?? null),
        shared: c.owner === SHARED,
        claim: (() => {
          const cl = c.owner === SHARED ? this.claimOf(c.id) : null
          return cl ? { holder: cl.holder, since: new Date(cl.since).toISOString(), expires_at: new Date(cl.expires_at).toISOString() } : null
        })(),
        state: c.state,
        created_at: c.created_at,
        last_used_at: c.last_used_at,
        image: c.image,
        chromium_version: c.chromium_version,
        profiles: c.profiles,
        disk_paths: c.state === 'erased' ? [] : c.disk_paths,
        adopted: c.adopted,
        protected: c.adopted ? 'adopted: erase and recreate need --force-adopted' : null,
        egress: c.egress ?? null,
        identity_id: c.identity_id ?? null,
        project_id: c.project_id ?? null,
        retire_state: c.retire_state ?? 'active',
        retire_reason: c.retire_reason ?? null,
        backups: backups
          .filter((b) => b.computer_id === c.id)
          .map((b) => ({ id: b.id, path: b.path, created_at: b.created_at, bytes: b.bytes, clone: b.clone })),
      })),
    }
  }

  /** Atomic: write a temp file, fsync, rename over the export. */
  exportJson() {
    const tmp = `${this.jsonPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    const fd = openSync(tmp, 'w', 0o644)
    try {
      writeSync(fd, JSON.stringify(this.snapshot(), null, 2) + '\n')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.jsonPath)
  }
}
