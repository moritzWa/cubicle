/** Cubicle config: ~/.cubicle/config.json (CUBICLE_CONFIG overrides the path). Every key is optional. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { cubicleHome } from './paths'

export type PasteConfig = {
  /** 1Password vaults whose items need Touch ID on every paste. */
  approvalVaults: string[]
  /** Fields that need Touch ID on every paste, from any vault. */
  approvalFields: string[]
  /** The card to pay with when the agent does not name one (item title or id). */
  card?: string
  /** The op binary for approval reads. It runs without the service account, through the 1Password app. */
  approvalOp: string
  /** How long to wait for Touch ID before the paste counts as denied. */
  approvalTimeoutMs: number
  /** Show a macOS notification naming the item and site just before the Touch ID prompt. */
  notify: boolean
}

export const CARD_FIELDS = ['card_number', 'card_expiry', 'card_exp_month', 'card_exp_year', 'card_cvc', 'card_name'] as const

export const PASTE_DEFAULTS: PasteConfig = {
  approvalVaults: ['Finance'],
  approvalFields: [...CARD_FIELDS],
  approvalOp: 'op',
  approvalTimeoutMs: 60_000,
  notify: true,
}

export const configPath = () => process.env.CUBICLE_CONFIG ?? `${cubicleHome()}/config.json`

/** Backends a computer can be made on. 'fake' is for tests. */
export const BACKENDS = ['cua-qemu', 'qemu', 'cua-lume', 'lume-direct', 'e2b', 'fake'] as const
export const BUILTIN_BACKEND = 'cua-qemu'

/**
 * The backend new computers get when the caller does not name one: CUBICLE_BACKEND, else "backend" in
 * config.json, else cua-qemu (the Cua QEMU computers). `qemu` is the direct QEMU/HVF backend with no Cua
 * (docs/backend-qemu.md). Existing computers keep the backend recorded for them; this only picks for new ones.
 */
export function defaultBackend(): { name: string; source: 'env' | 'config' | 'default' } {
  let raw: any = {}
  try {
    raw = JSON.parse(readFileSync(configPath(), 'utf8'))
  } catch {}
  const env = process.env.CUBICLE_BACKEND
  const [name, source] = env ? [env, 'env' as const] : typeof raw?.backend === 'string' ? [raw.backend as string, 'config' as const] : [BUILTIN_BACKEND, 'default' as const]
  if (!(BACKENDS as readonly string[]).includes(name)) throw new Error(`unknown backend "${name}" (${source === 'env' ? 'CUBICLE_BACKEND' : configPath()}); use one of ${BACKENDS.filter((b) => b !== 'fake').join(', ')}`)
  return { name, source }
}

/** Write "backend" into config.json, keeping every other key. */
export function setDefaultBackend(name: string) {
  if (!(BACKENDS as readonly string[]).includes(name) || name === 'fake') throw new Error(`unknown backend "${name}"; use one of ${BACKENDS.filter((b) => b !== 'fake').join(', ')}`)
  let raw: any = {}
  try {
    raw = JSON.parse(readFileSync(configPath(), 'utf8'))
  } catch {}
  mkdirSync(dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), JSON.stringify({ ...raw, backend: name }, null, 2) + '\n')
}

export async function pasteConfig(): Promise<PasteConfig> {
  let raw: any = {}
  try {
    raw = JSON.parse(await Bun.file(configPath()).text())
  } catch {}
  return { ...PASTE_DEFAULTS, ...(raw?.paste ?? {}) }
}
