/**
 * The computer service: every action on a computer goes through here, and this
 * is where ownership is enforced. Agents only ever see and touch computers they
 * own, plus shared computers, which one agent at a time holds by claim. Computers are never replaced silently: a stopped one is started, a
 * missing or unreachable one is an error that names it. New computers only come
 * from an explicit create; disks are only deleted by a confirmed erase.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { Ledger, newId, SHARED, UNASSIGNED, type Claim, type Computer, type Profile } from './ledger'
import { ComputerLocks } from './locks'
import { actorName, opencodeSessionInfo, type Caller } from './identity'
import { ComputerUnavailable, type Backend, type Transport } from './backend/types'
import { Vm } from './vm'
import { rawLeases, sessionOf, type RawLease } from './signals'
import { backupRoot } from './paths'
import { archiveRoot, closeBrowsers, exportProfiles, findProfiles, importProfiles, listArchive } from './profiles'

export class NotYours extends Error {}
export class AdminOnly extends Error {}
export class AdoptedProtected extends Error {}

/** A shared computer another agent holds right now. */
/** Busy because another session uses the VM directly through cua; computer_claim with wait_seconds waits it out like a claim. */
export class RawBusy extends Error {
  constructor(readonly computer: Computer, leases: RawLease[]) {
    const l = leases.sort((a, b) => b.until - a.until)[0]!
    super(
      `${computer.name} is busy: session ${l.session} is using it directly through cua${l.note ? ` ("${l.note}")` : ''}, lease until ${new Date(l.until).toISOString()}. ` +
        'Wait for it with computer_claim (wait_seconds), or use a computer of your own (computer_create).',
    )
  }
}

export class Busy extends Error {
  constructor(
    readonly computer: Computer,
    readonly claim: Claim,
    holderName: string,
    now: number,
  ) {
    const mins = Math.max(1, Math.ceil((claim.expires_at - now) / 60_000))
    super(
      `${computer.name} is busy: held by ${holderName} since ${new Date(claim.since).toISOString()}. ` +
        `It frees up when that agent calls computer_release or after it has been idle, in ~${mins} min at the latest unless it keeps working. ` +
        `Wait for it with computer_claim (wait_seconds), or use a computer of your own (computer_create).`,
    )
  }
}

export type AdoptOpts = {
  name: string
  /** Defaults to SHARED: every agent sees it and claims it when needed. */
  owner?: string
  backend?: string
  profile?: { name?: string; path: string; sites?: string[]; accounts?: string[] }
}

const dirBytes = (p: string): number =>
  statSync(p).isDirectory() ? readdirSync(p).reduce((n, f) => n + dirBytes(join(p, f)), 0) : statSync(p).size

export type ServiceOpts = {
  defaultBackend: string
  /** Prefix for VM names this service creates; the Cua backend refuses anything else. */
  prefix?: string
  lockOpts?: ConstructorParameters<typeof ComputerLocks>[1]
  /** A claim on a shared computer lapses after this long without actions. Default 15 min (CUBICLE_CLAIM_IDLE_MS). */
  claimIdleMs?: number
  /** Clock and sleep, injectable for tests. */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Live raw-cua leases on a VM (space-lease.py); injectable for tests. */
  rawLeases?: (cuaId: string | null, at: number) => RawLease[]
  /** Title and gone-ness of the session behind an agent id. Default: OpenCode's history database. */
  sessionInfo?: (agentId: string) => { title: string | null; gone: boolean }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'computer'
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,47}$/

export class Cubicle {
  readonly locks: ComputerLocks
  private transports = new Map<string, Transport>()

  constructor(
    readonly ledger: Ledger,
    readonly backends: Record<string, Backend>,
    readonly opts: ServiceOpts,
  ) {
    this.locks = new ComputerLocks(ledger, opts.lockOpts)
  }

  backendOf(c: Computer) {
    return this.backend(c)
  }

  private backend(c: Computer) {
    const b = this.backends[c.backend]
    if (!b) throw new ComputerUnavailable(c, `backend ${c.backend} is not configured here`)
    return b
  }

  private now() {
    return this.opts.now?.() ?? Date.now()
  }

  get claimIdleMs() {
    return this.opts.claimIdleMs ?? (Number(process.env.CUBICLE_CLAIM_IDLE_MS) || 15 * 60_000)
  }

