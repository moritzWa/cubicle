/**
 * Gated move of an adopted macOS computer from the Cua-based Lume backend
 * (cua-lume) to the direct one (lume-direct), and back. A dry run by default:
 * nothing changes unless apply is set. It only edits the ledger row; the VM
 * bundle is never started, stopped, copied or written.
 *
 * The identity changes with the engine (Cua's record: created_at|image digest;
 * direct: the bundle's machine identifier), so the one thing this checks is
 * that the old identity still matches Cua's own record before it is dropped.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Computer, Ledger } from '../ledger'
import type { LumeDirectBackend } from './lume-direct'
import { bareName } from './lume-direct'

export type Check = { name: string; ok: boolean; detail: string }
export type CutoverPlan = {
  computer: string
  id: string
  direction: 'forward' | 'rollback'
  checks: Check[]
  ok: boolean
  applied: boolean
  change?: Record<string, unknown>
}

export type CutoverDeps = {
  ledger: Ledger
  backend: LumeDirectBackend
  /** Cua's own record for a VM (~/.cua/sandboxes/<name>.json), or null when it is gone. */
  cuaRecord: (name: string) => any | null
  /** Live raw-cua (space-lease) holders of the VM. */
  leases: (cuaId: string) => { session: string; note: string }[]
  /** Where the rollback files go. */
  dir: string
  /** Accept the ledger's recorded identity when Cua's record no longer exists (after Spaces is removed). */
  trustLedgerUid?: boolean
}

const rollbackFile = (dir: string, id: string) => join(dir, `lume-direct-${id}.json`)

export async function cutover(deps: CutoverDeps, c: Computer, opts: { apply?: boolean; rollback?: boolean } = {}): Promise<CutoverPlan> {
  const checks: Check[] = []
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail })
  const plan = (extra: Partial<CutoverPlan> = {}): CutoverPlan => ({
    computer: c.name, id: c.id, direction: opts.rollback ? 'rollback' : 'forward', checks, ok: checks.every((x) => x.ok), applied: false, ...extra,
  })
  const from = opts.rollback ? 'lume-direct' : 'cua-lume'
  add('backend', c.backend === from, `ledger says ${c.backend}, expected ${from}`)
  add('adopted', c.adopted, c.adopted ? 'adopted macOS VM' : 'not adopted: this tool only moves adopted Macs')
  if (!c.cua_id) {
    add('handle', false, 'no VM recorded')
    return plan()
  }
  const name = bareName(c.cua_id)
  const st = await deps.backend.status(name)
  add('stopped', st.status === 'stopped', `Lume reports ${st.status}${st.status === 'running' ? ' (stop or sleep it through Cubicle first; this tool never touches a running VM)' : ''}`)
  const leases = deps.leases(name)
  add('no raw holder', leases.length === 0, leases.length ? `session ${leases[0]!.session} holds it through cua (${leases[0]!.note})` : 'no space-lease holder')
  const dir = deps.backend.vmDir(name)
  const uid = dir ? (await deps.backend.inspect(name).catch(() => null))?.uid ?? null : null
  add('bundle identity', !!uid, uid ? `bundle identity ${uid}` : 'cannot read the bundle config.json')

  const file = rollbackFile(deps.dir, c.id)
  if (opts.rollback) {
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    add('rollback record', !!saved, saved ? file : `no ${file}`)
    if (!plan().ok) return plan()
    const change = { backend: saved.backend, cua_id: saved.cua_id, cua_uid: saved.cua_uid, image: saved.image, disk_paths: saved.disk_paths }
    if (!opts.apply) return plan({ change })
    deps.ledger.updateComputer(c.id, change)
    deps.ledger.log('admin', c.id, 'backend_changed', `lume-direct -> ${saved.backend} (rolled back)`)
    return plan({ applied: true, change })
  }

  const rec = deps.cuaRecord(name)
  if (rec) {
    const legacy = rec.created_at ? `${rec.created_at}|${rec.image_info?.digest ?? ''}` : null
    add('old identity', !!legacy && legacy === c.cua_uid, `ledger ${c.cua_uid} vs Cua's record ${legacy}`)
  } else add('old identity', !!deps.trustLedgerUid, deps.trustLedgerUid ? 'Cua record gone; ledger identity trusted (--trust-ledger-uid)' : "Cua's record is gone; pass --trust-ledger-uid to accept the ledger's identity")
  if (!plan().ok) return plan()
  const inspected = await deps.backend.inspect(name)
  const change = { backend: 'lume-direct', cua_id: name, cua_uid: inspected.uid, image: inspected.image ?? c.image, disk_paths: inspected.diskPaths }
  if (!opts.apply) return plan({ change })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ backend: c.backend, cua_id: c.cua_id, cua_uid: c.cua_uid, image: c.image, disk_paths: c.disk_paths, at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
  deps.ledger.updateComputer(c.id, change)
  deps.ledger.log('admin', c.id, 'backend_changed', `cua-lume -> lume-direct (${c.cua_uid} -> ${inspected.uid}); rollback ${file}`)
  return plan({ applied: true, change })
}
