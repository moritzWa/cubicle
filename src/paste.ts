/**
 * computer_paste: type a value into the focused field without the model seeing it.
 * Sources: a 1Password item field, or a locally stashed value.
 * Cards, and items in an approval vault, need the user's Touch ID on every paste.
 */
import { Vm } from './vm'
import { currentUrl, focusedElement, normalizeUrl } from './accessibility'
import { domainMatches, getField, listItems, resolveItem, rootDomain, SecretError, type Field, type ItemRef } from './broker'
import { getValue, listValues } from './stash'
import { pasteConfig, CARD_FIELDS, type PasteConfig } from './config'
import { ApprovalError, approvedField, findApprovedLogin, getApproved, notify, type ApprovedItem } from './approval'

export type CardField = (typeof CARD_FIELDS)[number]
export type PasteField = Field | CardField

export type PasteSource =
  | { from: '1password'; field: PasteField; item?: string }
  | { from: 'stash'; name: string }

export type PasteResult =
  | { status: 'pasted'; from: string; label: string; chars: number; approved?: 'touch_id'; site?: string }
  | { status: 'refused'; reason: string }
  | { status: 'needs_human'; reason: string }
  | { status: 'denied'; reason: string; label: string; site: string }

/** Audit hook: the MCP server writes these to the ledger (cubicle events). Labels only, never values. */
export type Audit = (action: string, detail: string) => void

export type PasteDeps = {
  audit?: Audit
  config?: PasteConfig
  /** Who is pasting; a card approval is only reused by the same agent. */
  agent?: string
  /** Clock, for tests. */
  now?: () => number
}

/** One Touch ID approval covers one checkout: the same card, site origin and agent, for this long. */
export const CARD_APPROVAL_MS = 2 * 60_000

/**
 * Card values approved with Touch ID, held in memory only, as byte buffers so they can be
 * zeroed. One entry per agent. Each field is zeroed once typed, everything at expiry.
 */
type CardApproval = { ref: string; origin: string; title: string; expires: number; values: Map<string, Uint8Array>; timer?: ReturnType<typeof setTimeout> }
const cardApprovals = new Map<string, CardApproval>()

function forget(agent: string) {
  const a = cardApprovals.get(agent)
  if (!a) return
  for (const b of a.values.values()) b.fill(0)
  a.values.clear()
  if (a.timer) clearTimeout(a.timer)
  cardApprovals.delete(agent)
}

/** Drop every held approval (tests, shutdown). */
export const forgetCardApprovals = () => [...cardApprovals.keys()].forEach(forget)

function holdCard(agent: string, ref: string, origin: string, item: ApprovedItem, typed: CardField, now: number) {
  forget(agent)
  const values = new Map<string, Uint8Array>()
  for (const f of CARD_FIELDS) {
    if (f === typed) continue
    const v = approvedField(item, f)
    if (v) values.set(f, new TextEncoder().encode(v))
  }
  if (!values.size) return
  const timer = setTimeout(() => cardApprovals.get(agent)?.expires === now + CARD_APPROVAL_MS && forget(agent), CARD_APPROVAL_MS)
  ;(timer as any).unref?.()
  cardApprovals.set(agent, { ref, origin, title: item.title, expires: now + CARD_APPROVAL_MS, values, timer })
}

/** A held value for this exact card, origin and agent, removed from the hold. Anything else asks again. */
function takeCard(agent: string, ref: string, origin: string, field: CardField, now: number): { title: string; bytes: Uint8Array } | null {
  const a = cardApprovals.get(agent)
  if (!a) return null
  if (now >= a.expires) return forget(agent), null
  if (a.ref !== ref || a.origin !== origin) return null
  const bytes = a.values.get(field)
  if (!bytes) return null
  a.values.delete(field)
  const title = a.title
  if (!a.values.size) forget(agent)
  return { title, bytes }
}

const isCard = (f: string): f is CardField => (CARD_FIELDS as readonly string[]).includes(f)

/** The focused element must accept text; a password must land in a password field. */
async function checkFocus(vm: Vm, isPassword: boolean): Promise<string | null> {
  const focus = await focusedElement(vm)
  if (focus.role !== 'entry' && focus.role !== 'password text')
    return `focus is ${focus.role ?? 'nothing'}, not a text field`
  if (isPassword && focus.role !== 'password text')
    return `focused field "${focus.name}" is not a password field`
  return null
}