  private sessionInfo(agentId: string) {
    return (this.opts.sessionInfo ?? opencodeSessionInfo)(agentId)
  }

  /** "palantir history blog" (opencode:ses_...), for busy messages and listings. */
  holderName(agentId: string) {
    const t = this.sessionInfo(agentId).title
    return t ? `"${t}" (${agentId})` : agentId
  }

  // ---- discovery (own computers plus shared ones) --------------------------

  /** Own computers and shared computers. Never another agent's own computers. */
  list(caller: Caller): Computer[] {
    return caller.kind === 'admin'
      ? this.ledger.computers()
      : this.ledger.computers().filter((c) => c.owner === caller.agentId || c.owner === SHARED)
  }

  /** The live claim on a shared computer, or null when it is free (no claim, or an expired one). */
  claimOf(c: Computer): Claim | null {
    if (c.owner !== SHARED) return null
    const cl = this.ledger.claimOf(c.id)
    return cl && cl.expires_at > this.now() ? cl : null
  }

  /**
   * Find a computer by id or name among the caller's own and the shared ones.
   * Someone else's own computer gets exactly the same answer as one that does
   * not exist, so agents cannot discover each other's computers by probing.
   * Without a name, only the caller's own computers are considered: a shared
   * computer is always used by name.
   */
  resolve(caller: Caller, ref?: string): Computer {
    const visible = this.list(caller)
    const mine = caller.kind === 'admin' ? visible : visible.filter((c) => c.owner === caller.agentId)
    const shared = visible.filter((c) => c.owner === SHARED)
    const sharedHint = caller.kind === 'agent' && shared.length ? ` Shared computers (use by name): ${shared.map((c) => c.name).join(', ')}.` : ''
    if (!ref) {
      if (mine.length === 1) return mine[0]!
      if (!mine.length) throw new NotYours(`You have no computer of your own yet. Create one with computer_create.${sharedHint}`)
      throw new NotYours(`You own several computers (${mine.map((c) => c.name).join(', ')}); pass computer to pick one.`)
    }
    const hits = visible.filter((c) => c.id === ref || c.name === ref)
    const own = hits.filter((c) => c.owner !== SHARED)
    if (hits.length === 1) return hits[0]!
    if (own.length === 1 && caller.kind === 'agent') return own[0]!
    if (hits.length > 1) throw new NotYours(`"${ref}" is ambiguous (${hits.map((c) => `${c.id} owned by ${c.owner}`).join(', ')}); use the id`)
    throw new NotYours(`No computer "${ref}" among yours. Your computers: ${mine.map((c) => c.name).join(', ') || '(none)'}.${sharedHint}`)
  }

  /** Ownership or a claim can change while a call waits for the lock; check again once it holds it. */
  private recheck(caller: Caller, c: Computer): Computer {
    const now = this.ledger.computer(c.id)
    if (!now || now.state === 'erased') throw new NotYours(`No computer "${c.name}" among yours.`)
    if (caller.kind === 'admin' || now.owner === caller.agentId) return now
    if (now.owner !== SHARED) throw new NotYours(`No computer "${c.name}" among yours.`)
    this.takeClaim(caller, now)
    return now
  }

  /** Take or renew the caller's claim on a shared computer, or throw Busy. */
  private takeClaim(caller: Caller & { kind: 'agent' }, c: Computer) {
    // A session driving the VM directly through cua (space-lease) holds it too, until it moves to Cubicle claims.
    const mine = sessionOf(caller.agentId)
    const raw = (this.opts.rawLeases ?? rawLeases)(c.cua_id, this.now()).filter((l) => l.session !== mine)
    if (raw.length && this.ledger.claimOf(c.id)?.holder !== caller.agentId) throw new RawBusy(c, raw)
    const r = this.ledger.claim(c.id, caller.agentId, {
      now: this.now(),
      idleMs: this.claimIdleMs,
      holderGone: (h) => this.sessionInfo(h).gone,
    })
    if (!r.ok) throw new Busy(c, r.claim, this.holderName(r.claim.holder), this.now())
    return r
  }

