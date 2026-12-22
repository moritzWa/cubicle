import { test, expect, afterAll } from 'bun:test'
import net from 'node:net'
import { isPublicAddress, parseRequest, startSocks, REPLY } from '../src/socks'
import { chromeEgressFlags, chromeNeedsRestart, egressMode, ensureEgress, EgressUnavailable, sshArgs, sshdConfig, ensureKeys } from '../src/egress'
import { ensureBrowser } from '../src/browser'
import { egressReport } from '../src/preflight'
import { Vm } from '../src/vm'
import { tempHome } from './helpers'
import type { Computer } from '../src/ledger'

process.env.CUBICLE_HOME = tempHome()

test('cloud computers default to Mac egress, local ones to direct, and the opt-out wins', () => {
  expect(egressMode({ backend: 'e2b' })).toBe('mac')
  expect(egressMode({ backend: 'e2b', egress: null })).toBe('mac')
  expect(egressMode({ backend: 'e2b', egress: 'direct' })).toBe('direct')
  expect(egressMode({ backend: 'cua-qemu' })).toBe('direct')
  expect(egressMode({ backend: 'cua-qemu', egress: 'mac' })).toBe('mac')
  expect(egressMode({ backend: 'e2b', egress: 'bogus' })).toBe('mac')
})

test('only public internet addresses may be dialed from the Mac', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '104.16.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) expect(isPublicAddress(ip)).toBe(true)
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.100.100.100',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd7a:115c:a1e0::1', 'fc00::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:192.168.0.1', '64:ff9b::a00:1', '2001:db8::1', 'not-an-ip', 'localhost',
  ]) expect(isPublicAddress(ip)).toBe(false)
  expect(isPublicAddress('172.32.0.1')).toBe(true)
})

test('SOCKS5 request parsing', () => {
  expect(parseRequest(new Uint8Array([5, 1, 0, 3, 3]))).toBeNull()
  const host = new TextEncoder().encode('example.com')
  const req = parseRequest(new Uint8Array([5, 1, 0, 3, host.length, ...host, 1, 187, 9, 9]))!
  expect(req).toMatchObject({ cmd: 1, host: 'example.com', port: 443, atyp: 3, length: 7 + host.length })
  expect(parseRequest(new Uint8Array([5, 1, 0, 1, 8, 8, 4, 4, 0, 80]))).toMatchObject({ host: '8.8.4.4', port: 80 })
  expect(parseRequest(new Uint8Array([5, 1, 0, 4, 0x26, 0x06, 0x47, 0, ...Array(11).fill(0), 1, 0, 53]))!.host).toBe('2606:4700:0:0:0:0:0:1')
  expect(() => parseRequest(new Uint8Array([4, 1, 0, 1, 0, 0, 0, 0, 0, 0]))).toThrow('not SOCKS5')
})

/** Minimal SOCKS5 client: returns the reply code and the socket. */
async function socks(port: number, request: number[]) {
  const s = net.connect({ host: '127.0.0.1', port })
  await new Promise((r) => s.once('connect', r))
  const data: Buffer[] = []
  s.on('data', (d: Buffer) => data.push(d))
  s.write(Buffer.from([5, 1, 0]))
  s.write(Buffer.from(request))
  for (let i = 0; i < 100 && Buffer.concat(data).length < 12; i++) await Bun.sleep(10)
  const all = Buffer.concat(data)
  return { code: all[3], s, rest: () => Buffer.concat(data).subarray(12) }
}
const domainReq = (h: string, port: number) => [5, 1, 0, 3, h.length, ...Buffer.from(h), port >> 8, port & 255]

const echo = net.createServer((c) => c.pipe(c))
await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()))
const echoPort = (echo.address() as net.AddressInfo).port
afterAll(() => echo.close())

test('hostnames are resolved on the Mac side and traffic flows', async () => {
  const looked: string[] = []
  const srv = await startSocks({ allow: () => true, lookup: async (h) => (looked.push(h), ['127.0.0.1']) })
  const { code, s, rest } = await socks(srv.port, domainReq('only-the-mac-knows.test', echoPort))
  expect(code).toBe(REPLY.ok)
  expect(looked).toEqual(['only-the-mac-knows.test'])
  s.write('ping')
  for (let i = 0; i < 100 && rest().length < 4; i++) await Bun.sleep(10)
  expect(rest().toString()).toBe('ping')
  s.destroy()
  await srv.stop()
})

