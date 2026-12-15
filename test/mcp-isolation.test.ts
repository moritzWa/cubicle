/** The isolation guarantees hold at the MCP surface agents actually use, not only in the service. */
import { test, expect, afterAll } from 'bun:test'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Ledger } from '../src/ledger'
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
  for (const n of names) expect(n).not.toMatch(/reassign|restore|erase|recreate|backup|admin/)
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