  /**
   * Claim a shared computer for the caller: exclusive until computer_release,
   * or until it has been idle for claimIdleMs (every action renews it).
   * waitMs > 0 waits that long for another agent's claim to end. Never steals.
   */
  async claim(caller: Caller, ref: string, opts: { waitMs?: number } = {}) {
    if (caller.kind !== 'agent') throw new AdminOnly('claims are for agents; the admin uses cubicle release')
    const c = this.resolve(caller, ref)
    if (c.owner !== SHARED) return { computer: c, claim: null as Claim | null, renewed: false, waitedMs: 0 }
    const start = this.now()
    const deadline = start + Math.max(0, opts.waitMs ?? 0)
    for (;;) {
      try {
        const r = this.takeClaim(caller, this.ledger.computer(c.id)!)
        return { computer: c, claim: r.claim as Claim | null, renewed: r.renewed, waitedMs: this.now() - start }
      } catch (e) {
        if (!(e instanceof Busy || e instanceof RawBusy) || this.now() >= deadline) throw e
        await (this.opts.sleep ?? Bun.sleep)(Math.min(2000, Math.max(1, deadline - this.now())))
      }
    }
  }

  /** Give up the caller's claim (agents), or any claim (admin). */
  release(caller: Caller, ref: string): boolean {
    const c = this.resolve(caller, ref)
    if (c.owner !== SHARED) return false
    return this.ledger.releaseClaim(c.id, caller.kind === 'admin' ? null : caller.agentId)
  }

  /** Admin only: make a computer shared. holder keeps a current user (such as its old owner) holding it. */
  share(caller: Caller, ref: string, opts: { holder?: string } = {}) {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can share a computer (cubicle share)')
    if (opts.holder && !this.ledger.agent(opts.holder)) throw new Error(`no agent ${opts.holder}`)
    const c = this.resolve(caller, ref)
    this.ledger.share(c.id, { holder: opts.holder, now: this.now(), idleMs: this.claimIdleMs })
    return this.ledger.computer(c.id)!
  }

  // ---- lifecycle ----------------------------------------------------------

  /** The only way a new computer comes into existence. */
  async create(caller: Caller, name: string, opts: { backend?: string; owner?: string } = {}): Promise<Computer> {
    const owner = caller.kind === 'agent' ? caller.agentId : opts.owner
    if (!owner) throw new Error('an admin create needs an owner (--owner <agent>)')
    if (caller.kind === 'agent' && opts.owner && opts.owner !== caller.agentId) throw new AdminOnly('agents can only create computers for themselves')
    if (!NAME.test(name)) throw new Error(`bad computer name "${name}"`)
    const existing = this.ledger.computers({ owner }).find((c) => c.name === name)
    if (existing?.state === 'archived') {
      // An archived computer comes back under the same id: new VM, saved profiles restored.
      await this.locks.run(existing.id, () => this.unarchive(this.ledger.computer(existing.id)!))
      return this.ledger.computer(existing.id)!
    }
    if (existing) throw new Error(`you already have a computer named "${name}"`)
    const kind = opts.backend ?? this.opts.defaultBackend
    const backend = this.backends[kind]
    if (!backend) throw new Error(`backend ${kind} is not configured`)

    const id = newId('cmp')
    const vmName = `${this.opts.prefix ?? 'cubicle-'}${slug(name)}-${id.slice(-4)}`
    const row = this.ledger.insertComputer({
      id, name, owner, backend: kind, cua_id: null, cua_uid: null, state: 'creating',
      image: null, chromium_version: null, profiles: [], disk_paths: [],
    })
    try {
      const made = await backend.create(vmName)
      const t = await backend.connect(made.handle)
      const chromium = (await t.sh("cat /etc/cubicle/chromium-version 2>/dev/null || true")).trim() || null
      this.transports.set(id, t)
      this.ledger.updateComputer(id, {
        cua_id: made.handle, cua_uid: made.uid, image: made.image, disk_paths: made.diskPaths,
        state: 'running', chromium_version: chromium, last_used_at: new Date().toISOString(),
      })
      for (const e of made.events ?? []) this.ledger.log('cubicle', id, e.action, e.detail)
    } catch (e: any) {
      this.ledger.updateComputer(id, { state: 'unavailable', cua_id: row.cua_id ?? vmName })
      this.ledger.log(owner, id, 'create_failed', String(e?.message ?? e).slice(0, 500))
      throw e
    }
    return this.ledger.computer(id)!
  }