test('a name with an address this Mac cannot reach falls through to the next one (IPv6 first, IPv4 works)', async () => {
  const srv = await startSocks({ allow: () => true, lookup: async () => ['::1', '127.0.0.1'] })
  const { code, s } = await socks(srv.port, domainReq('dual-stack.test', echoPort))
  expect(code).toBe(REPLY.ok)
  s.destroy()
  const dead = net.createServer()
  await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()))
  const deadPort = (dead.address() as net.AddressInfo).port
  await new Promise<void>((r) => dead.close(() => r()))
  expect((await socks(srv.port, domainReq('nothing-listens.test', deadPort))).code).toBe(REPLY.refused)
  await srv.stop()
})

test("a page cannot reach the Mac's own services or the home network through the tunnel", async () => {
  const srv = await startSocks({ lookup: async () => ['127.0.0.1'] })
  expect((await socks(srv.port, [5, 1, 0, 1, 127, 0, 0, 1, echoPort >> 8, echoPort & 255])).code).toBe(REPLY.notAllowed)
  expect((await socks(srv.port, domainReq('rebind.example', echoPort))).code).toBe(REPLY.notAllowed)
  expect((await socks(srv.port, [5, 1, 0, 1, 192, 168, 1, 1, 0, 80])).code).toBe(REPLY.notAllowed)
  await srv.stop()
})

test('UDP and BIND are refused', async () => {
  const srv = await startSocks({ allow: () => true })
  expect((await socks(srv.port, [5, 3, 0, 1, 0, 0, 0, 0, 0, 0])).code).toBe(REPLY.cmdUnsupported)
  expect((await socks(srv.port, [5, 2, 0, 1, 1, 1, 1, 1, 0, 80])).code).toBe(REPLY.cmdUnsupported)
  await srv.stop()
})

