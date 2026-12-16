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
}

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
`

const rowToComputer = (r: any): Computer => ({
  ...r,
  profiles: JSON.parse(r.profiles),
  disk_paths: JSON.parse(r.disk_paths),
  adopted: !!r.adopted,
})

export class Ledger {
  readonly db: Database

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
          `INSERT INTO computers (id, name, owner, backend, cua_id, cua_uid, state, created_at, last_used_at, image, chromium_version, profiles, disk_paths, adopted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          full.id, full.name, full.owner, full.backend, full.cua_id, full.cua_uid, full.state, full.created_at,
          full.last_used_at, full.image, full.chromium_version, JSON.stringify(full.profiles), JSON.stringify(full.disk_paths),
          full.adopted ? 1 : 0,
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
      if (k === 'adopted') return v ? 1 : 0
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

  /** The lease holder and expiry for a computer, if any (expired ones included). */
  leaseOf(computerId: string): { holder: string; expires_at: number } | null {
    return (this.db.query('SELECT holder, expires_at FROM leases WHERE computer_id = ?').get(computerId) as any) ?? null
  }

  // ---- leases (cross-process, per computer) -------------------------------

  /** Take the lease if it is free, expired, or already ours. Returns whether we hold it. */
  tryLease(computerId: string, holder: string, ttlMs: number): boolean {
    return this.write(() => {
      const t = Date.now()
      const r = this.db.query('SELECT holder, expires_at FROM leases WHERE computer_id = ?').get(computerId) as any
      if (r && r.holder !== holder && r.expires_at > t) return false
      this.db
        .query('INSERT INTO leases (computer_id, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT(computer_id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at')
        .run(computerId, holder, t + ttlMs)
      return true
    }, false)
  }

  releaseLease(computerId: string, holder: string) {
    this.write(() => this.db.query('DELETE FROM leases WHERE computer_id = ? AND holder = ?').run(computerId, holder), false)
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

  snapshot() {
    const backups = this.backups()
    return {
      version: 1,
      generated_at: now(),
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