  /**
   * Admin only: register a VM Cubicle did not make, as it is. Reads its state
   * and identity; never starts, stops, renames, recreates or writes to it.
   * The computer is marked adopted, so erase and recreate refuse it unless
   * forceAdopted is passed.
   */
  async adopt(caller: Caller, cuaId: string, opts: AdoptOpts): Promise<Computer> {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can adopt a VM (cubicle adopt)')
    const owner = opts.owner ?? SHARED
    if (owner !== UNASSIGNED && owner !== SHARED && !this.ledger.agent(owner))
      throw new Error(`no agent ${owner}; leave --owner off to share it with every agent`)
    if (!NAME.test(opts.name)) throw new Error(`bad computer name "${opts.name}"`)
    if (this.ledger.computers({ owner }).some((c) => c.name === opts.name)) throw new Error(`${owner} already has a computer named "${opts.name}"`)
    const kind = opts.backend ?? Object.entries(this.backends).find(([, b]) => b.owns?.(cuaId))?.[0] ?? this.opts.defaultBackend
    const backend = this.backends[kind]
    if (!backend?.inspect) throw new Error(`backend ${kind} cannot adopt existing VMs`)
    const taken = this.ledger.computers().find((c) => c.cua_id === cuaId || c.cua_id === `local:${cuaId}` || `local:${c.cua_id}` === cuaId)
    if (taken) throw new Error(`${cuaId} is already in the ledger as ${taken.name} (${taken.id})`)
    const seen = await backend.inspect(cuaId)
    if (seen.status.status === 'missing') throw new Error(`no VM ${cuaId}`)
    const handle = (kind === 'cua-qemu' || kind === 'cua-lume') && !cuaId.includes(':') ? `local:${cuaId}` : cuaId
    const profiles: Profile[] = opts.profile
      ? [{
          name: opts.profile.name ?? 'default',
          path: opts.profile.path,
          sites: [...new Set(opts.profile.sites ?? [])],
          accounts: [...new Set(opts.profile.accounts ?? [])],
          last_verified_login: null,
        }]
      : []
    return this.ledger.insertComputer({
      id: newId('cmp'), name: opts.name, owner, backend: kind, cua_id: handle, cua_uid: seen.uid,
      state: seen.status.status === 'running' ? 'running' : seen.status.status === 'stopped' ? 'stopped' : 'unavailable',
      image: seen.image, chromium_version: null, profiles, disk_paths: seen.diskPaths, adopted: true,
    })
  }

  /** Run fn on the caller's computer, serialized per computer, starting it if stopped. */
  async use<T>(caller: Caller, ref: string | undefined, fn: (vm: Vm, c: Computer) => Promise<T>): Promise<T> {
    const c = this.resolve(caller, ref)
    // A shared computer is claimed on first use; busy fails here instead of queueing behind the holder.
    if (caller.kind === 'agent' && c.owner === SHARED) this.takeClaim(caller, c)
    return this.locks.run(c.id, async () => {
      const cur = this.recheck(caller, c)
      const t = await this.ensureRunning(cur)
      this.ledger.updateComputer(c.id, { last_used_at: new Date().toISOString() })
      try {
        return await fn(new Vm(t), this.ledger.computer(c.id)!)
      } finally {
        if (caller.kind === 'agent' && cur.owner === SHARED) this.ledger.claim(c.id, caller.agentId, { now: this.now(), idleMs: this.claimIdleMs })
      }
    })
  }

