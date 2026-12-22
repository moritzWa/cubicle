/**
 * Lifecycle rules, applied by a sweep every 10-15 minutes (cubicle sweep, run
 * by a launchd agent):
 *
 * - Sleep: a running computer with no tool activity for an hour and no live
 *   claim or lease is stopped (disk kept). Not while its owner session (or the
 *   last claim holder) has a wake-later due within the next hour; then it stays
 *   up until that wake has passed by an hour. Any tool call starts it again.
 * - Archive: a computer stopped and unused for 14 days, whose owner has no
 *   pending wake-up and is not paused in BetterAgentView, that is neither
 *   adopted nor shared, gets its browser profiles saved as an encrypted archive
 *   and then its VM and disk deleted. Using its name restores it.
 * - Reconcile and prune: a finish whose process died continues from its
 *   journal (never past a missing checkpoint); superseded identity
 *   generations past their recovery window (7 days) and orphan bundles go.
 *   A computer made from an identity or project is saved (checkpoint) before
 *   it sleeps, and after the 14 days it is finished (saved, then deleted)
 *   instead of archived; one finished by its agent retires at once.
 * - Nightly: between 01:00 and 07:00 local time, each adopted shared computer
 *   with browser profiles gets one encrypted, cache-free profile archive per
 *   night, written off this Mac (iCloud Drive) unless it holds work accounts.
 *   Only while the computer is stopped or its browser is closed; a computer in
 *   use is retried on the next sweep.
 *
 * Every decision that changes something is written to the audit log
 * (cubicle events). The sweep reads the ledger and two small JSON files; it
 * never walks large directory trees.
 */
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { ADMIN } from './identity'
import { newId, SHARED, UNASSIGNED, type Backup, type Computer } from './ledger'
import type { Transport } from './backend/types'
import { Blocked, type Cubicle } from './service'
import { fileSignals, rawLeases, sessionOf, type SessionSignals } from './signals'
import { browserRunning, closeBrowsers, cookieRows, exportProfiles, findProfiles, importProfiles, isWorkAccount, archiveRoot, listArchive } from './profiles'

const HOUR = 3600_000
const DAY = 24 * HOUR

export type LifecycleOpts = {
  now?: () => number
  signals?: SessionSignals
  /** Default 1 h (CUBICLE_SLEEP_IDLE_MS). */
  sleepIdleMs?: number
  /** Default 14 days (CUBICLE_ARCHIVE_AFTER_MS). */
  archiveAfterMs?: number
  /** Only computers whose name matches (tests and dry runs on a subset). */
  only?: RegExp
  dryRun?: boolean
  /** Local hours [start, end) when nightly backups run. Default [1, 7). */
  nightlyWindow?: [number, number]
  /** Where nightly archives of personal computers go. */
  offsiteDir?: string
  /** Hour offset of "local time"; tests pin it. Default: this Mac's zone. */
  localHour?: (t: number) => number
  localDate?: (t: number) => string
}

export type Decision = { computer: string; action: string; why: string }

export const icloudBackupDir = () =>
  process.env.CUBICLE_OFFSITE_DIR ?? `${process.env.HOME}/Library/Mobile Documents/com~apple~CloudDocs/Cubicle Backups`

const envMs = (k: string) => (process.env[k] ? Number(process.env[k]) : undefined)

