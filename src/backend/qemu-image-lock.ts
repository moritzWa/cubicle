/** Fail-closed cross-process exclusion. A crashed owner's lock needs explicit reconciliation. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { cubicleHome } from '../paths'

const held = new AsyncLocalStorage<{ root: string; active: boolean }>()
export async function withImageLock<T>(fn: () => Promise<T>): Promise<T> {
  const root = resolve(process.env.CUBICLE_QEMU_IMAGES ?? `${cubicleHome()}/images`)
  const inherited = held.getStore()
  if (inherited?.root === root && inherited.active) return fn()
  mkdirSync(root, { recursive: true })
  const lock = join(root, '.lifecycle-lock')
  const deadline = Date.now() + Number(process.env.CUBICLE_QEMU_IMAGE_LOCK_WAIT_MS ?? 900_000)
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break }
    catch (e: any) {
      if (e.code !== 'EEXIST') throw e
      let dead = false
      try {
        const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'))
        if (Number.isInteger(owner.pid) && owner.pid > 1) {
          try { process.kill(owner.pid, 0) } catch (e: any) { dead = e.code === 'ESRCH' }
        }
      } catch {}
      if (dead || Date.now() >= deadline) throw new Error(`image lifecycle busy or recovery required: ${lock}; reconcile the owner before removing the lock`)
      await Bun.sleep(100)
    }
  }
  const token = { root, active: true }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }))
    return await held.run(token, fn)
  } finally { token.active = false; rmSync(lock, { recursive: true }) }
}