  /** Reconnect to the same VM. Never creates one. */
  private async ensureRunning(c: Computer): Promise<Transport> {
    if (c.state === 'archived') return this.unarchive(c)
    if (c.state === 'creating') throw new ComputerUnavailable(c, 'it is still being created')
    if (!c.cua_id) throw new ComputerUnavailable(c, 'it has no VM recorded')
    const backend = this.backend(c)
    const st = await backend.status(c.cua_id)
    if (st.status === 'missing') {
      this.transports.delete(c.id)
      this.ledger.updateComputer(c.id, { state: 'unavailable' })
      this.ledger.log('cubicle', c.id, 'unavailable', `${c.cua_id} no longer exists`)
      throw new ComputerUnavailable(c, `its VM ${c.cua_id} no longer exists`)
    }
    if (st.status === 'unreachable') {
      this.transports.delete(c.id)
      throw new ComputerUnavailable(c, st.detail)
    }
    if (c.cua_uid && st.uid && st.uid !== c.cua_uid) {
      this.transports.delete(c.id)
      this.ledger.updateComputer(c.id, { state: 'unavailable' })
      throw new ComputerUnavailable(c, `a different VM now carries the name ${c.cua_id} (expected ${c.cua_uid}, found ${st.uid})`)
    }
    if (st.status === 'stopped') {
      this.transports.delete(c.id)
      try {
        await backend.start(c.cua_id)
      } catch (e: any) {
        const why = `it would not start: ${String(e?.message ?? e).slice(0, 300)}`
        this.ledger.updateComputer(c.id, { state: 'unavailable' })
        this.ledger.log('cubicle', c.id, 'unavailable', why)
        throw new ComputerUnavailable(c, why)
      }
      this.ledger.log('cubicle', c.id, 'started', c.cua_id)
    }
    let t = this.transports.get(c.id)
    if (!t) {
      try {
        t = await backend.connect(c.cua_id)
      } catch (e: any) {
        const why = `its VM ${c.cua_id} is on but the guest does not answer: ${String(e?.message ?? e).slice(0, 300)}`
        this.ledger.updateComputer(c.id, { state: 'unavailable' })
        this.ledger.log('cubicle', c.id, 'unavailable', why)
        throw new ComputerUnavailable(c, why)
      }
      this.transports.set(c.id, t)
    }
    if (c.state !== 'running') this.ledger.updateComputer(c.id, { state: 'running' })
    return t
  }

  async start(caller: Caller, ref?: string) {
    const c = this.resolve(caller, ref)
    if (caller.kind === 'agent' && c.owner === SHARED) this.takeClaim(caller, c)
    await this.locks.run(c.id, () => this.ensureRunning(this.recheck(caller, c)))
    return this.ledger.computer(c.id)!
  }

  /** Power off, keeping the disk. */
  async stop(caller: Caller, ref?: string, opts: { actor?: string; reason?: string; sleep?: boolean } = {}) {
    const c = this.resolve(caller, ref)
    if (caller.kind === 'agent' && c.owner === SHARED) this.takeClaim(caller, c)
    await this.locks.run(c.id, async () => {
      const cur = this.recheck(caller, c)
      if (cur.state === 'archived') return
      const backend = this.backend(cur)
      const suspend = opts.sleep && backend.suspend
      if (cur.cua_id) await (suspend ? backend.suspend!(cur.cua_id, { adopted: cur.adopted }) : backend.stop(cur.cua_id, { adopted: cur.adopted }))
      this.transports.delete(c.id)
      this.ledger.updateComputer(c.id, { state: 'stopped' })
      this.ledger.log(opts.actor ?? actorName(caller), c.id, 'stopped', `${suspend ? 'suspended' : ''}${suspend && opts.reason ? ': ' : ''}${opts.reason ?? ''}`)
    })
    return this.ledger.computer(c.id)!
  }

  /** The newest saved profile archive of a computer whose file still exists. */
  latestProfileArchive(computerId: string) {
    return this.ledger
      .backups(computerId)
      .filter((b) => (b.manifest as any).kind === 'profiles' && b.path && existsSync(b.path))
      .at(-1) ?? null
  }

