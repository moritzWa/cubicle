/**
 * Per-computer serialization. Two layers:
 * - an in-process queue per computer, so one server process never interleaves
 *   two actions on the same computer;
 * - a lease row in the ledger, so two server processes (two MCP clients, or the
 *   CLI) do not either.
 *
 * The lease has a TTL (default 5 min) but is renewed by a heartbeat while its
 * holder runs, so a long transfer, boot or backup keeps it. A crashed holder
 * stops renewing and its lease lapses. Every acquisition by a new holder gets a
 * higher fencing token; anything that publishes state (a checkpoint) must
 * present the token it was given, so a holder that lost its lease cannot write.
 * Different computers never wait on each other.
 */
import { randomBytes } from 'node:crypto'
import type { Ledger } from './ledger'

/** What a running operation knows about its own lease. */
export type Lease = {
  holder: string
  fence: number
  /** True once a heartbeat found the lease taken by someone else or gone. */
  lost(): boolean
  /** Throws when the lease was lost. */
  assertHeld(): void
}

export class ComputerLocks {
  private tails = new Map<string, Promise<void>>()
  private readonly proc = `${process.pid}-${randomBytes(4).toString('hex')}`
  private beats = new Map<string, () => boolean>()

  constructor(
    private ledger: Ledger,
    private opts: {
      ttlMs?: number
      pollMs?: number
      maxWaitMs?: number
      /** Renewal period; default a third of the TTL. */
      heartbeatMs?: number
      /** Tests renew by hand with heartbeatNow() instead of a timer. */
      manualHeartbeat?: boolean
      /** A caller is waiting for another process's lease. */
      onWait?: (computerId: string) => void
      /** A caller is queued behind another action in this process. */
      onQueue?: (computerId: string) => void
    } = {},
  ) {}

  private get ttl() {
    return this.opts.ttlMs ?? 5 * 60_000
  }

  /** Renew every lease this process holds now. Returns how many were lost. */
  heartbeatNow(computerId?: string): number {
    let lost = 0
    for (const [id, beat] of this.beats) if ((!computerId || id === computerId) && !beat()) lost++
    return lost
  }

  async run<T>(computerId: string, fn: (lease: Lease) => Promise<T>): Promise<T> {
    const busy = this.tails.get(computerId)
    const prev = busy ?? Promise.resolve()
    if (busy) this.opts.onQueue?.(computerId)
    let release!: () => void
    const mine = new Promise<void>((r) => (release = r))
    const tail = prev.then(() => mine)
    this.tails.set(computerId, tail)
    await prev
    const holder = `${this.proc}-${randomBytes(3).toString('hex')}`
    let timer: ReturnType<typeof setInterval> | undefined
    try {
      const fence = await this.acquire(computerId, holder)
      let lost = false
      const beat = () => {
        if (lost) return false
        try {
          if (!this.ledger.renewLease(computerId, holder, fence, this.ttl)) lost = true
        } catch {
          // A busy database now is not a lost lease; the next beat tries again.
        }
        return !lost
      }
      this.beats.set(computerId, beat)
      if (!this.opts.manualHeartbeat) {
        timer = setInterval(beat, this.opts.heartbeatMs ?? Math.max(20, Math.floor(this.ttl / 3)))
        ;(timer as any).unref?.()
      }
      const lease: Lease = {
        holder,
        fence,
        lost: () => lost,
        assertHeld: () => {
          if (lost) throw new Error(`the lease on ${computerId} was lost`)
        },
      }
      try {
        return await fn(lease)
      } finally {
        if (timer) clearInterval(timer)
        this.beats.delete(computerId)
        this.ledger.releaseLease(computerId, holder)
      }
    } finally {
      release()
      if (this.tails.get(computerId) === tail) this.tails.delete(computerId)
    }
  }

  private async acquire(computerId: string, holder: string): Promise<number> {
    const deadline = Date.now() + (this.opts.maxWaitMs ?? 10 * 60_000)
    let waited = false
    for (;;) {
      const r = this.ledger.acquireLease(computerId, holder, this.ttl)
      if (r.ok) return r.fence
      if (!waited) this.opts.onWait?.(computerId)
      waited = true
      if (Date.now() > deadline) throw new Error(`computer ${computerId} is busy with another client; try again later`)
      await Bun.sleep(this.opts.pollMs ?? 100)
    }
  }
}
