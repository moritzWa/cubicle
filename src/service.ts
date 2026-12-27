/**
 * The computer service: every action on a computer goes through here, and this
 * is where ownership is enforced. Agents only ever see and touch computers they
 * own, plus shared computers, which one agent at a time holds by claim. Computers are never replaced silently: a stopped one is started, a
 * missing or unreachable one is an error that names it. New computers only come
 * from an explicit create; disks are only deleted by a confirmed erase.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { Ledger, StaleFence, newId, SHARED, UNASSIGNED, type Claim, type Computer, type Identity, type Operation, type Profile, type Project, type RetireState, type Version, type VersionKind } from './ledger'
import { ComputerLocks, type Lease } from './locks'
import { holdFor, type HoldDecision } from './holds'
import { actorName, opencodeSessionInfo, type Caller } from './identity'
import { ComputerUnavailable, type Backend, type Transport } from './backend/types'
import { Vm } from './vm'
import { rawLeases, sessionOf, type RawLease } from './signals'
import { ViewerRegistry, type ViewerRecord } from './viewers'
import { backupRoot } from './paths'
import {
  BrowserWontClose, WORK_DIR, archiveRoot, checkBundle, checkProfileDbs, closeBrowsers, closeProfileBrowsers, exportProfiles, findProfiles, guestHasFiles, identityRoot,
  importProfiles, listArchive, out as guestRun, prepareWorkspace, relToHome, restoreBundle, sha256File, strayFiles, workspaceRoot,
} from './profiles'

export class NotYours extends Error {}
/** finish or checkpoint refused before anything changed; the reason says what to do. */
export class Blocked extends Error {
  constructor(readonly computer: Computer, readonly reason: string) {
    super(`${computer.name} is not safe to retire: ${reason}`)
  }
}
/** The computer is being checkpointed and retired; no new work starts on it. */
export class Retiring extends Error {}
/** Files outside the workspace: finishing would lose them. */
export class StrayFiles extends Error {}
/** Tests throw this from a fault hook to stand for the process dying at that point: no cleanup, no failure record. */
export class InjectedCrash extends Error {}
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
  /** Crash or delay injection at the named boundaries of checkpoint and retirement (tests). */
  fault?: (point: string, ctx: { computer: string }) => void | Promise<void>
  /** How long superseded identity generations are kept. Default 7 days (CUBICLE_RETENTION_MS). */
  retentionMs?: number
  /** The migration hold decision for a computer (src/holds.ts). Default: holdFor on its VM handle and identity. */
  holdCheck?: (c: Computer) => HoldDecision
}

export const DAY_MS = 86_400_000
export const DEFAULT_TAKEOVER_MIN = 30
export const MAX_TAKEOVER_MIN = 240

/**
 * The default migration hold check. A computer made from an identity or project
 * (not adopted, not shared), or any computer this Cubicle made itself, is ephemeral: the snapshot inventory cannot list a VM
 * made after it, so an unlisted one is not held. A listed one, a stale file or a
 * changed VM identity still hold (src/holds.ts).
 */
export const holdCheckFor = (file?: string) => (c: Computer): HoldDecision =>
  holdFor(c.cua_id ?? c.name, { uid: c.cua_uid, file, ephemeral: !c.adopted && c.owner !== SHARED && !!(c.disposable || c.identity_id || c.project_id) })

/** Chromium profiles open in the same or a newer major version, never an older one. Returns why not, or null. */
export function incompatible(saved: string | null | undefined, runtime: string | null | undefined): string | null {
  const major = (v?: string | null) => Number(v?.match(/^(\d+)\./)?.[1] ?? NaN)
  const a = major(saved)
  const b = major(runtime)
  if (Number.isNaN(a) || Number.isNaN(b)) return null
  return b < a ? `the saved profile was written by Chromium ${saved} and this computer has the older ${runtime}` : null
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'computer'
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,47}$/

export class Cubicle {
  readonly locks: ComputerLocks
  private transports = new Map<string, Transport>()
  /** Takeover URLs in force: owned by the agent they were issued to, expiring, revocable, ended with the computer. */
  readonly viewers = new ViewerRegistry(() => this.now())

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
    if (now.retire_state && now.retire_state !== 'active' && now.retire_state !== 'retained')
      throw new Retiring(`${now.name} is being saved and retired (${now.retire_state}); no new work can start on it. Create another computer from the same identity if you need one.`)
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