  /**
   * Admin only (the lifecycle sweep): save the computer's browser profiles as
   * an encrypted archive, then delete its VM and disk. The ledger keeps it as
   * archived; using or creating it by name later restores it. Shared and
   * adopted computers are never archived. Nothing is deleted unless the
   * archive was written and reads back with every profile in it.
   */
  async archive(caller: Caller, ref: string, opts: { reason?: string } = {}) {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can archive computers')
    const c = this.resolve(caller, ref)
    if (c.adopted || c.owner === SHARED) throw new AdoptedProtected(`${c.name} (${c.id}) is adopted or shared; it is never archived`)
    if (c.state === 'archived') return c
    const backend = this.backend(c)
    await this.locks.run(c.id, async () => {
      const cur = this.recheck(caller, c)
      if (!cur.cua_id) throw new ComputerUnavailable(cur, 'it has no VM recorded')
      const st = await backend.status(cur.cua_id)
      if (st.status === 'missing' || st.status === 'unreachable')
        throw new ComputerUnavailable(cur, st.status === 'missing' ? 'its VM no longer exists, so its profiles cannot be saved' : st.detail)
      const wasStopped = st.status === 'stopped'
      let saved: { id: string; path: string } | null = null
      try {
        if (wasStopped) await backend.start(cur.cua_id)
        this.transports.delete(c.id)
        const t = await backend.connect(cur.cua_id)
        await closeBrowsers(t)
        const dirs = await findProfiles(t, cur.profiles.map((p) => p.path))
        if (dirs.length) {
          const id = newId('bak')
          const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
          const res = await exportProfiles(t, dirs, join(archiveRoot(), c.id, `${stamp}-${id}.tar.gz.age`))
          const names = await listArchive(res.path)
          for (const d of dirs) if (!names.some((n) => n.replace(/\/$/, '') === d || n.startsWith(d + '/'))) throw new Error(`the archive is missing ${d}`)
          this.ledger.insertBackup({
            id, computer_id: c.id, path: res.path, created_at: new Date(this.now()).toISOString(), bytes: res.bytes, clone: false,
            manifest: { kind: 'profiles', reason: opts.reason ?? 'archive', encrypted: 'age', profiles: dirs, cookie_rows: res.cookie_rows, members: names.length, computer: { id: c.id, name: c.name, owner: c.owner, profiles: c.profiles } },
          })
          saved = { id, path: res.path }
        }
        await backend.stop(cur.cua_id)
      } catch (e) {
        if (wasStopped) await backend.stop(cur.cua_id).catch(() => {})
        this.ledger.log('cubicle', c.id, 'archive_failed', String((e as any)?.message ?? e).slice(0, 500))
        throw e
      }
      await backend.destroy(cur.cua_id)
      this.transports.delete(c.id)
      this.ledger.updateComputer(c.id, { state: 'archived', disk_paths: [], cua_id: null, cua_uid: null })
      this.ledger.log('cubicle', c.id, 'archived', `${cur.cua_id} deleted${opts.reason ? ` (${opts.reason})` : ''}; profiles: ${saved ? saved.path : 'none found'}`)
    })
    return this.ledger.computer(c.id)!
  }

  /** A new VM for an archived computer, with its newest saved profiles put back. Same Cubicle id and owner. */
  private async unarchive(c: Computer): Promise<Transport> {
    const backend = this.backend(c)
    const vmName = `${this.opts.prefix ?? 'cubicle-'}${slug(c.name)}-${randomBytes(2).toString('hex')}`
    const b = this.latestProfileArchive(c.id)
    this.ledger.updateComputer(c.id, { state: 'creating' })
    let made: Awaited<ReturnType<Backend['create']>> | null = null
    try {
      made = await backend.create(vmName)
      const t = await backend.connect(made.handle)
      if (b) await importProfiles(t, b.path)
      const chromium = (await t.sh('cat /etc/cubicle/chromium-version 2>/dev/null || true')).trim() || null
      this.transports.set(c.id, t)
      this.ledger.updateComputer(c.id, {
        cua_id: made.handle, cua_uid: made.uid, image: made.image, disk_paths: made.diskPaths, state: 'running',
        chromium_version: chromium ?? c.chromium_version, last_used_at: new Date(this.now()).toISOString(),
      })
      for (const e of made.events ?? []) this.ledger.log('cubicle', c.id, e.action, e.detail)
      this.ledger.log('cubicle', c.id, 'unarchived', `${made.handle}; profiles from ${b ? b.path : 'nothing saved'}`)
      return t
    } catch (e) {
      if (made) await backend.destroy(made.handle).catch(() => {})
      this.ledger.updateComputer(c.id, { state: 'archived', cua_id: null, cua_uid: null, disk_paths: [] })
      this.ledger.log('cubicle', c.id, 'unarchive_failed', String((e as any)?.message ?? e).slice(0, 500))
      throw e
    }
  }

