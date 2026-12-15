/**
 * Per-computer serialization. Two layers:
 * - an in-process queue per computer, so one server process never interleaves
 *   two actions on the same computer;
 * - a lease row in the ledger, so two server processes (two MCP clients, or the
 *   CLI) do not either. A crashed holder's lease expires after its TTL.
 * Different computers never wait on each other.
 */
import { randomBytes } from 'node:crypto'
import type { Ledger } from './ledger'

export class ComputerLocks {
  private tails = new Map<string, Promise<void>>()
  private readonly proc = `${process.pid}-${randomBytes(4).toString('hex')}`

  constructor(
    private ledger: Ledger,
    private opts: {
      ttlMs?: number
      pollMs?: number
      maxWaitMs?: number
      /** A caller is waiting for another process's lease. */
      onWait?: (computerId: string) => void
      /** A caller is queued behind another action in this process. */
      onQueue?: (computerId: string) => void
    } = {},
  ) {}

  async run<T>(computerId: string, fn: () => Promise<T>): Promise<T> {
    const busy = this.tails.get(computerId)
    const prev = busy ?? Promise.resolve()
    if (busy) this.opts.onQueue?.(computerId)
    let release!: () => void
    const mine = new Promise<void>((r) => (release = r))
    const tail = prev.then(() => mine)
    this.tails.set(computerId, tail)
    await prev
    const holder = `${this.proc}-${randomBytes(3).toString('hex')}`
    try {
      await this.acquire(computerId, holder)
      try {
        return await fn()
      } finally {
        this.ledger.releaseLease(computerId, holder)
      }
    } finally {
      release()
      if (this.tails.get(computerId) === tail) this.tails.delete(computerId)
    }
  }

  private async acquire(computerId: string, holder: string) {
    const ttl = this.opts.ttlMs ?? 5 * 60_000
    const deadline = Date.now() + (this.opts.maxWaitMs ?? 10 * 60_000)
    let waited = false
    while (!this.ledger.tryLease(computerId, holder, ttl)) {
      if (!waited) this.opts.onWait?.(computerId)
      waited = true
      if (Date.now() > deadline) throw new Error(`computer ${computerId} is busy with another client; try again later`)
      await Bun.sleep(this.opts.pollMs ?? 100)
    }
  }
}
