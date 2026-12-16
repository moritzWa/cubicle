/**
 * Real check of the Touch ID path: reads a fake card through the 1Password app, as computer_paste does.
 * Expect one Touch ID prompt on the Mac. Prints lengths only, never values.
 *   bun test/e2e-card-approval.ts ["Cubicle demo (fake test card)"]
 */
import { PASTE_DEFAULTS } from '../src/config'
import { approvedField, getApproved } from '../src/approval'

const ref = process.argv[2] ?? 'Cubicle demo (fake test card)'
const cfg = { ...PASTE_DEFAULTS, notify: false, approvalTimeoutMs: Number(process.env.APPROVAL_TIMEOUT_MS ?? 120_000) }
const t0 = Date.now()
const item = await getApproved(cfg, ref).catch((e) => {
  console.log(JSON.stringify({ status: e.code ?? 'error', reason: e.message, ms: Date.now() - t0 }))
  process.exit(1)
})
const lengths = Object.fromEntries(['card_number', 'card_expiry', 'card_cvc'].map((f) => [f, approvedField(item, f).length]))
console.log(JSON.stringify({ status: 'approved', item: item.title, vault: item.vault, lengths, ms: Date.now() - t0 }))
