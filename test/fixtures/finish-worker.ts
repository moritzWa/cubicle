/**
 * Runs one finish in its own process and kills it (SIGKILL, no cleanup) when it reaches the named boundary.
 * Used only by test/identities.integration.test.ts: CUBICLE_HOME, CUBICLE_CUA_PREFIX and the age key env come from the test.
 */
import { Ledger } from '../../src/ledger'
import { Cubicle, holdCheckFor } from '../../src/service'
import { CuaBackend } from '../../src/backend/cua'
import { QemuBackend } from '../../src/backend/qemu'
import { ADMIN } from '../../src/identity'

const [computer, killAt] = process.argv.slice(2)
if (!computer) throw new Error('usage: finish-worker <computer id> [kill point]')
const ledger = new Ledger()
const backend = process.env.CUBICLE_TEST_BACKEND === 'qemu' ? 'qemu' : 'cua-qemu'
const svc = new Cubicle(ledger, { [backend]: backend === 'qemu' ? new QemuBackend() : new CuaBackend() }, {
  defaultBackend: backend,
  prefix: process.env.CUBICLE_CUA_PREFIX,
  lockOpts: { ttlMs: Number(process.env.CUBICLE_TEST_LEASE_MS ?? 8000) },
  holdCheck: holdCheckFor(process.env.CUBICLE_HOLDS_FILE),
  fault: (point) => {
    if (point === killAt) process.kill(process.pid, 'SIGKILL')
  },
})
const r = await svc.finish(ADMIN, computer, { actor: 'finish-worker' })
console.log(JSON.stringify(r))