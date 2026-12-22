/** The isolation guarantees hold at the MCP surface agents actually use, not only in the service. */
import { test, expect, afterAll } from 'bun:test'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Ledger, SHARED } from '../src/ledger'
import { issueToken } from '../src/identity'
import { tempHome } from './helpers'

const home = tempHome()
const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
const A = issueToken(ledger, { name: 'agent-a' }).token
const B = issueToken(ledger, { name: 'agent-b' }).token

const transport = new StdioClientTransport({
  command: 'bun',
  args: [`${import.meta.dir}/../bin/mcp.ts`],
  env: { ...(process.env as Record<string, string>), CUBICLE_HOME: home, CUBICLE_BACKEND: 'fake', CUBICLE_AGENT_TOKEN: '' },
  stderr: 'pipe',
})
const client = new Client({ name: 'isolation-test', version: '0' })
await client.connect(transport)
afterAll(() => client.close())

const call = async (name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args })
  return { error: !!r.isError, text: r.content?.[0]?.text as string }
}

test('admin operations are not exposed as tools', async () => {
  const names = (await client.listTools()).tools.map((t) => t.name)
  expect(names).toContain('computer_create')
  expect(names).toEqual(expect.arrayContaining(['computer_claim', 'computer_release']))
  for (const n of names) expect(n).not.toMatch(/reassign|restore|erase|recreate|backup|admin|share/)
})

test('no tool tells an agent to ask the user to assign or reassign a computer', async () => {
  const { tools } = await client.listTools()
  for (const t of tools) expect(`${t.description} ${JSON.stringify(t.inputSchema)}`).not.toMatch(/reassign|cubicle share|assign (it|a computer|computers)|give (you|it) (a|the) computer/i)
})

test('agents only see and drive their own computers over MCP', async () => {
  expect((await call('computer_create', { agent_token: A, name: 'a1' })).error).toBe(false)
  expect((await call('computer_create', { agent_token: B, name: 'b1' })).error).toBe(false)

  const listA = JSON.parse((await call('computer_list', { agent_token: A })).text)
  expect(listA.map((c: any) => c.name)).toEqual(['a1'])
  const bId = JSON.parse((await call('computer_list', { agent_token: B })).text)[0].id

  expect(await call('computer_shell', { agent_token: A, command: 'echo hi' })).toEqual({ error: false, text: 'ok echo hi' })
  for (const ref of ['b1', bId]) {
    const r = await call('computer_shell', { agent_token: A, computer: ref, command: 'echo pwned' })
    expect(r.error).toBe(true)
    expect(r.text).toMatch(/No computer/)
    expect((await call('computer_stop', { agent_token: A, computer: ref })).error).toBe(true)
  }
  expect((await call('computer_shell', { agent_token: B, computer: 'b1', command: 'echo mine' })).text).toBe('ok echo mine')
})

test('calls without a valid identity are refused', async () => {
  const none = await call('computer_list', {})
  expect(none.error).toBe(true)
  expect(none.text).toMatch(/cubicle agent token/)
  expect((await call('computer_shell', { agent_token: 'cbt_guess', command: 'id' })).error).toBe(true)
})

test('a shared computer is visible to every agent; the second claimant gets busy until the first releases', async () => {
  ledger.insertComputer({
    id: 'cmp_shared00001', name: 'personal-chromium', owner: SHARED, backend: 'fake', cua_id: 'fake:personal', cua_uid: null,
    state: 'running', image: null, chromium_version: null, profiles: [], disk_paths: [], adopted: true,
  })
  for (const t of [A, B]) {
    const row = JSON.parse((await call('computer_list', { agent_token: t })).text).find((c: any) => c.name === 'personal-chromium')
    expect(row).toMatchObject({ shared: true, claim: expect.stringMatching(/^free/) })
  }
  expect((await call('computer_claim', { agent_token: A, computer: 'personal-chromium' })).text).toMatch(/^claimed personal-chromium/)
  const busy = await call('computer_claim', { agent_token: B, computer: 'personal-chromium' })
  expect(busy.error).toBe(true)
  expect(busy.text).toMatch(/personal-chromium is busy: held by agent-a since/)
  const rowB = JSON.parse((await call('computer_list', { agent_token: B })).text).find((c: any) => c.name === 'personal-chromium')
  expect(rowB.claim).toMatch(/^busy: held by agent-a/)
  expect((await call('computer_release', { agent_token: B, computer: 'personal-chromium' })).text).toMatch(/not holding/)
  expect((await call('computer_release', { agent_token: A, computer: 'personal-chromium' })).text).toBe('released personal-chromium')
  expect((await call('computer_claim', { agent_token: B, computer: 'personal-chromium' })).text).toMatch(/^claimed personal-chromium/)
  expect((await call('computer_release', { agent_token: B, computer: 'personal-chromium' })).error).toBe(false)
})

test('identities and projects are private to the agent that made them, over MCP', async () => {
  expect((await call('identity_create', { agent_token: A, name: 'private-login' })).error).toBe(false)
  const mine = JSON.parse((await call('identity_list', { agent_token: A })).text)
  expect(mine.identities.map((i: any) => i.label)).toEqual(['private-login'])
  expect(JSON.parse((await call('identity_list', { agent_token: B })).text)).toEqual({ identities: [], projects: [] })
  const probe = await call('computer_create', { agent_token: B, name: 'b-probe', identity: 'private-login' })
  const none = await call('computer_create', { agent_token: B, name: 'b-probe2', identity: 'no-such-identity' })
  expect(probe.error).toBe(true)
  expect(probe.text.replace('private-login', 'X')).toBe(none.text.replace('no-such-identity', 'X'))
  expect((await call('identity_grant', { agent_token: B, kind: 'identity', name: 'private-login', to_agent: 'agent-b' })).error).toBe(true)
})

test('computer_finish refuses a plain computer without a destination, and computer_lease blocks it', async () => {
  const held = await call('computer_finish', { agent_token: A, computer: 'a1' })
  expect(held.text).toMatch(/held by the migration inventory/) // no inventory yet: fail closed
  const c = ledger.computers().find((x) => x.name === 'a1')!
  writeFileSync(join(home, 'migration-holds.json'), JSON.stringify({ version: 1, generated_at: new Date().toISOString(), generated_at_ms: Date.now(), holds: { [c.cua_id!]: { id: c.cua_id, uid: c.cua_uid, verdict: 'migratable', reasons: [] } } }))
  const refused = await call('computer_finish', { agent_token: A, computer: 'a1' })
  expect(refused.error).toBe(true)
  expect(refused.text).toMatch(/identity/)
  expect((await call('computer_lease', { agent_token: A, computer: 'a1', action: 'hold', seconds: 600 })).error).toBe(false)
  const blocked = await call('computer_finish', { agent_token: A, computer: 'a1', discard: true })
  expect(blocked.error).toBe(true)
  expect(blocked.text).toMatch(/execution/)
  expect((await call('computer_lease', { agent_token: A, computer: 'a1', action: 'drop' })).error).toBe(false)
})
