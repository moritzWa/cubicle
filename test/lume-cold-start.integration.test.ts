/** Explicit real acceptance against one exclusively claimed, already-cut-over shared Mac. */
import { test, expect } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { Ledger } from '../src/ledger'
import { sessionFromEnv, callerFromToken } from '../src/identity'
import { makeService } from '../src/setup'
import { LumeDirectBackend } from '../src/backend/lume-direct'

const vm = process.env.CUBICLE_REAL_LUME_VM ?? ''
const token = process.env.CUBICLE_AGENT_TOKEN ?? ''
const enabled = process.env.CUBICLE_REAL_LUME_COLD === '1' && !!vm && !!token

test.skipIf(!enabled)('direct Mac cold screenshot and native input over MCP; service suspend resumes the same kernel', async () => {
  const ledger = new Ledger()
  try {
    const c = ledger.computers().find(c => c.name === vm && c.backend === 'lume-direct' && c.adopted && c.owner === 'shared')
    const claim = c && ledger.claimOf(c.id)
    if (!claim || claim.holder !== sessionFromEnv()?.id || claim.expires_at <= Date.now()) throw new Error('exclusively claim an already-cut-over shared Mac before acceptance')
  } finally { ledger.close() }
  const client = new Client({ name: 'cubicle-real-mac-acceptance', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, '../bin/mcp.ts')],
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    stderr: 'inherit',
  })
  const file = '/tmp/cubicle-cold-' + randomBytes(5).toString('hex') + '.txt'
  let documentClosed = false
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: { agent_token: token, computer: vm, ...args } }, undefined, { timeout: 1_200_000 })
    if (r.isError) throw new Error(JSON.stringify(r.content))
    return r
  }
  const shell = async (command: string) => {
    const r = await call('computer_shell', { command })
    return (r.content as any[]).filter(c => c.type === 'text').map(c => c.text).join('\n').trim()
  }
  try {
    await client.connect(transport)
    await call('computer_stop')
    // Deliberately the FIRST call after a cold start: no manual launch or permission-status warmup.
    const screenshot = await call('computer_screenshot')
    const image = (screenshot.content as any[]).find(c => c.type === 'image')
    expect(image).toBeDefined()
    expect(Buffer.from(image.data, 'base64').subarray(0, 4).equals(Buffer.from([137, 80, 78, 71]))).toBe(true)
    expect(await shell('if launchctl print gui/$(id -u)/com.trycua.spacesd >/dev/null 2>&1; then echo loaded; else echo absent; fi')).toBe('absent')
    await shell("osascript -e 'set volume output muted true'; printf initial > " + file + '; open -a TextEdit ' + file)
    const mac = await new LumeDirectBackend().connect(vm)
    let own: any
    for (let i = 0; i < 40; i++) {
      const state = JSON.parse(await mac.tool('list_windows', { app: 'TextEdit', session: 'cubicle-cold-test' }))
      own = state.windows?.find((w: any) => w.title === file.split('/').at(-1))
      if (own) break
      await Bun.sleep(250)
    }
    if (!own) throw new Error('owned TextEdit fixture did not open')
    await call('computer_click', { x: own.bounds.x + 100, y: own.bounds.y + 100 })
    await call('computer_key', { key: 'cmd+a' })
    await call('computer_type', { text: 'Cubicle cold MCP é @ proof\n' })
    await call('computer_key', { key: 'cmd+s' })
    let saved = ''
    for (let i = 0; i < 20; i++) {
      saved = new TextDecoder().decode(await mac.readFile(file))
      if (saved === 'Cubicle cold MCP é @ proof\n') break
      await Bun.sleep(250)
    }
    expect(saved).toBe('Cubicle cold MCP é @ proof\n')
    await call('computer_key', { key: 'cmd+w' })
    documentClosed = true
    const boot = await shell('sysctl -n kern.bootsessionuuid')
    const svc = makeService()
    try {
      await svc.stop(callerFromToken(svc.ledger, token), vm, { sleep: true, reason: 'exclusive direct Mac acceptance' })
    } finally { svc.ledger.close() }
    expect((await new LumeDirectBackend().status(vm)).status).toBe('stopped')
    // MCP starts the saved state. A fallback power-off would produce a different kernel UUID.
    expect(await shell('sysctl -n kern.bootsessionuuid')).toBe(boot)
    expect(new TextDecoder().decode(await (await new LumeDirectBackend().connect(vm)).readFile(file))).toBe('Cubicle cold MCP é @ proof\n')
    await call('computer_screenshot')
    console.log('cold MCP screenshot/input/save and service suspend/MCP resume passed; same kernel UUID')
  } finally {
    try {
      if (documentClosed) await shell('rm -f ' + file)
      await call('computer_stop')
    } finally { await client.close() }
  }
}, 1_800_000)
