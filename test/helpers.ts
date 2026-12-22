import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from '../src/ledger'
import { Cubicle, type ServiceOpts } from '../src/service'
import { FakeBackend } from '../src/backend/fake'
import { issueToken, callerFromToken, type Caller } from '../src/identity'

export const tempHome = () => mkdtempSync(join(tmpdir(), 'cubicle-test-'))

export function setup(home = tempHome(), opts: Partial<ServiceOpts> = {}, fake = new FakeBackend()) {
  const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
  // The migration hold list is tested on its own (test/holds.test.ts and the retirement tests); here every VM is free to touch.
  const svc = new Cubicle(ledger, { fake }, { defaultBackend: 'fake', prefix: 'cubicle-test-', holdCheck: () => ({ held: false, verdict: 'migratable', reasons: [] }), ...opts })
  const agent = (name: string): Caller => {
    const { token } = issueToken(ledger, { name })
    return callerFromToken(ledger, token, {})
  }
  return { home, ledger, svc, fake, agent }
}

/** A promise plus its resolver, for holding operations open. */
export function gate<T = void>() {
  let open!: (v: T) => void
  const p = new Promise<T>((r) => (open = r))
  return { p, open }
}
