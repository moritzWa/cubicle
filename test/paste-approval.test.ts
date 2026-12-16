import { test, expect, mock, beforeEach } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The page and focus come from Chrome's accessibility bus; fake them.
const page = { url: 'https://shop.example.com/checkout', role: 'entry' }
mock.module('../src/accessibility', () => ({
  currentUrl: async () => page.url,
  focusedElement: async () => ({ role: page.role, name: 'field' }),
  normalizeUrl: (u: string) => u,
}))
const { paste, forgetCardApprovals, CARD_APPROVAL_MS } = await import('../src/paste')
const { PASTE_DEFAULTS } = await import('../src/config')
const { approvalEnv, expiry } = await import('../src/approval')

// A fake op on PATH (the service-account side) and as the approval op (the 1Password app side).
const dir = mkdtempSync(join(tmpdir(), 'cubicle-fakeop-'))
const fakeOp = join(dir, 'op')
copyFileSync(join(import.meta.dir, 'fixtures/fake-op.sh'), fakeOp)
chmodSync(fakeOp, 0o755)
process.env.FAKE_OP_DIR = dir
process.env.CUBICLE_OP = fakeOp
process.env.OP_SERVICE_ACCOUNT_TOKEN = 'ops_fake_service_account'
const log = join(dir, 'calls.log')

const cfg = { ...PASTE_DEFAULTS, approvalOp: fakeOp, approvalTimeoutMs: 1000, notify: false, card: 'card1' }
const typed: string[] = []
const vm = { typeSecret: async (v: string) => void typed.push(v) } as any
let events: string[] = []
let clock = 1_000_000
const deps = { config: cfg, audit: (a: string, d: string) => void events.push(a + ' ' + d), agent: 'agent-a', now: () => clock }
const prompts = () => calls().filter((c) => c.includes('item get')).length
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : [])
const mode = (m: string) => writeFileSync(join(dir, 'mode'), m)

beforeEach(() => {
  forgetCardApprovals()
  clock = 1_000_000
  typed.length = 0
  events = []
  rmSync(log, { force: true })
  mode('ok')
  page.url = 'https://shop.example.com/checkout'
  page.role = 'entry'
})

test('card number goes through the 1Password app, never the service account, and the model sees no value', async () => {
  const r = await paste(vm, { from: '1password', field: 'card_number' }, deps)
  expect(r).toEqual({ status: 'pasted', from: '1password', label: 'Test Visa/card_number', chars: 16, approved: 'touch_id', site: 'example.com' })
  expect(JSON.stringify(r)).not.toContain('4242')
  expect(typed).toEqual(['4242424242424242'])
  // a signout first, so Touch ID is asked every time; every call without the token and past the wrapper
  expect(calls()).toEqual([' shim=1 signout', ' shim=1 item get card1 --format json --reveal'])
  expect(events).toEqual(['paste_approval_asked card1/card_number on example.com', 'paste_approved Test Visa/card_number on example.com'])
})

test('expiry, cvc and name come out in the shapes checkout forms want', async () => {
  const want = { card_expiry: '12/28', card_exp_month: '12', card_exp_year: '2028', card_cvc: '123', card_name: 'Sam Test' } as const
  for (const [field, value] of Object.entries(want)) {
    expect((await paste(vm, { from: '1password', field: field as keyof typeof want }, deps)).status).toBe('pasted')
    expect(typed.at(-1)).toBe(value)
  }
  expect(expiry('3/2029')).toEqual({ mm: '03', yyyy: '2029' })
})

test('denied Touch ID types nothing and says denied', async () => {
  mode('deny')
  const r = await paste(vm, { from: '1password', field: 'card_number' }, deps)
  expect(r).toEqual({ status: 'denied', reason: 'Touch ID was declined', label: 'card1/card_number', site: 'example.com' })
  expect(typed).toEqual([])
  expect(events.at(-1)).toBe('paste_denied card1/card_number on example.com: denied')
})

test('an unanswered prompt times out as denied', async () => {
  mode('hang')
  const r = await paste(vm, { from: '1password', field: 'card_cvc' }, deps)
  expect(r.status).toBe('denied')
  expect(typed).toEqual([])
  expect(events.at(-1)).toContain(': timeout')
})

test('no 1Password app: refused, with no fallback to the service account', async () => {
  for (const m of ['noapp', 'sa']) {
    mode(m)
    rmSync(log, { force: true })
    const r = await paste(vm, { from: '1password', field: 'card_number' }, deps)
    expect(r.status).toBe('refused')
    expect(typed).toEqual([])
    expect(calls().length).toBeGreaterThan(0)
    expect(calls().some((c) => c.startsWith('SA'))).toBe(false)
  }
})

