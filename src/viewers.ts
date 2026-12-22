/**
 * Takeover viewer grants, at the service layer. A grant is one takeover URL for one computer, issued
 * to one agent after the usual ownership check (Cubicle.resolve). It expires, the holder (or the admin)
 * can revoke it, and it is revoked whenever the computer stops, is erased, archived or retired.
 * The proxy behind the URL is bound to this Mac's loopback only (backend/qemu-viewer.ts).
 *
 * Grants live in this process, like the proxy: a restarted process has no proxy, so no URL still works.
 */
import { randomBytes } from 'node:crypto'

export type ViewerRecord = {
  id: string
  computer_id: string
  /** The agent id the URL was issued to ("admin" for the admin). */
  holder: string
  reason: string
  issued_at: number
  /** null when the backend cannot say (a Cua computer's own viewer). */
  expires_at: number | null
  /** false when the backend cannot revoke the URL itself; the activity lease still ends. */
  revocable: boolean
}

type Entry = ViewerRecord & { stop: () => void; onEnd: () => void }

export class ViewerRegistry {
  private grants = new Map<string, Entry>()

  constructor(private now: () => number = Date.now) {}

  add(g: Omit<ViewerRecord, 'id' | 'issued_at'> & { stop: () => void; onEnd: () => void }): ViewerRecord {
    const id = `vw_${randomBytes(6).toString('hex')}`
    const e: Entry = { ...g, id, issued_at: this.now() }
    this.grants.set(id, e)
    return this.record(e)
  }

  private record(e: Entry): ViewerRecord {
    const { stop: _s, onEnd: _o, ...r } = e
    return r
  }

  private end(e: Entry) {
    this.grants.delete(e.id)
    try {
      e.stop()
    } catch {}
    e.onEnd()
  }

  private prune() {
    for (const e of [...this.grants.values()]) if (e.expires_at !== null && e.expires_at <= this.now()) this.end(e)
  }

  /** Live grants, optionally for one computer. Expired ones are ended first. */
  list(computerId?: string): ViewerRecord[] {
    this.prune()
    return [...this.grants.values()].filter((e) => !computerId || e.computer_id === computerId).map((e) => this.record(e))
  }

  get(id: string): ViewerRecord | null {
    this.prune()
    const e = this.grants.get(id)
    return e ? this.record(e) : null
  }

  revoke(id: string): boolean {
    const e = this.grants.get(id)
    if (!e) return false
    this.end(e)
    return true
  }

  /** Every URL of a computer: it stopped, was erased, archived or retired. Returns how many. */
  revokeComputer(computerId: string): number {
    const mine = [...this.grants.values()].filter((e) => e.computer_id === computerId)
    for (const e of mine) this.end(e)
    return mine.length
  }

  revokeAll() {
    for (const e of [...this.grants.values()]) this.end(e)
  }
}
