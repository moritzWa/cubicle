/** A separate process hammering the ledger, for the concurrent-writer test. */
import { join } from 'node:path'
import { Ledger, newId } from '../../src/ledger'

const [home, owner, n] = Bun.argv.slice(2) as [string, string, string]
const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
ledger.issueAgent(owner, owner, null)
for (let i = 0; i < Number(n); i++) {
  const id = newId('cmp')
  ledger.insertComputer({
    id, name: `c${i}`, owner, backend: 'fake', cua_id: `fake:${id}`, cua_uid: null, state: 'running',
    image: null, chromium_version: null, profiles: [], disk_paths: [],
  })
  ledger.updateComputer(id, { last_used_at: new Date().toISOString() })
}
ledger.close()