test('the approval env drops the service-account token and skips the op wrapper', () => {
  expect(approvalEnv({ OP_SERVICE_ACCOUNT_TOKEN: 'ops_x', HOME: '/h' })).toEqual({ HOME: '/h', OP_SHIM_OFF: '1' })
})

test('cards only go into https pages, and need a named or default card', async () => {
  page.url = 'http://shop.example.com/checkout'
  expect((await paste(vm, { from: '1password', field: 'card_number' }, deps)).status).toBe('refused')
  page.url = 'https://shop.example.com/checkout'
  const r = await paste(vm, { from: '1password', field: 'card_number' }, { ...deps, config: { ...cfg, card: undefined } })
  expect(r.status).toBe('refused')
  expect(calls()).toEqual([]) // refused before any Touch ID prompt
})

test('a card with websites saved on it only goes into those sites', async () => {
  const r = await paste(vm, { from: '1password', field: 'card_number', item: 'card2' }, deps)
  expect(r).toEqual({ status: 'refused', reason: 'domain mismatch' })
  expect(typed).toEqual([])
})

test('a login in the approval vault asks Touch ID; one in Main does not', async () => {
  page.role = 'password text'
  expect(await paste(vm, { from: '1password', field: 'password' }, deps)).toMatchObject({ status: 'pasted', label: 'Shop login/password' })
  expect(calls().every((c) => c.startsWith('SA'))).toBe(true)
  expect(typed).toEqual(['secret-from-service-account'])

  // Finance logins are invisible to the service account: found and read through the app
  rmSync(log, { force: true })
  page.url = 'https://login.bank.test/'
  expect(await paste(vm, { from: '1password', field: 'password' }, deps)).toMatchObject({ status: 'pasted', label: 'Bank/password', approved: 'touch_id' })
  expect(typed.at(-1)).toBe('bankpw')
  expect(calls().filter((c) => !c.startsWith('SA'))).toEqual([
    ' shim=1 signout',
    ' shim=1 item list --vault Finance --categories Login --format json',
    ' shim=1 item get bank1 --format json --reveal',
  ])
})

test('one Touch ID approval covers a checkout: three fields, one prompt, every paste logged', async () => {
  for (const field of ['card_number', 'card_expiry', 'card_cvc'] as const)
    expect(await paste(vm, { from: '1password', field }, deps)).toMatchObject({ status: 'pasted', approved: 'touch_id', label: 'Test Visa/' + field })
  expect(typed).toEqual(['4242424242424242', '12/28', '123'])
  expect(prompts()).toBe(1)
  expect(events).toEqual([
    'paste_approval_asked card1/card_number on example.com',
    'paste_approved Test Visa/card_number on example.com',
    'paste_approved Test Visa/card_expiry on example.com (same Touch ID approval)',
    'paste_approved Test Visa/card_cvc on example.com (same Touch ID approval)',
  ])
})

test('the approval lasts 2 minutes', async () => {
  await paste(vm, { from: '1password', field: 'card_number' }, deps)
  clock += CARD_APPROVAL_MS - 1
  await paste(vm, { from: '1password', field: 'card_expiry' }, deps)
  expect(prompts()).toBe(1)
  clock += 1
  await paste(vm, { from: '1password', field: 'card_cvc' }, deps)
  expect(prompts()).toBe(2)
})

test('another origin, card or agent asks again', async () => {
  await paste(vm, { from: '1password', field: 'card_number' }, deps)
  page.url = 'https://pay.example.com/checkout' // same registrable domain, different origin
  await paste(vm, { from: '1password', field: 'card_expiry' }, deps)
  expect(prompts()).toBe(2)
  await paste(vm, { from: '1password', field: 'card_cvc', item: 'card2' }, deps) // different card (refused: its own sites)
  expect(prompts()).toBe(3)
  await paste(vm, { from: '1password', field: 'card_cvc' }, { ...deps, agent: 'agent-b' })
  expect(prompts()).toBe(4)
})

test('a field already typed, or a declined first prompt, asks again', async () => {
  await paste(vm, { from: '1password', field: 'card_number' }, deps)
  await paste(vm, { from: '1password', field: 'card_number' }, deps)
  expect(prompts()).toBe(2)

  forgetCardApprovals()
  rmSync(log, { force: true })
  mode('deny')
  expect((await paste(vm, { from: '1password', field: 'card_number' }, deps)).status).toBe('denied')
  mode('ok')
  expect((await paste(vm, { from: '1password', field: 'card_expiry' }, deps)).status).toBe('pasted')
  expect(prompts()).toBe(2)
})