  /**
   * Deletes the VM and its disk. Backups are kept. confirm must repeat the
   * computer's id or name. An adopted computer also needs forceAdopted, which
   * only the admin can pass.
   */
  async erase(caller: Caller, ref: string, confirm: string, opts: { forceAdopted?: boolean } = {}) {
    const c = this.resolve(caller, ref)
    if (caller.kind === 'agent' && c.owner === SHARED)
      throw new AdoptedProtected(`${c.name} (${c.id}) is a shared computer; agents cannot erase it`)
    if (c.adopted && !(opts.forceAdopted && caller.kind === 'admin'))
      throw new AdoptedProtected(`${c.name} (${c.id}) is an adopted VM (${c.cua_id}); erase refuses it without --force-adopted`)
    if (confirm !== c.id && confirm !== c.name)
      throw new Error(`erase deletes ${c.name} (${c.id}) and its disk for good; repeat its id or name to confirm`)
    await this.locks.run(c.id, async () => {
      this.recheck(caller, c)
      if (c.cua_id) await this.backend(c).destroy(c.cua_id, { adopted: c.adopted })
      this.transports.delete(c.id)
      this.ledger.updateComputer(c.id, { state: 'erased', disk_paths: [] })
      this.ledger.log(actorName(caller), c.id, 'erased', c.cua_id ?? '')
    })
  }

  /** Manual ownership change. Admin only: there is deliberately no MCP tool for this. */
  reassign(caller: Caller, ref: string, toAgent: string) {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can reassign computers (cubicle reassign)')
    if (toAgent === SHARED) return this.share(caller, ref)
    if (toAgent !== UNASSIGNED && !this.ledger.agent(toAgent)) throw new Error(`no agent ${toAgent}; known: ${this.ledger.agents().map((a) => a.id).join(', ')}`)
    const c = this.resolve(caller, ref)
    this.ledger.reassign(c.id, toAgent)
    return this.ledger.computer(c.id)!
  }

  // ---- browser profiles ---------------------------------------------------

  /** Record that a profile exists on a computer, and optionally what it is signed into. */
  noteProfile(caller: Caller, ref: string | undefined, name: string, patch: Partial<Omit<Profile, 'name' | 'path'>> & { path?: string } = {}) {
    const c = this.resolve(caller, ref)
    if (caller.kind === 'agent' && c.owner === SHARED) this.takeClaim(caller, c)
    const profiles = [...c.profiles]
    let p = profiles.find((x) => x.name === name)
    if (!p) {
      p = { name, path: patch.path ?? `/home/cua/.cubicle/profiles/${name}`, sites: [], accounts: [], last_verified_login: null }
      profiles.push(p)
    }
    if (patch.sites) p.sites = [...new Set([...p.sites, ...patch.sites])]
    if (patch.accounts) p.accounts = [...new Set([...p.accounts, ...patch.accounts])]
    if (patch.last_verified_login !== undefined) p.last_verified_login = patch.last_verified_login
    this.ledger.updateComputer(c.id, { profiles })
    return p
  }

  // ---- disaster recovery --------------------------------------------------

  /** Full-disk backup. The computer is stopped for a consistent copy, then started again if it was running. */
  async backup(caller: Caller, ref?: string, opts: { leaveStopped?: boolean } = {}) {
    const c = this.resolve(caller, ref)
    const backend = this.backend(c)
    if (!backend.backup) throw new Error(`backend ${c.backend} has no disk backups`)
    return this.locks.run(c.id, async () => {
      this.recheck(caller, c)
      if (!c.cua_id) throw new ComputerUnavailable(c, 'it has no VM recorded')
      const st = await backend.status(c.cua_id)
      if (st.status === 'missing' || st.status === 'unreachable')
        throw new ComputerUnavailable(c, st.status === 'missing' ? 'its VM no longer exists' : st.detail)
      const wasRunning = st.status === 'running'
      if (wasRunning) {
        await backend.stop(c.cua_id, { adopted: c.adopted })
        this.transports.delete(c.id)
        this.ledger.updateComputer(c.id, { state: 'stopped' })
      }
      const id = newId('bak')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      try {
        const res = await backend.backup!(c.cua_id, join(backupRoot(), c.id, `${stamp}-${id}`), { adopted: c.adopted })
        const b = { id, computer_id: c.id, path: res.path, created_at: new Date().toISOString(), bytes: res.bytes, clone: res.clone, manifest: { ...res.manifest, computer: { id: c.id, name: c.name, owner: c.owner, profiles: c.profiles } } }
        this.ledger.insertBackup(b)
        return b
      } finally {
        if (wasRunning && !opts.leaveStopped) {
          await backend.start(c.cua_id)
          this.ledger.updateComputer(c.id, { state: 'running' })
        }
      }
    })
  }

