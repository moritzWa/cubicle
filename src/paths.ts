/** Where Cubicle keeps its local state. CUBICLE_HOME overrides it (tests use a temp dir). */
import { mkdirSync } from 'node:fs'

export const cubicleHome = () => process.env.CUBICLE_HOME ?? `${process.env.HOME}/.cubicle`

export function ensureHome() {
  const home = cubicleHome()
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return home
}

export const ledgerDbPath = () => `${cubicleHome()}/ledger.db`
export const ledgerJsonPath = () => `${cubicleHome()}/ledger.json`
export const backupRoot = () => process.env.CUBICLE_BACKUP_DIR ?? `${cubicleHome()}/backups`
