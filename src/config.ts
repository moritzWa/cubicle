/** Cubicle config: ~/.cubicle/config.json (CUBICLE_CONFIG overrides the path). Every key is optional. */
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

export async function pasteConfig(): Promise<PasteConfig> {
  let raw: any = {}
  try {
    raw = JSON.parse(await Bun.file(configPath()).text())
  } catch {}
  return { ...PASTE_DEFAULTS, ...(raw?.paste ?? {}) }
}
