/**
 * Reads that need the user's Touch ID: payment cards, and any item in an approval vault.
 * They go through the 1Password desktop app, never the service account, so macOS asks
 * for Touch ID on every read. Values stay in this process; never log them.
 */
import { getDomain } from 'tldts'
import type { PasteConfig } from './config'

export class ApprovalError extends Error {
  constructor(public code: 'denied' | 'timeout' | 'unavailable' | 'not_found', message: string) {
    super(message)
  }
}

/** Env for the approval op: no service-account token, and past the agents' op wrapper. */
export function approvalEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && k !== 'OP_SERVICE_ACCOUNT_TOKEN') out[k] = v
  out.OP_SHIM_OFF = '1'
  return out
}

async function run(cfg: PasteConfig, args: string[]): Promise<string> {
  const proc = Bun.spawn([cfg.approvalOp, ...args], { stdout: 'pipe', stderr: 'pipe', env: approvalEnv() })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), cfg.approvalTimeoutMs)))
  const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  const first = await Promise.race([done, timeout])
  clearTimeout(timer)
  if (first === 'timeout') {
    proc.kill()
    throw new ApprovalError('timeout', 'no Touch ID answer in time')
  }
  const [out, err, code] = first
  if (code === 0) return out.trim()
  if (/service account/i.test(err))
    throw new ApprovalError('unavailable', 'op answered as a service account; approval reads only go through the 1Password app')
  if (/dismiss|denied|cancel|authorization (was )?(declined|prompt)|not authorized/i.test(err))
    throw new ApprovalError('denied', 'Touch ID was declined')
  if (/desktop app|app integration|connect(ing)? to|not signed in|no accounts configured/i.test(err))
    throw new ApprovalError('unavailable', '1Password app integration is off or the app is not running (Settings > Developer > Integrate with 1Password CLI)')
  if (/isn't an item|no item|not found/i.test(err)) throw new ApprovalError('not_found', err.trim().slice(0, 200))
  throw new ApprovalError('unavailable', `op failed: ${err.trim().slice(0, 200)}`)
}

/** Drop the app session so this read asks for Touch ID again instead of riding a recent unlock. */
const fresh = (cfg: PasteConfig) => run(cfg, ['signout']).catch(() => {})

export type ApprovedItem = { id: string; title: string; vault: string; category: string; urls: string[]; fields: any[] }

const toItem = (j: any): ApprovedItem => ({
  id: j.id,
  title: j.title,
  vault: j.vault?.name ?? '',
  category: j.category ?? '',
  urls: (j.urls ?? []).map((u: any) => u.href).filter(Boolean),
  fields: j.fields ?? [],
})

/** One Touch ID prompt: read a whole item through the 1Password app. */
export async function getApproved(cfg: PasteConfig, ref: string): Promise<ApprovedItem> {
  await fresh(cfg)
  return toItem(JSON.parse(await run(cfg, ['item', 'get', ref, '--format', 'json', '--reveal'])))
}

/** One Touch ID prompt: find the login for a page in the approval vaults, then read it in the same app session. */
export async function findApprovedLogin(cfg: PasteConfig, pageUrl: string): Promise<ApprovedItem | null> {
  const page = getDomain(pageUrl)
  if (!page || cfg.approvalVaults.length === 0) return null
  await fresh(cfg)
  const hits: any[] = []
  for (const vault of cfg.approvalVaults) {
    const list = JSON.parse(await run(cfg, ['item', 'list', '--vault', vault, '--categories', 'Login', '--format', 'json']))
    for (const i of list) if ((i.urls ?? []).some((u: any) => getDomain(u.href ?? '') === page)) hits.push(i)
  }
  if (hits.length !== 1) return null
  return toItem(JSON.parse(await run(cfg, ['item', 'get', hits[0].id, '--format', 'json', '--reveal'])))
}

const byId = (item: ApprovedItem, ...ids: string[]) =>
  item.fields.find((f) => ids.includes(f.id) || ids.includes(String(f.label ?? '').toLowerCase()))?.value ?? ''

/** A field of an item read with Touch ID. Card expiry comes out as MM/YY. */
export function approvedField(item: ApprovedItem, field: string): string {
  if (field === 'username') return byId(item, 'username')
  if (field === 'password') return byId(item, 'password')
  if (field === 'card_number') return String(byId(item, 'ccnum', 'number')).replace(/\s+/g, '')
  if (field === 'card_cvc') return byId(item, 'cvv', 'verification number')
  if (field === 'card_name') return byId(item, 'cardholder', 'cardholder name')
  const exp = expiry(byId(item, 'expiry', 'expiry date'))
  if (!exp) return ''
  if (field === 'card_expiry') return `${exp.mm}/${exp.yyyy.slice(2)}`
  if (field === 'card_exp_month') return exp.mm
  if (field === 'card_exp_year') return exp.yyyy
  return ''
}

/** 1Password stores expiry as YYYYMM; people type MM/YYYY or MM/YY. */
export function expiry(v: string): { mm: string; yyyy: string } | null {
  const s = String(v).trim()
  let m = s.match(/^(\d{4})(\d{2})$/)
  if (m) return { yyyy: m[1]!, mm: m[2]! }
  m = s.match(/^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/)
  if (m) return { mm: m[1]!.padStart(2, '0'), yyyy: m[2]!.length === 2 ? `20${m[2]}` : m[2]! }
  return null
}

/** A macOS notification naming what is about to be approved. Best effort. */
export async function notify(cfg: PasteConfig, message: string) {
  if (!cfg.notify || process.platform !== 'darwin') return
  const esc = (s: string) => s.replace(/["\\]/g, '')
  await Bun.spawn(['osascript', '-e', `display notification "${esc(message)}" with title "Cubicle: Touch ID to paste"`], { stdout: 'ignore', stderr: 'ignore' }).exited.catch(() => {})
}