  /**
   * Admin only: record a backup made outside Cubicle (for example a copy taken
   * before adopting a VM). Uses the directory's manifest.json when it has one.
   */
  registerBackup(caller: Caller, ref: string, dir: string, opts: { clone?: boolean } = {}) {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can register backups')
    const c = this.resolve(caller, ref)
    const path = resolvePath(dir)
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`no backup directory ${path}`)
    if (this.ledger.backups(c.id).some((b) => b.path === path)) throw new Error(`${path} is already registered`)
    const mf = join(path, 'manifest.json')
    const manifest = existsSync(mf) ? JSON.parse(readFileSync(mf, 'utf8')) : { external: true }
    const b = {
      id: newId('bak'), computer_id: c.id, path, created_at: manifest.created_at ?? statSync(path).birthtime.toISOString(),
      bytes: Number(manifest.bytes ?? dirBytes(path)), clone: opts.clone ?? !!manifest.clone,
      manifest: { ...manifest, registered: true, computer: { id: c.id, name: c.name, owner: c.owner, profiles: c.profiles } },
    }
    this.ledger.insertBackup(b)
    return b
  }

  /**
   * Admin only. If the backed-up computer's VM is gone (erased or missing), it
   * comes back under the same Cubicle id and owner. Otherwise asName makes a
   * new computer for the same owner.
   */
  async restore(caller: Caller, backupId: string, opts: { asName?: string; owner?: string } = {}) {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can restore backups (cubicle restore)')
    const b = this.ledger.backup(backupId)
    if (!b) throw new Error(`no backup ${backupId}`)
    const orig = this.ledger.computer(b.computer_id)
    const kind = orig?.backend ?? this.opts.defaultBackend
    const backend = this.backends[kind]
    if (!backend?.restore) throw new Error(`backend ${kind} cannot restore`)
    const gone = orig && (orig.state === 'erased' || orig.state === 'unavailable') && !opts.asName
    const owner = opts.owner ?? orig?.owner ?? (b.manifest as any).computer?.owner
    if (!owner) throw new Error('restore needs --owner')
    if (!gone && !opts.asName) throw new Error(`${orig?.name ?? b.computer_id} still exists; pass --as <new name> to restore a copy beside it`)

    const id = gone ? orig!.id : newId('cmp')
    const name = gone ? orig!.name : opts.asName!
    if (!gone && this.ledger.computers({ owner }).some((c) => c.name === name)) throw new Error(`${owner} already has a computer named "${name}"`)
    const vmName = `${this.opts.prefix ?? 'cubicle-'}${slug(name)}-${randomBytes(2).toString('hex')}`
    const made = await backend.restore(b.path, vmName)
    const profiles = orig?.profiles ?? (b.manifest as any).computer?.profiles ?? []
    if (gone) {
      this.transports.delete(id)
      this.ledger.updateComputer(id, { cua_id: made.handle, cua_uid: made.uid, disk_paths: made.diskPaths, state: 'running', image: made.image })
    } else {
      this.ledger.insertComputer({
        id, name, owner, backend: kind, cua_id: made.handle, cua_uid: made.uid, state: 'running',
        image: made.image, chromium_version: orig?.chromium_version ?? null, profiles, disk_paths: made.diskPaths,
      })
    }
    this.ledger.log('admin', id, 'restored', `${b.id} -> ${made.handle}`)
    return this.ledger.computer(id)!
  }

  /** Admin only: replace the compute, keep the data. Backup, delete the VM, restore into the same Cubicle id. */
  async recreate(caller: Caller, ref: string, confirm: string, opts: { forceAdopted?: boolean } = {}) {
    if (caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can recreate computers')
    const c = this.resolve(caller, ref)
    if (c.adopted && !opts.forceAdopted)
      throw new AdoptedProtected(`${c.name} (${c.id}) is an adopted VM (${c.cua_id}); recreate refuses it without --force-adopted`)
    if (confirm !== c.id && confirm !== c.name) throw new Error(`recreate replaces the VM of ${c.name}; repeat its id or name to confirm`)
    const b = await this.backup(caller, c.id, { leaveStopped: true })
    await this.erase(caller, c.id, c.id, opts)
    return this.restore(caller, b.id)
  }
}