  /**
   * The only way a new computer comes into existence. With an identity, the
   * computer starts from a private copy of that identity's newest saved
   * generation (restored before any browser starts); with a project, its
   * saved workspace is restored into ~/work. Neither: the plain empty computer.
   */
  async create(caller: Caller, name: string, opts: { backend?: string; owner?: string; identity?: string; project?: string } = {}): Promise<Computer> {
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

    // Authorize and check the saved state before a VM is made: no grant, no usable generation, no computer.
    let idn: Identity | null = null
    let ver: Version | null = null
    let proj: Project | null = null
    let wsv: Version | null = null
    if (opts.identity || opts.project) {
      if (kind === 'e2b' || kind === 'cua-lume') throw new Error('identities and project workspaces are for the Linux Chromium computers')
      if (opts.identity) {
        idn = this.identityFor(caller, opts.identity)
        ver = await this.usableDefault('identity', idn.id, idn.label)
      }
      if (opts.project) {
        proj = this.projectFor(caller, opts.project, { create: true })
        wsv = await this.usableDefault('workspace', proj.id, proj.label)
      }
    }

    const id = newId('cmp')
    const vmName = `${this.opts.prefix ?? 'cubicle-'}${slug(name)}-${id.slice(-4)}`
    const row = this.ledger.insertComputer({
      id, name, owner, backend: kind, cua_id: null, cua_uid: null, state: 'creating',
      image: null, chromium_version: null, profiles: [], disk_paths: [],
      identity_id: idn?.id ?? null, base_version: ver?.id ?? null, project_id: proj?.id ?? null, disposable: true,
    })
    const branch = idn ? this.ledger.createBranch({ identity_id: idn.id, base_version: ver?.id ?? null, runtime_id: id, agent_id: owner }) : null
    if (branch) this.ledger.updateComputer(id, { branch_id: branch.id })
    let made: Awaited<ReturnType<Backend['create']>> | null = null
    try {
      made = await backend.create(vmName)
      const t = await backend.connect(made.handle)
      const chromium = (await t.sh("cat /etc/cubicle/chromium-version 2>/dev/null || true")).trim() || null
      this.transports.set(id, t)
      let profiles: Profile[] = []
      if (idn || proj) {
        const why = ver ? incompatible(ver.browser_version, chromium) : null
        if (why) throw new Error(`${why}; create the computer from a newer image or keep using an older one`)
        await prepareWorkspace(t)
        if (ver && ver.profiles.length) {
          await restoreBundle(t, ver.bundle_path!, (ver.manifest.dirs as string[]) ?? [], ver.sha256)
          profiles = ver.profiles.map((p) => ({ ...p, path: p.path.replace(/^~/, t.home) }))
        }
        if (wsv) await restoreBundle(t, wsv.bundle_path!, [WORK_DIR], wsv.sha256)
      } else {
        try {
          await prepareWorkspace(t)
        } catch (e: any) {
          this.ledger.log('cubicle', id, 'workspace_prepare_failed', String(e?.message ?? e).slice(0, 200))
        }
      }
      this.ledger.updateComputer(id, {
        cua_id: made.handle, cua_uid: made.uid, image: made.image, disk_paths: made.diskPaths,
        state: 'running', chromium_version: chromium, last_used_at: new Date().toISOString(), profiles,
      })
      for (const e of made.events ?? []) this.ledger.log('cubicle', id, e.action, e.detail)
      if (idn || proj) this.ledger.log(owner, id, 'checked_out', `${idn ? `identity ${idn.id} g${ver?.generation ?? 'none'}` : ''}${idn && proj ? ', ' : ''}${proj ? `project ${proj.id}` : ''}`)
    } catch (e: any) {
      if (idn || proj) {
        // Nothing of value is on a computer that never finished its restore: remove it rather than leave a half-restored one.
        if (made) await backend.destroy(made.handle).catch(() => {})
        this.transports.delete(id)
        if (branch) this.ledger.closeBranch(branch.id)
        this.ledger.updateComputer(id, { state: 'erased', cua_id: made?.handle ?? row.cua_id ?? vmName, disk_paths: [] })
        this.ledger.log(owner, id, 'create_failed', String(e?.message ?? e).slice(0, 500))
        throw e
      }
      // A backend that cleaned up after itself left no VM: do not keep a dead computer holding the name.
      const gone = !made && (await backend.status(vmName).then((s) => s.status === 'missing', () => false))
      this.ledger.updateComputer(id, { state: gone ? 'erased' : 'unavailable', cua_id: row.cua_id ?? vmName })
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
    // Save while it is still up: the next boot can fail. The sweep (sleep) checkpoints by itself.
    if (!opts.sleep && (c.identity_id || c.project_id) && c.cua_id && (await this.backend(c).status(c.cua_id)).status === 'running') {
      await this.checkpoint(caller, c.id, { actor: opts.actor }).catch((e) =>
        this.ledger.log(opts.actor ?? actorName(caller), c.id, 'checkpoint_failed', String(e?.message ?? e).slice(0, 300)),
      )
    }
    await this.locks.run(c.id, async () => {
      const cur = this.recheck(caller, c)
      if (cur.state === 'archived') return
      const backend = this.backend(cur)
      const suspend = opts.sleep && backend.suspend
      this.viewers.revokeComputer(c.id)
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
    this.assertNotHeld(c, 'archived')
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
        // Project files in ~/work go with the profiles: archiving must not lose them.
        if (dirs.length && (await guestHasFiles(t, WORK_DIR))) dirs.push(WORK_DIR)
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
      this.viewers.revokeComputer(c.id)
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
      this.viewers.revokeComputer(c.id)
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

  // ---- identities and project workspaces -----------------------------------

  private get retentionMs() {
    return this.opts.retentionMs ?? (Number(process.env.CUBICLE_RETENTION_MS) || 7 * DAY_MS)
  }

  private async fault(point: string, c: Computer) {
    await this.opts.fault?.(point, { computer: c.id })
  }

  private holdDecision(c: Computer): HoldDecision {
    // Native QEMU computers are not part of the legacy Cua migration inventory, which cannot list them.
    if (c.backend === 'qemu') return { held: false, verdict: 'migratable', reasons: ['native QEMU computer'] }
    return (this.opts.holdCheck ?? holdCheckFor())(c)
  }

  /** Refuse a held, stale or unlisted VM (src/holds.ts fails closed). */
  assertNotHeld(c: Computer, verb: string) {
    const d = this.holdDecision(c)
    if (d.held) throw new Blocked(c, `${verb} refused: held by the migration inventory (${d.verdict}): ${d.reasons.join('; ')}`)
  }

  private visibleSubjects(kind: VersionKind, caller: Caller): any[] {
    return this.ledger.subjectsFor(kind, caller.kind === 'admin' ? null : caller.agentId)
  }

  /**
   * An identity or project by id or label among those the caller was granted.
   * One that exists but was not granted answers exactly like one that does
   * not exist, so agents cannot discover each other's by probing.
   */
  private pickSubject(kind: VersionKind, caller: Caller, ref: string, need: 'use' | 'owner' = 'use'): any {
    const noun = kind === 'identity' ? 'identity' : 'project'
    const mine = this.visibleSubjects(kind, caller)
    const hits = mine.filter((s) => s.id === ref || s.label === ref)
    if (hits.length > 1) throw new NotYours(`"${ref}" is ambiguous (${hits.map((h) => h.id).join(', ')}); use the id`)
    if (!hits.length) throw new NotYours(`No ${noun} "${ref}" among yours. Yours: ${mine.map((s) => s.label).join(', ') || '(none)'}.`)
    const s = hits[0]
    if (need === 'owner' && caller.kind === 'agent' && this.ledger.roleOf(kind, s.id, caller.agentId) !== 'owner')
      throw new NotYours(`You may use ${noun} "${s.label}" but only its owner can change who else may.`)
    return s
  }

  identityFor(caller: Caller, ref: string, need: 'use' | 'owner' = 'use'): Identity {
    return this.pickSubject('identity', caller, ref, need)
  }

  projectFor(caller: Caller, ref: string, opts: { create?: boolean; need?: 'use' | 'owner' } = {}): Project {
    try {
      return this.pickSubject('workspace', caller, ref, opts.need)
    } catch (e) {
      if (opts.create && e instanceof NotYours && /^No project/.test(e.message)) return this.createProject(caller, ref)
      throw e
    }
  }

  private subjectOwner(caller: Caller, owner?: string) {
    const o = caller.kind === 'agent' ? caller.agentId : owner
    if (!o) throw new Error('an admin needs --owner <agent>')
    if (caller.kind === 'agent' && owner && owner !== caller.agentId) throw new AdminOnly('agents can only create these for themselves')
    return o
  }

  createIdentity(caller: Caller, label: string, opts: { owner?: string } = {}): Identity {
    if (!NAME.test(label)) throw new Error(`bad identity name "${label}"`)
    const owner = this.subjectOwner(caller, opts.owner)
    if (this.ledger.subjectsFor('identity', owner).some((s: any) => s.label === label)) throw new Error(`you already have an identity named "${label}"`)
    return this.ledger.createSubject('identity', label, owner, this.retentionMs) as Identity
  }

  createProject(caller: Caller, label: string, opts: { owner?: string } = {}): Project {
    if (!NAME.test(label)) throw new Error(`bad project name "${label}"`)
    const owner = this.subjectOwner(caller, opts.owner)
    if (this.ledger.subjectsFor('workspace', owner).some((s: any) => s.label === label)) throw new Error(`you already have a project named "${label}"`)
    return this.ledger.createSubject('workspace', label, owner, this.retentionMs) as Project
  }

  /** Let another agent use an identity or project. Only its owner (or the admin) can; '*' (every agent) is admin only. */
  grantAccess(caller: Caller, kind: VersionKind, ref: string, toAgent: string) {
    const s = this.pickSubject(kind, caller, ref, 'owner')
    if (toAgent === '*' && caller.kind !== 'admin') throw new AdminOnly('only the owner of this machine can grant access to every agent')
    if (toAgent !== '*' && !this.ledger.agent(toAgent)) throw new Error(`no agent ${toAgent}`)
    this.ledger.grant(kind, s.id, toAgent, 'use', actorName(caller))
    return s
  }

  revokeAccess(caller: Caller, kind: VersionKind, ref: string, fromAgent: string) {
    const s = this.pickSubject(kind, caller, ref, 'owner')
    if (fromAgent === s.owner) throw new Error('the owner keeps access')
    this.ledger.revoke(kind, s.id, fromAgent, actorName(caller))
    return s
  }

  /** What the caller may see of its identities: labels, counts and generations, never paths or contents. */
  listIdentities(caller: Caller) {
    return this.visibleSubjects('identity', caller).map((s: Identity) => {
      const vs = this.ledger.versions('identity', s.id)
      const d = vs.find((v) => v.id === s.default_version)
      return {
        id: s.id, label: s.label, role: caller.kind === 'admin' ? 'admin' : this.ledger.roleOf('identity', s.id, caller.agentId),
        default_generation: d?.generation ?? null, saved_at: d?.created_at ?? null, versions_kept: vs.length, retention_days: s.retention_ms / DAY_MS,
        profiles: d?.profiles.map((p) => ({ name: p.name, sites: p.sites, accounts: p.accounts })) ?? [],
      }
    })
  }

  listProjects(caller: Caller) {
    return this.visibleSubjects('workspace', caller).map((s: Project) => {
      const vs = this.ledger.versions('workspace', s.id)
      const d = vs.find((v) => v.id === s.default_version)
      return { id: s.id, label: s.label, default_generation: d?.generation ?? null, saved_at: d?.created_at ?? null, versions_kept: vs.length }
    })
  }

  /** Saved generations of an identity or project, newest checkpoint first: metadata only. */
  versionsOf(caller: Caller, kind: VersionKind, ref: string) {
    const s = this.pickSubject(kind, caller, ref)
    return this.ledger
      .versions(kind, s.id, { discarded: true })
      .reverse()
      .map((v) => ({
        generation: v.generation, state: v.state, is_default: s.default_version === v.id, saved_at: v.created_at, bytes: v.bytes,
        kept_until: v.retention_deadline ? new Date(v.retention_deadline).toISOString() : null, branch: v.branch_id,
      }))
  }

  /** The newest saved generation, checked on disk. A recorded default whose file is missing or altered is an error, never an empty start. */
  private async usableDefault(kind: VersionKind, subjectId: string, label: string): Promise<Version | null> {
    const v = this.ledger.defaultVersion(kind, subjectId)
    if (!v) {
      if (this.ledger.versions(kind, subjectId, { discarded: true }).length)
        throw new Error(`"${label}" has saved history but no usable newest generation; nothing was opened. Ask the owner of this machine (cubicle identity versions).`)
      return null
    }
    if (!v.bundle_path || !existsSync(v.bundle_path))
      throw new Error(`"${label}" generation ${v.generation} is recorded but its saved file is missing; refusing to open an empty one. Ask the owner of this machine to recover it (docs/recovery.md).`)
    if ((await sha256File(v.bundle_path)) !== v.sha256)
      throw new Error(`"${label}" generation ${v.generation} does not match its recorded checksum (corrupt or replaced); refusing to open it.`)
    return v
  }

  /** Bind a computer that was made the plain way to an identity and/or project, so it can be saved. */
  private bind(caller: Caller, c: Computer, opts: { identity?: string; project?: string }): Computer {
    let cur = c
    if (opts.identity) {
      const have = cur.identity_id ? this.ledger.identity(cur.identity_id) : null
      if (have && have.label !== opts.identity && have.id !== opts.identity) throw new Error(`${c.name} is already bound to identity "${have.label}"`)
      if (!have) {
        const existing = this.visibleSubjects('identity', caller).find((s: any) => s.id === opts.identity || s.label === opts.identity)
        const idn = existing ? this.identityFor(caller, opts.identity) : this.createIdentity(caller, opts.identity, { owner: c.owner })
        const br = this.ledger.createBranch({ identity_id: idn.id, base_version: null, runtime_id: c.id, agent_id: c.owner })
        this.ledger.updateComputer(c.id, { identity_id: idn.id, branch_id: br.id })
      }
    }
    if (opts.project) {
      const have = cur.project_id ? this.ledger.project(cur.project_id) : null
      if (have && have.label !== opts.project && have.id !== opts.project) throw new Error(`${c.name} is already bound to project "${have.label}"`)
      if (!have) this.ledger.updateComputer(c.id, { project_id: this.projectFor(caller, opts.project, { create: true }).id })
    }
    return this.ledger.computer(c.id)!
  }

  private guardSaveable(c: Computer) {
    if (c.owner === SHARED || c.adopted) throw new AdoptedProtected(`${c.name} (${c.id}) is adopted or shared; it is never saved and retired`)
    if (c.backend === 'cua-lume' || c.backend === 'e2b') throw new Blocked(c, 'macOS and cloud computers keep their own state; identities and finish are for the Linux Chromium computers')
  }

  private setRetire(id: string, state: RetireState, reason: string | null = null, actor = 'cubicle') {
    this.ledger.updateComputer(id, { retire_state: state, retire_reason: reason })
    this.ledger.log(actor, id, `retire_${state}`, reason ?? '')
  }

  private summary(c: Computer, op: Operation | null, note = '') {
    const saved: Record<string, unknown> = {}
    const iv = op?.version_id ? this.ledger.version('identity', op.version_id) : null
    const wv = op?.workspace_version_id ? this.ledger.version('workspace', op.workspace_version_id) : null
    if (iv)
      saved.identity = {
        label: this.ledger.identity(iv.subject_id)?.label, generation: iv.generation, is_default: this.ledger.identity(iv.subject_id)?.default_version === iv.id,
        ...(iv.manifest.session_cookies === false ? { session_cookies: 'not saved: this computer predates the session-restore policy; cookies without an expiry were not kept' } : {}),
      }
    if (wv) saved.workspace = { label: this.ledger.project(wv.subject_id)?.label, generation: wv.generation, is_default: this.ledger.project(wv.subject_id)?.default_version === wv.id }
    return { computer: c.name, state: c.retire_state ?? 'active', reason: c.retire_reason ?? null, saved, note }
  }

  /**
   * Save this computer's browser identity and project files as a new
   * generation, without retiring it. Closes the browser (verified); the next
   * browser tool call opens it again.
   */
  async checkpoint(caller: Caller, ref: string | undefined, opts: { identity?: string; project?: string; actor?: string } = {}) {
    const c0 = this.resolve(caller, ref)
    this.guardSaveable(c0)
    const actor = opts.actor ?? actorName(caller)
    const c = this.bind(caller, c0, opts)
    if (!c.identity_id && !c.project_id) throw new Blocked(c, 'no identity or project is bound; pass identity or project to say where to save')
    const op = this.ledger.beginOp({ kind: 'checkpoint', computer_id: c.id, identity_id: c.identity_id ?? null, project_id: c.project_id ?? null, actor, state: 'checkpointing' })
    try {
      await this.locks.run(c.id, async (lease) => {
        this.recheck(caller, c)
        await this.saveState(c, op, lease, { final: 'done', retiring: false })
      })
    } catch (e) {
      if (!(e instanceof InjectedCrash)) this.ledger.updateOp(op.id, { state: 'failed', detail: String((e as any)?.message ?? e).slice(0, 300) })
      throw e
    }
    return this.summary(this.ledger.computer(c.id)!, this.ledger.op(op.id))
  }

  private retiredMatch(caller: Caller, ref: string) {
    return this.ledger
      .computers({ includeErased: true })
      .find((c) => c.retire_state === 'retired' && (c.id === ref || c.name === ref) && (caller.kind === 'admin' || c.owner === caller.agentId))
  }

  /** Why this computer may not be retired right now, before anything changes. Throws Blocked. */
  private retirable(c: Computer) {
    this.guardSaveable(c)
    const vm = (c.cua_id ?? '').split(':').pop() ?? ''
    if (!vm.startsWith('cubicle-')) throw new Blocked(c, `its VM (${c.cua_id ?? 'none'}) is not named cubicle-*; Cubicle only retires VMs it named itself`)
    if (c.state === 'archived') throw new Blocked(c, 'it is archived; there is no VM to save or delete')
    const live = this.ledger.liveActivity(c.id)
    if (live.length)
      throw new Blocked(c, `${live.map((a) => `${a.kind} (${a.holder}${a.note ? `: ${a.note}` : ''}, until ${new Date(a.expires_at).toISOString()})`).join('; ')} still active; finish after it ends`)
    this.assertNotHeld(c, 'retirement')
  }

  /**
   * Task done: save the identity and project files, then retire the computer
   * (delete its VM). Idempotent: repeating it continues or reports. Nothing is
   * deleted unless the checkpoint is committed. A computer made the plain way
   * needs identity and/or project to say where its state goes (or discard:true
   * when nothing signed in and nothing worth keeping is on it).
   */
  async finish(caller: Caller, ref: string, opts: { identity?: string; project?: string; discard?: boolean; actor?: string } = {}) {
    const done = this.retiredMatch(caller, ref)
    if (done) return this.summary(done, this.ledger.ops(done.id).filter((o) => o.kind === 'finish').at(-1) ?? null, 'already retired')
    const c0 = this.resolve(caller, ref)
    const actor = opts.actor ?? actorName(caller)
    this.retirable(c0)
    const c = this.bind(caller, c0, opts)
    if (!c.identity_id && !c.project_id) {
      if (!opts.discard)
        throw new Blocked(c, 'no identity or project is bound, so nothing would be saved. Pass identity (where its logins go) and/or project (where ~/work goes), or discard:true if nothing on it matters.')
      if (c.profiles.some((p) => p.sites.length || p.accounts.length || p.last_verified_login))
        throw new Blocked(c, 'it has browser profiles labelled with sites or accounts; give them an identity instead of discarding')
    }
    const op = this.ledger.beginOp({ kind: 'finish', computer_id: c.id, identity_id: c.identity_id ?? null, project_id: c.project_id ?? null, actor, state: 'requested' })
    if (!c.identity_id && !c.project_id) this.ledger.updateOp(op.id, { detail: 'discard' })
    this.setRetire(c.id, 'draining', null, actor)
    await this.locks.run(c.id, (lease) => this.drive(c.id, op.id, lease, actor))
    return this.summary(this.ledger.computer(c.id)!, this.ledger.op(op.id), 'saved and retired')
  }

  /** Walk a finish operation forward from wherever it stopped. Every step is idempotent. */
  private async drive(computerId: string, opId: string, lease: Lease, actor: string) {
    let c = this.ledger.computer(computerId)!
    let op = this.ledger.op(opId)!
    if (op.state === 'done') return
    let phase = 'checkpoint'
    try {
      if (['requested', 'draining', 'checkpointing'].includes(op.state)) {
        this.setRetire(c.id, 'checkpointing', null, actor)
        this.ledger.updateOp(op.id, { state: 'checkpointing' })
        if (op.detail === 'discard') this.ledger.updateOp(op.id, { state: 'published' })
        else await this.saveState(c, op, lease, { final: 'published', retiring: true })
        op = this.ledger.op(op.id)!
      }
      if (op.state === 'published') {
        this.ledger.updateOp(op.id, { state: 'ready-to-retire' })
        this.setRetire(c.id, 'ready-to-retire', null, actor)
        op = this.ledger.op(op.id)!
      }
      if (op.state === 'ready-to-retire' || op.state === 'deleting') {
        phase = 'delete'
        this.setRetire(c.id, 'deleting', null, actor)
        this.ledger.updateOp(op.id, { state: 'deleting' })
        c = this.ledger.computer(c.id)!
        lease.assertHeld()
        await this.destroyRuntime(c)
        await this.fault('retire:after-destroy', c)
        this.transports.delete(c.id)
        if (c.branch_id) this.ledger.closeBranch(c.branch_id)
        this.ledger.updateComputer(c.id, { state: 'erased', retire_state: 'retired', retire_reason: null, disk_paths: [] })
        this.ledger.updateOp(op.id, { state: 'done' })
        this.ledger.log(actor, c.id, 'retired', `${c.cua_id ?? ''} deleted after checkpoint ${op.version_id ?? op.workspace_version_id ?? 'none (discard)'}`)
      }
    } catch (e: any) {
      if (e instanceof InjectedCrash) throw e
      const why =
        e instanceof BrowserWontClose ? 'browser-did-not-exit'
        : e instanceof StaleFence ? 'lease-lost'
        : e instanceof StrayFiles ? 'unsaved-files'
        : e instanceof Blocked ? 'held'
        : phase === 'delete' ? 'delete-failed'
        : 'checkpoint-failed'
      const reason = `${why}: ${String(e?.message ?? e).slice(0, 240)}`
      this.setRetire(computerId, 'retained', reason, actor)
      this.ledger.updateOp(opId, { state: 'failed', detail: reason })
      throw e
    }
  }

  /** Delete the VM, once, only when it is still the VM we saved. A VM that is already gone is fine (retry after a crash). */
  private async destroyRuntime(c: Computer) {
    if (!c.cua_id) return
    const backend = this.backend(c)
    const st = await backend.status(c.cua_id)
    if (st.status === 'missing') return
    if (st.status === 'unreachable') throw new Error(`cannot reach the VM host to delete ${c.cua_id}: ${st.detail}`)
    if (c.cua_uid && st.uid && st.uid !== c.cua_uid) throw new Error(`a different VM now carries the name ${c.cua_id}; refusing to delete it`)
    this.assertNotHeld(c, 'deletion')
    this.viewers.revokeComputer(c.id)
    await backend.destroy(c.cua_id, { adopted: false })
  }

  /**
   * Quiesce, save, validate and publish one checkpoint. Order: close the
   * browser and verify it exited, read-check its databases, take the checkpoint
   * sequence, write encrypted bundles (flushed, renamed, directory flushed),
   * re-read them, then one short ledger transaction under the fencing token.
   */
  private async saveState(c0: Computer, op: Operation, lease: Lease, o: { final: string; retiring: boolean }) {
    if (op.version_id || op.workspace_version_id) return
    let c = this.ledger.computer(c0.id)!
    const idn = c.identity_id ? this.ledger.identity(c.identity_id) : null
    const proj = c.project_id ? this.ledger.project(c.project_id) : null
    if (!idn && !proj) throw new Error('no identity or project is bound; nothing to save')
    const t = await this.ensureRunning(c)
    c = this.ledger.computer(c.id)!
    const home = t.home
    // Session cookies reach a saved generation only if this computer's Chromium ran with RestoreOnStartup (the managed
    // policy provisioning installs). A computer made before that cannot have kept them; say so instead of implying they were saved.
    const sessionCookies =
      (await t.sh(`grep -qsE '"RestoreOnStartup" *: *1' /etc/chromium/policies/managed/*.json && echo restore-on || echo restore-off`)).trim() === 'restore-on'
    if (!sessionCookies) this.ledger.log('cubicle', c.id, 'session_cookies_not_retained', 'no RestoreOnStartup policy in this computer: cookies without an expiry were not saved')
    const dirs = await findProfiles(t, c.profiles.map((p) => p.path))
    await closeProfileBrowsers(t, [...c.profiles.map((p) => p.name), ...dirs.map((d) => d.split('/').pop()!)])
    lease.assertHeld()
    await checkProfileDbs(t, dirs)
    if (o.retiring) {
      const stray = await strayFiles(t)
      if (Object.keys(stray).length)
        throw new StrayFiles(`files sit outside the workspace and would be lost (${Object.entries(stray).map(([d, n]) => `~/${d}: ${n}`).join(', ')}); move them into ~/${WORK_DIR} and finish again`)
    }
    const base = c.base_version ? this.ledger.version('identity', c.base_version) : null
    if (idn && !dirs.length && base?.profiles.length) throw new Error('the browser profile it started from is gone from the computer; refusing to publish an empty one')
    const hasWork = !!proj && (await guestRun(t, `cd ${JSON.stringify(home)} && [ -d ${WORK_DIR} ] && echo yes || true`)).trim() === 'yes'
    const wantId = !!idn && dirs.length > 0
    if (!wantId && !hasWork) throw new Error(idn ? 'there is no browser profile or workspace on this computer to save' : `${WORK_DIR} does not exist on this computer`)
    const seq = this.ledger.assignCheckpointSeq(op.id)
    await this.fault('checkpoint:quiesced', c)

    type Bundle = Awaited<ReturnType<typeof exportProfiles>>
    let idRes = null as Bundle | null
    let wsRes = null as Bundle | null
    let idMembers = 0
    let wsMembers = 0
    if (wantId) {
      const dest = join(identityRoot(), idn!.id, `${op.id}.tar.gz.age`)
      idRes = await exportProfiles(t, dirs, dest, { strict: true })
      idMembers = await checkBundle(dest, dirs, idRes.sha256)
    }
    if (hasWork) {
      const dest = join(workspaceRoot(), proj!.id, `${op.id}.tar.gz.age`)
      wsRes = await exportProfiles(t, [WORK_DIR], dest, { strict: true, excludes: [], cookies: false })
      wsMembers = await checkBundle(dest, [WORK_DIR], wsRes.sha256)
    }
    await this.fault('checkpoint:after-bundle', c)
    lease.assertHeld()

    const profiles: Profile[] = dirs.map((rel) => {
      const rec = c.profiles.find((p) => relToHome(home, p.path) === rel)
      return { name: rec?.name ?? rel.split('/').pop()!, path: `~/${rel}`, sites: rec?.sites ?? [], accounts: rec?.accounts ?? [], last_verified_login: rec?.last_verified_login ?? null }
    })
    const pub = this.ledger.publish({
      op_id: op.id, holder: lease.holder, fence: lease.fence, final_state: o.final,
      identity: idRes
        ? {
            identity_id: idn!.id, branch_id: c.branch_id ?? null, bundle_path: idRes.path, bytes: idRes.bytes, sha256: idRes.sha256, browser_version: c.chromium_version,
            profiles, validation: 'checksum+listed',
            manifest: { kind: 'identity-bundle', dirs, members: idMembers, cookie_rows: idRes.cookie_rows, tar: 'strict', seq, session_cookies: sessionCookies },
          }
        : undefined,
      workspace: wsRes
        ? { project_id: proj!.id, bundle_path: wsRes.path, bytes: wsRes.bytes, sha256: wsRes.sha256, browser_version: null, validation: 'checksum+listed', manifest: { kind: 'workspace-bundle', dirs: [WORK_DIR], members: wsMembers, tar: 'strict', seq } }
        : undefined,
    })
    await this.fault('checkpoint:after-commit', c)
    return pub
  }

  /**
   * Called by the sweep: continue finish operations whose process died, and
   * flag retirements that stopped without a journal. Never touches an
   * operation whose lease is still live (another process is working on it).
   */
  async reconcile(): Promise<{ computer: string; action: string; why: string }[]> {
    const out: { computer: string; action: string; why: string }[] = []
    for (const op of this.ledger.openOps()) {
      const c = this.ledger.computer(op.computer_id)
      if (!c) {
        this.ledger.updateOp(op.id, { state: 'failed', detail: 'computer record is gone' })
        continue
      }
      const l = this.ledger.leaseOf(c.id)
      if (l && l.expires_at > this.ledger.clock()) continue
      if (op.kind === 'checkpoint') {
        this.ledger.updateOp(op.id, { state: 'failed', detail: 'interrupted before it published; the previous generation is unchanged' })
        out.push({ computer: c.name, action: 'checkpoint_abandoned', why: 'its process died before publishing; the computer is intact, retry when needed' })
        continue
      }
      try {
        await this.locks.run(c.id, (lease) => this.drive(c.id, op.id, lease, 'cubicle-sweep'))
        out.push({ computer: c.name, action: 'retire_resumed', why: `continued ${op.state} after an interrupted finish` })
      } catch (e: any) {
        if (e instanceof InjectedCrash) throw e
        out.push({ computer: c.name, action: 'retire_failed', why: String(e?.message ?? e).slice(0, 200) })
      }
    }
    const open = new Set(this.ledger.openOps().map((o) => o.computer_id))
    for (const c of this.ledger.computers())
      if (['draining', 'checkpointing', 'ready-to-retire', 'deleting'].includes(c.retire_state ?? 'active') && !open.has(c.id)) {
        this.setRetire(c.id, 'retained', 'interrupted: no operation record; the computer and its saved generations are intact', 'cubicle-sweep')
        out.push({ computer: c.name, action: 'retire_retained', why: 'no operation record' })
      }
    return out
  }

  /** Delete superseded generations past their recovery window, and orphan bundle files nothing references. */
  async pruneStores(): Promise<{ discarded: number; orphans: number }> {
    let discarded = 0
    let orphans = 0
    for (const kind of ['identity', 'workspace'] as VersionKind[])
      for (const v of this.ledger.expiredVersions(kind)) {
        if (v.bundle_path) rmSync(v.bundle_path, { force: true })
        this.ledger.markDiscarded(kind, v.id)
        discarded++
      }
    const referenced = this.ledger.referencedBundles()
    const openOps = new Set(this.ledger.openOps().map((o) => o.id))
    const cutoff = this.ledger.clock() - this.retentionMs
    for (const root of [identityRoot(), workspaceRoot()]) {
      if (!existsSync(root)) continue
      for (const sub of readdirSync(root)) {
        const dir = join(root, sub)
        if (!statSync(dir).isDirectory()) continue
        for (const file of readdirSync(dir)) {
          const p = join(dir, file)
          if (referenced.has(p) || openOps.has(file.split('.')[0]!) || statSync(p).mtimeMs > cutoff) continue
          rmSync(p, { force: true })
          orphans++
        }
      }
    }
    return { discarded, orphans }
  }

  /**
   * A takeover URL for a person to drive the computer. Only for a computer the caller owns (or holds the
   * claim on): anyone else gets the same "no such computer" as for one that does not exist. The URL expires
   * after minutes (default 30, at most 240), is the only one for the computer (a new one ends the old), is
   * revocable (revokeViewer), and ends when the computer stops, is erased, archived or retired. While it
   * is open, a takeover activity lease with the same expiry keeps finish and the sweep from retiring the
   * computer under the person; ending the viewer ends the lease.
   */
  async takeover(caller: Caller, ref: string | undefined, reason: string, opts: { minutes?: number } = {}): Promise<{ viewer: ViewerRecord; url: string }> {
    const minutes = Math.min(MAX_TAKEOVER_MIN, Math.max(1, Math.floor(opts.minutes ?? Number(process.env.CUBICLE_TAKEOVER_MINUTES ?? DEFAULT_TAKEOVER_MIN))))
    return this.use(caller, ref, async (vm, c) => {
      const holder = actorName(caller)
      const ttlMs = minutes * 60_000
      // one live URL per computer: a new one ends the previous
      this.viewers.revokeComputer(c.id)
      const g = vm.t.viewer ? await vm.t.viewer({ ttlMs }) : { url: await vm.t.viewerUrl(), expiresAt: null, revoke() {} }
      const expires = g.expiresAt ?? this.now() + ttlMs
      this.ledger.holdActivity({ computer_id: c.id, kind: 'takeover', holder, note: reason.slice(0, 120), ttlMs: Math.max(1000, expires - this.now()) })
      const viewer = this.viewers.add({
        computer_id: c.id, holder, reason: reason.slice(0, 120), expires_at: expires, revocable: !!vm.t.viewer,
        stop: () => g.revoke(),
        onEnd: () => this.ledger.dropActivity(c.id, 'takeover', holder),
      })
      this.ledger.log(holder, c.id, 'takeover_url', `${viewer.id} until ${new Date(expires).toISOString()}: ${reason.slice(0, 120)}`)
      return { viewer, url: g.url }
    })
  }

  /** End a takeover URL now, and with it the takeover lease. Only the agent it was issued to, or the admin. */
  revokeViewer(caller: Caller, id: string): boolean {
    const v = this.viewers.get(id)
    if (!v) return false
    const c = this.ledger.computer(v.computer_id)
    if (caller.kind === 'agent' && (!c || v.holder !== actorName(caller) || (c.owner !== caller.agentId && c.owner !== SHARED))) return false
    const ok = this.viewers.revoke(id)
    if (ok) this.ledger.log(actorName(caller), v.computer_id, 'takeover_revoked', id)
    return ok
  }

  /** The live takeover URLs the caller may see: its own, or all for the admin. Never the URL itself. */
  listViewers(caller: Caller): ViewerRecord[] {
    return this.viewers.list().filter((v) => caller.kind === 'admin' || v.holder === actorName(caller))
  }

  /** Record that a person is at the viewer, or a computation must keep running, so the computer is not retired under them. */
  holdActivity(caller: Caller, ref: string | undefined, kind: 'takeover' | 'execution' | 'wake', seconds: number, note = '') {
    const c = this.resolve(caller, ref)
    return this.ledger.holdActivity({ computer_id: c.id, kind, holder: actorName(caller), note, ttlMs: Math.max(1, seconds) * 1000 })
  }

  dropActivity(caller: Caller, ref: string | undefined, kind: 'takeover' | 'execution' | 'wake') {
    const c = this.resolve(caller, ref)
    this.ledger.dropActivity(c.id, kind, caller.kind === 'admin' ? null : actorName(caller))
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
