/**
 * The migration hold list: ~/.cubicle/migration-holds.json, written only by
 * `cubicle inventory`. Anything that deletes, erases or retires a VM asks
 * `holdFor` (or calls `assertNotHeld`) first. The answer fails closed: a VM
 * is free to touch only when a fresh inventory lists it as "migratable" and,
 * when the caller knows the VM's identity, the identity still matches. A
 * missing, unreadable, old or foreign-version file, an unlisted VM and a
 * recreated VM with a reused name are all held.
 */
import { existsSync, readFileSync } from 'node:fs'
import { cubicleHome } from './paths'

export type Verdict = 'protected' | 'busy' | 'migratable' | 'unresolved'

export type HoldEntry = {
  /** name|created_at|image digest: tells a recreated VM from the one inventoried. */
  id: string
  /** created_at|image digest, the same form as the ledger's cua_uid. */
  uid: string | null
  verdict: Verdict
  reasons: string[]
}

export type HoldFile = {
  version: 1
  generated_at: string
  generated_at_ms: number
  /** Entries by bare Cua name (no "local:" prefix). */
  holds: Record<string, HoldEntry>
}

export const HOLD_FILE_VERSION = 1
export const holdsPath = () => process.env.CUBICLE_HOLDS_FILE ?? `${cubicleHome()}/migration-holds.json`
/** An inventory older than this no longer vouches for anything. */
export const HOLD_MAX_AGE_MS = 24 * 60 * 60_000

export type HoldDecision = { held: boolean; verdict: Verdict | 'unknown'; reasons: string[] }

const bareName = (handle: string) => handle.replace(/^local:/, '')

export function readHolds(file = holdsPath()): HoldFile | null {
  try {
    if (!existsSync(file)) return null
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (j?.version !== HOLD_FILE_VERSION || typeof j.holds !== 'object' || !j.holds || !Number.isFinite(j.generated_at_ms)) return null
    return j as HoldFile
  } catch {
    return null
  }
}

/**
 * Is this VM held? `ephemeral`: the caller vouches (from the ledger row) that the
 * computer was made by the identity flow; see the exemption below. `uid` is the VM's current created_at|digest when the caller
 * has it (ledger cua_uid); a mismatch means the inventoried VM is gone and the
 * name now belongs to another one.
 */
export function holdFor(
  handle: string,
  opts: { uid?: string | null; file?: string; now?: number; maxAgeMs?: number; ephemeral?: boolean } = {},
): HoldDecision {
  const hold = (reasons: string[], verdict: HoldDecision['verdict'] = 'unknown'): HoldDecision => ({ held: true, verdict, reasons })
  const exists = existsSync(opts.file ?? holdsPath())
  const f = readHolds(opts.file)
  // A computer made by the identity flow (ledger row with identity_id or project_id, not adopted or shared)
  // postdates the legacy inventory: it is not in the file, and a running one is not "migratable".
  // The exemption covers only a VM the inventory does not list; a listed VM obeys its entry.
  if (opts.ephemeral && (!exists || (f && !f.holds[bareName(handle)])))
    return { held: false, verdict: 'migratable', reasons: ['made by the identity flow, so it is not part of the legacy migration inventory'] }
  if (!f) return hold(['no readable migration inventory (run: cubicle inventory); unknown means hold'])
  const age = (opts.now ?? Date.now()) - f.generated_at_ms
  if (age > (opts.maxAgeMs ?? HOLD_MAX_AGE_MS)) return hold([`the inventory is ${Math.round(age / 3_600_000)} h old; run cubicle inventory again`])
  if (age < -5 * 60_000) return hold(['the inventory is dated in the future; run cubicle inventory again'])
  const e = f.holds[bareName(handle)]
  if (!e) return hold([`${bareName(handle)} is not in the inventory; unknown means hold`])
  if (opts.uid && e.uid && opts.uid !== e.uid) return hold([`${bareName(handle)} is not the VM that was inventoried (identity changed); run cubicle inventory again`])
  if (e.verdict !== 'migratable') return { held: true, verdict: e.verdict, reasons: e.reasons }
  return { held: false, verdict: 'migratable', reasons: e.reasons }
}

export class HeldError extends Error {
  constructor(
    readonly handle: string,
    readonly decision: HoldDecision,
  ) {
    super(`refusing to touch ${handle}: held by the migration inventory (${decision.verdict}): ${decision.reasons.join('; ')}`)
  }
}

/** Throws HeldError unless the VM is listed as migratable in a fresh inventory. */
export function assertNotHeld(handle: string, opts: Parameters<typeof holdFor>[1] = {}) {
  const d = holdFor(handle, opts)
  if (d.held) throw new HeldError(handle, d)
}