export async function paste(vm: Vm, source: PasteSource, deps: PasteDeps = {}): Promise<PasteResult> {
  if (source.from === 'stash') {
    // Resolve the name first: "no such value" is more useful than "wrong focus".
    const value = await getValue(source.name)
    if (value === null) {
      const known = (await listValues()).map((v) => v.name)
      return {
        status: 'refused',
        reason: `no stashed value "${source.name}". Known: ${known.join(', ') || '(none)'}. The user adds one with: cubicle stash ${source.name} --file <path>`,
      }
    }
    const badFocus = await checkFocus(vm, false)
    if (badFocus) return { status: 'refused', reason: badFocus }
    await vm.typeSecret(value)
    return { status: 'pasted', from: 'stash', label: source.name, chars: value.length }
  }

  const cfg = deps.config ?? (await pasteConfig())
  const audit = deps.audit ?? (() => {})
  const field = source.field

  const badFocus = await checkFocus(vm, field === 'password')
  if (badFocus) return { status: 'refused', reason: badFocus }

  // 1Password: the domain comes from Chrome itself, never from the caller.
  const url = normalizeUrl(await currentUrl(vm))
  if (!url) return { status: 'refused', reason: 'no page url' }
  const site = rootDomain(url) ?? ''

  if (isCard(field)) {
    if (!url.startsWith('https://')) return { status: 'refused', reason: 'card details only go into https pages' }
    const ref = source.item ?? cfg.card
    if (!ref) return { status: 'refused', reason: 'no card named: pass item, or the user sets paste.card in ~/.cubicle/config.json' }
    const agent = deps.agent ?? ''
    const now = deps.now ?? Date.now
    const origin = new URL(url).origin
    const held = takeCard(agent, ref, origin, field, now())
    if (held) {
      const value = new TextDecoder().decode(held.bytes)
      held.bytes.fill(0)
      const label = `${held.title}/${field}`
      await vm.typeSecret(value)
      audit('paste_approved', `${label} on ${site} (same Touch ID approval)`)
      return { status: 'pasted', from: '1password', label, chars: value.length, approved: 'touch_id', site }
    }
    return approved(vm, cfg, audit, field, site, url, ref, () => getApproved(cfg, ref), (item) => holdCard(agent, ref, origin, item, field, now()))
  }

  let item: ItemRef
  try {
    item = source.item ? await namedItem(source.item) : await resolveItem(url)
  } catch (e) {
    if (e instanceof SecretError) {
      // Logins in an approval vault are invisible to the service account: look there, with Touch ID.
      if (e.code === 'no_match' && cfg.approvalVaults.length && !source.item)
        return approved(vm, cfg, audit, field, site, url, `login for ${site}`, () => findApprovedLogin(cfg, url))
      return e.code === 'locked'
        ? { status: 'needs_human', reason: e.message }
        : { status: 'refused', reason: `${e.code}: ${e.message}` }
    }
    throw e
  }
  if (!domainMatches(url, item.urls)) return { status: 'refused', reason: 'domain mismatch' }
  if ((item.vault && cfg.approvalVaults.includes(item.vault)) || cfg.approvalFields.includes(field))
    return approved(vm, cfg, audit, field, site, url, item.title, () => getApproved(cfg, item.id))

  let value: string
  try {
    value = await getField(item.id, field as Field)
  } catch (e) {
    if (e instanceof SecretError && e.code === 'locked')
      return { status: 'needs_human', reason: e.message }
    throw e
  }
  if (!value) return { status: 'refused', reason: `item has no ${field}` }
  await vm.typeSecret(value)
  return { status: 'pasted', from: '1password', label: `${item.title}/${field}`, chars: value.length }
}

async function namedItem(ref: string): Promise<ItemRef> {
  const hit = (await listItems()).find((i) => i.id === ref || i.title === ref)
  if (!hit) throw new SecretError('no_match', `no 1Password item "${ref}" the agents can read`)
  return hit
}

/** Read through the 1Password app (Touch ID), check the site, type, and audit every outcome. */
async function approved(
  vm: Vm,
  cfg: PasteConfig,
  audit: Audit,
  field: PasteField,
  site: string,
  url: string,
  wanted: string,
  read: () => Promise<ApprovedItem | null>,
  onApproved?: (item: ApprovedItem) => void,
): Promise<PasteResult> {
  audit('paste_approval_asked', `${wanted}/${field} on ${site}`)
  await notify(cfg, `An agent wants to fill ${wanted} (${field.replace('_', ' ')}) on ${site}`)
  let item: ApprovedItem | null
  try {
    item = await read()
  } catch (e) {
    if (e instanceof ApprovalError) {
      if (e.code === 'denied' || e.code === 'timeout') {
        audit('paste_denied', `${wanted}/${field} on ${site}: ${e.code}`)
        return { status: 'denied', reason: e.message, label: `${wanted}/${field}`, site }
      }
      audit('paste_refused', `${wanted}/${field} on ${site}: ${e.code}`)
      return { status: 'refused', reason: `${e.code}: ${e.message}` }
    }
    throw e
  }
  if (!item) {
    audit('paste_refused', `${wanted}/${field} on ${site}: no single match`)
    return { status: 'refused', reason: `no_match: no single 1Password item for ${site} in ${cfg.approvalVaults.join(', ')}` }
  }
  const label = `${item.title}/${field}`
  // A card with websites saved on it only goes into those sites; a login always must match.
  if ((item.urls.length || !isCard(field)) && !domainMatches(url, item.urls)) {
    audit('paste_refused', `${label} on ${site}: domain mismatch`)
    return { status: 'refused', reason: 'domain mismatch' }
  }
  const value = approvedField(item, field)
  if (!value) return { status: 'refused', reason: `item has no ${field}` }
  onApproved?.(item)
  await vm.typeSecret(value)
  audit('paste_approved', `${label} on ${site}`)
  return { status: 'pasted', from: '1password', label, chars: value.length, approved: 'touch_id', site }
}