test('Chromium gets a fixed SOCKS proxy with remote DNS, and a direct-started Chromium is restarted', () => {
  expect(chromeEgressFlags('mac')).toEqual(['--proxy-server=socks5://127.0.0.1:1080', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'])
  expect(chromeEgressFlags('direct')).toEqual([])
  const direct = '/opt/google/chrome/chrome --no-first-run --start-maximized about:blank'
  const proxied = direct + ' --proxy-server=socks5://127.0.0.1:1080'
  expect(chromeNeedsRestart(direct, 'mac')).toBe(true)
  expect(chromeNeedsRestart(proxied, 'mac')).toBe(false)
  expect(chromeNeedsRestart(proxied, 'direct')).toBe(true)
  expect(chromeNeedsRestart(direct, 'direct')).toBe(false)
})

test('the guest sshd only allows the one reverse forward, on loopback, by key', () => {
  const cfg = sshdConfig('/home/user')
  for (const line of ['ListenAddress 127.0.0.1', 'PasswordAuthentication no', 'AllowTcpForwarding remote', 'GatewayPorts no', 'PermitListen 127.0.0.1:1080'])
    expect(cfg).toContain(line)
  const keys = ensureKeys('cmp_test')
  const args = sshArgs('cmp_test', keys, '2222-sbx.e2b.app', 'user', 40000)
  expect(args).toContain('StrictHostKeyChecking=yes')
  expect(args).toContain('ExitOnForwardFailure=yes')
  expect(args).toContain('127.0.0.1:1080:127.0.0.1:40000')
  expect(args.find((a) => a.startsWith('ProxyCommand='))).toContain(`wss://2222-sbx.e2b.app/${keys.token}`)
})

const fakeVm = (handler: (cmd: string) => string, publicHost = true) => {
  const cmds: string[] = []
  const files: Record<string, string> = {}
  const vm = new Vm({
    id: 'sbx1', home: '/home/user', display: ':0',
    sh: async (cmd: string) => (cmds.push(cmd), handler(cmd)),
    writeFile: async (p: string, d: any) => void (files[p] = String(d)),
    publicHost: publicHost ? (port: number) => `${port}-sbx1.e2b.app` : undefined,
  } as any)
  return { vm, cmds, files }
}

test('fail closed: no tunnel within the wait means the browser tool is refused, not run direct', async () => {
  let started = 0
  const { vm, cmds } = fakeVm((cmd) => (cmd.includes('echo GUEST_OK') ? 'GUEST_OK' : ''))
  const err = await ensureEgress(vm, { id: 'cmp_down', cua_id: 'sbx1' }, { waitMs: 50, startTunnel: () => void started++ }).catch((e) => e)
  expect(err).toBeInstanceOf(EgressUnavailable)
  expect(String(err.message)).toStartWith('egress via your Mac unavailable')
  expect(started).toBe(1)
  expect(cmds.some((c) => c.includes('nc -z'))).toBe(true)

  // ensureBrowser never launches Chromium when egress is unavailable
  const b = fakeVm(() => '')
  const c = { backend: 'e2b', profiles: [], id: 'cmp_down', cua_id: 'sbx1' } as unknown as Computer
  await expect(ensureBrowser(b.vm, c, 'default', undefined, { ensureEgress: async () => { throw new EgressUnavailable('test') } })).rejects.toThrow('egress via your Mac unavailable')
  expect(b.cmds.some((x) => x.includes('google-chrome'))).toBe(false)
})

test('a computer without an exposed port cannot do Mac egress', async () => {
  const { vm } = fakeVm(() => '', false)
  await expect(ensureEgress(vm, { id: 'cmp_x', cua_id: 'x' }, { waitMs: 10, startTunnel: () => {} })).rejects.toThrow('no exposed port')
})

test('tunnel up: guest endpoint installed with the restricted key, Chromium (re)started with the proxy', async () => {
  const { vm, files } = fakeVm((cmd) => (cmd.includes('echo GUEST_OK') ? 'GUEST_OK' : cmd.includes('nc -z') ? 'up' : ''))
  await ensureEgress(vm, { id: 'cmp_up', cua_id: 'sbx1' }, { startTunnel: () => {} })
  expect(files['/home/user/.cubicle/egress/authorized_keys']).toStartWith('restrict,port-forwarding,permitlisten="127.0.0.1:1080" ssh-ed25519 ')
  expect(files['/home/user/.cubicle/egress/sshd_config']).toContain('PermitListen 127.0.0.1:1080')

  const b = fakeVm((cmd) => (cmd.includes('/proc/') ? '/opt/google/chrome/chrome --no-first-run about:blank' : ''))
  const c = { backend: 'e2b', profiles: [], id: 'cmp_up', cua_id: 'sbx1' } as unknown as Computer
  await ensureBrowser(b.vm, c, 'default', 'https://example.com', { ensureEgress: async () => {} })
  const kill = b.cmds.findIndex((x) => x.startsWith('pkill -x chrome'))
  const launch = b.cmds.findIndex((x) => x.includes('google-chrome'))
  expect(kill).toBeGreaterThan(-1)
  expect(launch).toBeGreaterThan(kill)
  expect(b.cmds[launch]).toContain("'--proxy-server=socks5://127.0.0.1:1080'")
  expect(b.cmds[launch]).toContain("'--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'")
  expect(b.cmds.some((x) => x.includes('WebRtcIPHandlingPolicy'))).toBe(true)
})

test('doctor reports the Mac IP match, a down tunnel, and stopped computers', async () => {
  const c = (backend: string, egress: any = null) => ({ name: 't', backend, egress }) as Computer
  const t = (via: string, direct: string) => ({ sh: async (cmd: string) => (cmd.includes('socks5') ? via : direct) }) as any
  expect(await egressReport(c('e2b'), '203.0.113.5', t('203.0.113.5', '34.1.2.3'), 'running')).toMatchObject({ ok: true, detail: expect.stringContaining('via your Mac (same as this Mac)') })
  const down = await egressReport(c('e2b'), '203.0.113.5', t('', '34.1.2.3'), 'running')
  expect(down.ok).toBe(false)
  expect(down.detail).toContain('egress via your Mac unavailable')
  expect(await egressReport(c('cua-qemu'), '203.0.113.5', t('', '203.0.113.5'), 'running')).toMatchObject({ ok: true, detail: expect.stringContaining('same as this Mac') })
  expect((await egressReport(c('cua-qemu'), null, null, 'stopped')).detail).toContain('not checked')
})