const localDateOf = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** ISO week key (YYYY-Www) for weekly retention buckets. */
export function isoWeek(t: number): string {
  const src = new Date(t)
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()))
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7))
  const w = Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(w).padStart(2, '0')}`
}

/**
 * Retention: keep the newest 7 nightly copies, and of the older ones the
 * newest copy in each of the 4 most recent weeks. Returns what to delete.
 */
export function pruneNightly<T extends { created_at: string }>(copies: T[], daily = 7, weekly = 4): T[] {
  const sorted = [...copies].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const keep = new Set<T>(sorted.slice(0, daily))
  const weeks = new Set<string>()
  for (const c of sorted.slice(daily)) {
    const w = isoWeek(Date.parse(c.created_at))
    if (weeks.has(w)) continue
    if (weeks.size >= weekly) break
    weeks.add(w)
    keep.add(c)
  }
  return sorted.filter((c) => !keep.has(c))
}

export class Lifecycle {
  readonly now: () => number
  readonly sleepIdleMs: number
  readonly archiveAfterMs: number
  private signals: SessionSignals

  constructor(
    readonly svc: Cubicle,
    readonly opts: LifecycleOpts = {},
  ) {
    this.now = opts.now ?? Date.now
    this.sleepIdleMs = opts.sleepIdleMs ?? envMs('CUBICLE_SLEEP_IDLE_MS') ?? HOUR
    this.archiveAfterMs = opts.archiveAfterMs ?? envMs('CUBICLE_ARCHIVE_AFTER_MS') ?? 14 * DAY
    this.signals = opts.signals ?? fileSignals()
  }

  private get ledger() {
    return this.svc.ledger
  }

  /** Last time anything used it: a tool call, a claim, a stop, or its creation. */
  lastActivity(c: Computer): number {
    const times = [c.last_used_at, c.created_at, this.ledger.lastEventAt(c.id, 'stopped'), this.ledger.lastEventAt(c.id, 'started'), this.ledger.lastEventAt(c.id, 'unarchived')]
      .filter(Boolean)
      .map((s) => Date.parse(s!))
    const cl = this.ledger.claimOf(c.id)
    if (cl) times.push(cl.expires_at - this.svc.claimIdleMs)
    return Math.max(...times)
  }

  /** Sessions whose wake-ups count for this computer: its owner, and the holder of its claim (live or last). */
  sessionsOf(c: Computer): string[] {
    const ids = [c.owner !== SHARED ? c.owner : null, this.ledger.claimOf(c.id)?.holder]
    return [...new Set(ids.map(sessionOf).filter((s): s is string => !!s))]
  }

  /** A wake within an hour either side of now keeps a computer awake. Returns that wake's due time. */
  wakeHold(c: Computer): number | null {
    const t = this.now()
    let hold: number | null = null
    for (const s of this.sessionsOf(c))
      for (const w of this.signals.wakes(s)) if (w.due >= t - HOUR && w.due <= t + HOUR) hold = Math.max(hold ?? 0, w.due)
    return hold
  }

  /** Why this computer may not be archived, or null if it may. */
  archiveBlock(c: Computer): string | null {
    if (c.adopted) return 'adopted'
    if (c.owner === SHARED) return 'shared'
    const idle = this.now() - this.lastActivity(c)
    if (idle < this.archiveAfterMs) return `used ${Math.round(idle / DAY)} d ago`
    for (const s of this.sessionsOf(c)) {
      const pending = this.signals.wakes(s).find((w) => w.status === 'pending')
      if (pending) return `owner ${s} has a pending wake-up (${new Date(pending.due).toISOString()})`
      if (this.signals.paused(s)) return `owner ${s} is paused in BetterAgentView`
    }
    return null
  }

  private claimLive(c: Computer) {
    const cl = this.ledger.claimOf(c.id)
    return !!cl && cl.expires_at > this.now()
  }

  private leaseLive(c: Computer) {
    const l = this.ledger.leaseOf(c.id)
    if (l && l.expires_at > this.ledger.clock()) return true
    // A session driving the VM directly through cua (space-lease) is using it too.
    return (this.svc.opts.rawLeases ?? rawLeases)(c.cua_id, this.now()).length > 0
  }

  /** One pass over every computer. Returns what it did (or would do, dry run). */
  async sweep(): Promise<Decision[]> {
    const out: Decision[] = []
    const note = (c: Computer, action: string, why: string) => {
      out.push({ computer: c.name, action, why })
      if (!this.opts.dryRun) this.ledger.log('cubicle-sweep', c.id, action, why)
    }
    if (!this.opts.dryRun) {
      // A finish whose process died continues from its journal; old generations and orphan bundles expire.
      for (const r of await this.svc.reconcile()) note({ name: r.computer } as Computer, r.action, r.why)
      const pruned = await this.svc.pruneStores()
      if (pruned.discarded || pruned.orphans) out.push({ computer: '-', action: 'pruned', why: `${pruned.discarded} expired generations, ${pruned.orphans} orphan bundles` })
    }
    for (const c of this.ledger.computers()) {
      if (this.opts.only && !this.opts.only.test(c.name)) continue
      if (['draining', 'checkpointing', 'ready-to-retire', 'deleting'].includes(c.retire_state ?? 'active')) continue
      try {
        // Covers VMs booted outside Cubicle or before it did this itself.
        if (c.state === 'running' && c.cua_id && !this.opts.dryRun) this.svc.backendOf(c).yieldCpu?.(c.cua_id)
        if (c.state === 'running') await this.maybeSleep(c, note, out)
        else if (c.state === 'stopped') await this.maybeArchive(c, note, out)
      } catch (e: any) {
        note(c, 'sweep_error', String(e?.message ?? e).slice(0, 400))
      }
    }
    if (this.inNightlyWindow()) {
      for (const c of this.nightlyTargets()) {
        if (this.opts.only && !this.opts.only.test(c.name)) continue
        try {
          await this.nightly(c, note, out)
        } catch (e: any) {
          note(c, 'nightly_error', String(e?.message ?? e).slice(0, 400))
        }
      }
    }
    return out
  }

  private async maybeSleep(c: Computer, note: (c: Computer, a: string, w: string) => void, out: Decision[]) {
    const idle = this.now() - this.lastActivity(c)
    if (idle < this.sleepIdleMs) return
    if (this.claimLive(c) || this.leaseLive(c)) return
    const hold = this.wakeHold(c)
    if (hold !== null) {
      out.push({ computer: c.name, action: 'kept_awake', why: `wake-up due ${new Date(hold).toISOString()}` })
      return
    }
    const why = `idle ${Math.round(idle / 60_000)} min, no claim, no wake-up within an hour`
    if (this.opts.dryRun) return void out.push({ computer: c.name, action: 'would_sleep', why })
    // The VM may already be off (stopped outside Cubicle); then only the ledger changes.
    const st = c.cua_id ? await this.svc.backendOf(c).status(c.cua_id) : { status: 'missing' as const }
    if (st.status === 'running' && (c.identity_id || c.project_id)) {
      // Save the identity and project files before the computer sleeps, so a lost disk costs nothing.
      try {
        await this.svc.checkpoint(ADMIN, c.id, { actor: 'cubicle-sweep' })
        out.push({ computer: c.name, action: 'checkpointed', why: 'before sleeping' })
      } catch (e: any) {
        note(c, 'checkpoint_failed', String(e?.message ?? e).slice(0, 300))
      }
    }
    if (st.status === 'running') await this.svc.stop(ADMIN, c.id, { actor: 'cubicle-sweep', reason: why, sleep: true })
    else if (st.status === 'stopped') this.ledger.updateComputer(c.id, { state: 'stopped' })
    out.push({ computer: c.name, action: 'slept', why })
  }

  private async maybeArchive(c: Computer, note: (c: Computer, a: string, w: string) => void, out: Decision[]) {
    const block = this.archiveBlock(c)
    if (block) return
    const why = `stopped and unused ${Math.round((this.now() - this.lastActivity(c)) / DAY)} d, no pending wake-up`
    const bound = !!(c.identity_id || c.project_id)
    if (this.opts.dryRun) return void out.push({ computer: c.name, action: bound ? 'would_retire' : 'would_archive', why })
    if (bound) {
      // Computers made from an identity or project are disposable: save both, then delete the VM. A retained one waits for a person or an explicit finish.
      if (c.retire_state === 'retained') return
      try {
        await this.svc.finish(ADMIN, c.id, { actor: 'cubicle-sweep' })
        out.push({ computer: c.name, action: 'retired', why })
      } catch (e: any) {
        if (e instanceof Blocked) out.push({ computer: c.name, action: 'retire_blocked', why: e.reason.slice(0, 200) })
        else throw e
      }
      return
    }
    try {
      await this.svc.archive(ADMIN, c.id, { reason: why })
      out.push({ computer: c.name, action: 'archived', why })
    } catch (e: any) {
      if (e instanceof Blocked) out.push({ computer: c.name, action: 'archive_held', why: e.reason.slice(0, 200) })
      else throw e
    }
  }

  // ---- nightly off-machine profile backups ---------------------------------

  inNightlyWindow(t = this.now()) {
    const [a, b] = this.opts.nightlyWindow ?? [1, 7]
    const h = (this.opts.localHour ?? ((x) => new Date(x).getHours()))(t)
    return h >= a && h < b
  }

  nightlyTargets(): Computer[] {
    return this.ledger.computers().filter((c) => c.adopted && c.owner === SHARED && c.profiles.length > 0 && (c.state === 'running' || c.state === 'stopped'))
  }

  nightlies(c: Computer): Backup[] {
    return this.ledger.backups(c.id).filter((b) => (b.manifest as any).kind === 'profiles' && (b.manifest as any).schedule === 'nightly')
  }

  destinationFor(c: Computer, dirs: string[]): { dir: string; offsite: boolean } {
    const work = isWorkAccount(c.name, c.profiles.flatMap((p) => p.accounts), dirs)
    const root = work ? join(archiveRoot(), 'nightly') : (this.opts.offsiteDir ?? icloudBackupDir())
    return { dir: join(root, c.name), offsite: !work }
  }

  /** One nightly archive per computer per local date; retries on later sweeps while the computer is busy. */
  async nightly(c: Computer, note: (c: Computer, a: string, w: string) => void, out: Decision[], opts: { force?: boolean } = {}) {
    const date = (this.opts.localDate ?? localDateOf)(this.now())
    if (!opts.force && this.nightlies(c).some((b) => (b.manifest as any).night === date)) return
    if (this.claimLive(c) || this.leaseLive(c)) return void out.push({ computer: c.name, action: 'nightly_retry', why: 'in use (claim or lease)' })
    if (this.opts.dryRun) return void out.push({ computer: c.name, action: 'would_nightly', why: date })
    const backend = this.svc.backendOf(c)
    if (!c.cua_id) return
    let result: Backup | null = null
    let busy = false
    await this.svc.locks.run(c.id, async () => {
      const st = await backend.status(c.cua_id!)
      if (st.status !== 'running' && st.status !== 'stopped') throw new Error(`VM is ${st.status}`)
      const wasStopped = st.status === 'stopped'
      if (wasStopped) await backend.start(c.cua_id!)
      try {
        const t = await backend.connect(c.cua_id!)
        if (!wasStopped && (await browserRunning(t))) {
          busy = true
          return
        }
        // A fresh boot may autostart a browser; close it so the profile is consistent.
        if (wasStopped) await closeBrowsers(t)
        const dirs = await findProfiles(t, c.profiles.map((p) => p.path))
        if (!dirs.length) throw new Error('no browser profiles found')
        const { dir, offsite } = this.destinationFor(c, dirs)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const id = newId('bak')
        const res = await exportProfiles(t, dirs, join(dir, `${date}-${id}.tar.gz.age`))
        result = {
          id, computer_id: c.id, path: res.path, created_at: new Date(this.now()).toISOString(), bytes: res.bytes, clone: false,
          manifest: { kind: 'profiles', schedule: 'nightly', night: date, offsite, encrypted: 'age', profiles: dirs, cookie_rows: res.cookie_rows, was: wasStopped ? 'stopped' : 'running, browser closed' },
        }
        this.ledger.insertBackup(result)
      } finally {
        if (wasStopped) await backend.stop(c.cua_id!, { adopted: c.adopted }).catch(() => {})
      }
    })
    if (busy) return void out.push({ computer: c.name, action: 'nightly_retry', why: 'running with its browser open' })
    const r = result as Backup | null
    if (!r) return
    note(c, 'nightly_saved', `${r.path} (${r.bytes} bytes, ${(r.manifest as any).cookie_rows} cookie rows)`)
    for (const old of pruneNightly(this.nightlies(c))) {
      try {
        if (existsSync(old.path)) unlinkSync(old.path)
      } catch {}
      this.ledger.deleteBackup(old.id, 'cubicle-sweep')
    }
  }
}

/**
 * Prove an archive restores: decrypt it into a disposable cubicle-test-* VM,
 * count the Cookies rows there, compare with the count taken when it was
 * written, and delete the VM. Never opens a site.
 */
export async function verifyArchive(svc: Cubicle, backupId: string, opts: { backend?: string; log?: (s: string) => void } = {}) {
  const b = svc.ledger.backup(backupId)
  if (!b || (b.manifest as any).kind !== 'profiles') throw new Error(`no profile archive ${backupId}`)
  const backend = svc.backends[opts.backend ?? svc.opts.defaultBackend]!
  const name = `cubicle-test-verify-${randomBytes(2).toString('hex')}`
  const log = opts.log ?? (() => {})
  log(`creating ${name}`)
  const made = await backend.create(name)
  try {
    const t = await backend.connect(made.handle)
    log('restoring')
    await importProfiles(t, b.path)
    const dirs = ((b.manifest as any).profiles as string[]) ?? []
    const rows = await cookieRows(t, dirs)
    const expected = Number((b.manifest as any).cookie_rows ?? -1)
    const ok = rows === expected
    svc.ledger.log('admin', b.computer_id, ok ? 'restore_verified' : 'restore_mismatch', `${b.id} into ${made.handle}: ${rows} cookie rows, expected ${expected}`)
    return { ok, rows, expected, vm: made.handle }
  } finally {
    await backend.destroy(made.handle).catch(() => {})
  }
}

/**
 * Admin cleanup of a Space Cubicle never managed: save its browser profiles
 * into the ledger as an archived computer named after the Space (owner
 * unassigned). The Space itself is not touched beyond reading; deleting it is
 * a separate step.
 */
export async function archiveForeignSpace(svc: Cubicle, t: Transport, name: string, opts: { image?: string | null } = {}) {
  const dirs = await findProfiles(t)
  const id = newId('cmp')
  const existing = svc.ledger.computers({ owner: UNASSIGNED }).find((c) => c.name === name)
  if (existing) throw new Error(`${name} is already in the ledger (${existing.id})`)
  svc.ledger.insertComputer({
    id, name, owner: UNASSIGNED, backend: 'cua-qemu', cua_id: null, cua_uid: null, state: 'archived',
    image: opts.image ?? null, chromium_version: null, profiles: dirs.map((d) => ({ name: d.split('/').pop()!, path: `${t.home}/${d}`, sites: [], accounts: [], last_verified_login: null })), disk_paths: [],
  })
  if (!dirs.length) {
    svc.ledger.log('admin', id, 'archived', `Space ${t.id}: no browser profiles found`)
    return { id, dirs, archive: null }
  }
  await closeBrowsers(t)
  const bid = newId('bak')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const res = await exportProfiles(t, dirs, join(archiveRoot(), id, `${stamp}-${bid}.tar.gz.age`))
  const names = await listArchive(res.path)
  svc.ledger.insertBackup({
    id: bid, computer_id: id, path: res.path, created_at: new Date().toISOString(), bytes: res.bytes, clone: false,
    manifest: { kind: 'profiles', reason: 'space cleanup', space: t.id, encrypted: 'age', profiles: dirs, cookie_rows: res.cookie_rows, members: names.length },
  })
  svc.ledger.log('admin', id, 'archived', `Space ${t.id}: ${dirs.length} profiles -> ${res.path}`)
  return { id, dirs, archive: res }
}
