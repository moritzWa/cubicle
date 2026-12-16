/** Real MCP + Chromium + QEMU lifecycle, synthetic auth only. */
import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { tempHome } from './helpers'

test.skipIf(process.env.CUBICLE_REAL_CUA !== '1')('auth persists across profile reuse, MCP restart, browser restart, sleep and VM restart', async () => {
  const home = tempHome()
  const env = { ...process.env, CUBICLE_HOME: home, CUBICLE_CUA_PREFIX: 'cubicle-test-', CUBICLE_BACKEND: 'cua-qemu', CUBICLE_AGENT_TOKEN: '' } as Record<string, string>
  const { Ledger } = await import('../src/ledger')
  const { Cubicle } = await import('../src/service')
  const { CuaBackend } = await import('../src/backend/cua')
  const { issueToken, callerFromToken } = await import('../src/identity')
  const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
  const token = issueToken(ledger, { name: 'auth-test' }).token
  const who = callerFromToken(ledger, token, {})
  const svc = new Cubicle(ledger, { 'cua-qemu': new CuaBackend() }, { defaultBackend: 'cua-qemu', prefix: 'cubicle-test-' })
  let id = '', client: Client | undefined
  const connect = async () => {
    const next = new Client({ name: 'auth-persistence', version: '1' })
    await next.connect(new StdioClientTransport({ command: 'bun', args: [process.env.CUBICLE_TEST_MCP_ENTRY ?? import.meta.dir + '/../bin/mcp.ts'], env, stderr: 'pipe' }))
    client = next
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result: any = await client!.callTool({ name, arguments: { agent_token: token, computer: id, ...args } }, undefined, { timeout: 180_000 })
    if (result.isError) throw new Error(result.content?.[0]?.text)
    return result.content?.[0]?.text as string
  }
  const probe = async (expected = 'AUTHENTICATED') => {
    await call('computer_navigate', { url: 'http://127.0.0.1:8765/check' })
    const page = JSON.parse(await call('computer_page'))
    if (!page.fields.some((f: any) => f.label.includes(expected))) console.error('Synthetic probe expected', expected, JSON.stringify(page))
    expect(page.url).toContain('127.0.0.1:8765/check')
    expect(page.fields.some((f: any) => f.label.includes(expected))).toBe(true)
  }
  const server = [
    'from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer',
    'class H(BaseHTTPRequestHandler):',
    ' def log_message(self, *a): pass',
    ' def do_GET(self):',
    '  self.send_response(200); self.send_header("Content-Type", "text/html")',
    '  if self.path == "/login": self.send_header("Set-Cookie", "synthetic_auth=fixture; HttpOnly; Path=/; Max-Age=3600; SameSite=Lax")',
    '  self.end_headers()',
    '  good = "synthetic_auth=fixture" in self.headers.get("Cookie", "")',
    '  page = "<h1>" + ("AUTHENTICATED" if good else "SIGNED_OUT") + "</h1><button>Probe</button><a href=/check>Check</a>"',
    "  if self.path == '/login': page += '''<script>localStorage.setItem('synthetic', 'present');location.href='/check'</script>'''",
    "  elif good: page += '''<script>if(localStorage.getItem('synthetic')!=='present')document.querySelector('h1').textContent='STORAGE_LOST'</script>'''",
    '  self.wfile.write(page.encode())',
    'ThreadingHTTPServer(("127.0.0.1",8765),H).serve_forever()',
  ].join('\n')
  const startServer = () => svc.use(who, id, async (vm) => {
    await vm.writeFile('/home/cua/auth-fixture.py', server)
    await vm.sh('setsid python3 ~/auth-fixture.py </dev/null >/dev/null 2>&1 &')
  })
  try {
    const computer = await svc.create(who, 'auth-' + Date.now().toString(36))
    id = computer.id
    await svc.use(who, id, (vm) => vm.sh('mkdir -p ~/adopted-auth'))
    svc.noteProfile(who, id, 'personal', { path: '/home/cua/adopted-auth', sites: ['synthetic.test'] })
    await startServer()
    await connect()
    await call('computer_navigate', { url: 'http://127.0.0.1:8765/login' })
    await probe()
    await call('computer_browser', { profile: 'default', url: 'http://127.0.0.1:8765/check' })
    await probe('SIGNED_OUT')
    await call('computer_browser', { profile: 'personal' })
    await probe()
    console.log('PASS adopted path, two-profile isolation and foreground/AX selection')
    await client!.close(); client = undefined
    await connect(); await probe()
    console.log('PASS new MCP process reuses selected profile without re-login')
    await call('computer_shell', { command: 'cubicle-browser stop personal' })
    await probe()
    console.log('PASS clean browser restart preserves HttpOnly auth and localStorage')
    await client!.close(); client = undefined
    await svc.stop(who, id, { sleep: true })
    await startServer()
    await connect(); await probe()
    console.log('PASS lifecycle sleep/resume preserves profile and authentication')
    await call('computer_stop')
    await client!.close(); client = undefined
    await startServer()
    await connect(); await probe()
    console.log('PASS VM stop/start plus MCP restart preserves authentication')
    const conflict = await call('computer_shell', { command: 'mkdir -p ~/.cubicle/profiles/conflict; echo keep > ~/.cubicle/profiles/conflict/marker; cubicle-browser register conflict /home/cua/adopted-auth 2>&1; cat ~/.cubicle/profiles/conflict/marker' })
    expect(conflict).toContain('already points elsewhere')
    expect(conflict).toContain('keep')
    const row = ledger.computer(id)!
    expect(row.profiles.find((p) => p.name === 'personal')!.path).toBe('/home/cua/adopted-auth')
    expect(row.cua_uid).toBe(computer.cua_uid)
  } finally {
    await client?.close()
    if (id) await svc.erase(who, id, id)
    rmSync(home, { recursive: true, force: true })
  }
}, 40 * 60_000)
