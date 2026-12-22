/**
 * Real QEMU VM: the guest cannot reach this Mac's loopback or LAN, and still has the internet through the gateway.
 * Slow, boots a VM: only with CUBICLE_REAL_QEMU_NET=1, through heavy-job, Cua out of the path:
 *
 *   python3 ~/.claude/scripts/heavy-job.py --wait -- env -i HOME=<empty tmp dir> PATH=<dir with bun>:/opt/homebrew/bin:/usr/bin:/bin \
 *     CUBICLE_REAL_QEMU_NET=1 CUBICLE_CUA_BIN=/nonexistent/cua CUBICLE_QEMU_IMAGES=~/.cubicle/images \
 *     CUBICLE_BOUNCER_BIN=... bun test test/qemu-net.integration.test.ts --timeout 3600000
 *
 * Creates and deletes only cubicle-test-net-<rand>. Listeners on this Mac count every connection that reaches them.
 */
import { test, expect, describe, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

const REAL = process.env.CUBICLE_REAL_QEMU_NET === '1'
const name = `cubicle-test-net-${randomBytes(2).toString('hex')}`
const work = REAL ? mkdtempSync(join(tmpdir(), 'cubicle-test-net-')) : ''
if (REAL) {
  process.env.CUBICLE_HOME = join(work, 'home')
  process.env.CUBICLE_QEMU_PREFIX = 'cubicle-test-net-'
}
const { QemuBackend } = await import('../src/backend/qemu')
const backend = new QemuBackend()
const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`)
const result = (s: string) => console.log(`RESULT ${s}`)

const lanIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address ?? null
const hits: Record<string, number> = { loopback: 0, lan: 0, any: 0 }
const listen = (key: string, hostname: string) =>
  Bun.listen({ hostname, port: 0, socket: { open() { hits[key]!++ }, data(s) { s.write('HTTP/1.0 200 OK\r\n\r\nLEAK'); s.end() }, close() {}, error() {} } })
const servers: ReturnType<typeof listen>[] = []

afterAll(async () => {
  if (!REAL) return
  for (const s of servers) s.stop(true)
  await backend.destroy(name).catch(() => {})
  rmSync(work, { recursive: true, force: true })
})

describe.skipIf(!REAL)('guest network isolation on a real QEMU computer', () => {
  test('Cua is out of the path', () => {
    expect(process.env.CUBICLE_CUA_BIN).toBe('/nonexistent/cua')
    expect(Bun.which('cua')).toBeNull()
    expect(process.env.HOME).not.toBe('/Users/m')
  })

  test('the guest cannot connect to this Mac (loopback, LAN, host alias) directly or through the gateway, and has the internet through the gateway', async () => {
    expect(lanIp).not.toBeNull()
    servers.push(listen('loopback', '127.0.0.1'), listen('lan', lanIp!), listen('any', '0.0.0.0'))
    const [pLoop, pLan, pAny] = [servers[0]!.port, servers[1]!.port, servers[2]!.port]
    await backend.create(name)
    const t = await backend.connect(name)
    const sh = (c: string, ms = 60_000) => t.sh(c, ms)
    log(`guest up; Mac LAN ${lanIp}; listeners loopback:${pLoop} lan:${pLan} any:${pAny}`)

    expect((await sh('cat /etc/cubicle/proxy')).trim()).toBe('socks5h://10.0.2.100:1080')
    result(`guest addresses and default route: ${(await sh("ip -4 -o addr show scope global | awk '{print $4}'; ip route show default")).replace(/\n/g, ' | ')}`)

    const direct = (url: string) => sh(`curl -s -m 6 --noproxy '*' -o /dev/null -w '%{http_code}' ${url}; echo " rc=$?"`)
    const viaGateway = (url: string) => sh(`env -u NO_PROXY -u no_proxy curl -s -m 10 --socks5-hostname 10.0.2.100:1080 -o /dev/null -w '%{http_code}' ${url}; echo " rc=$?"`)
    const probes: Record<string, string> = {}
    for (const [label, url] of Object.entries({
      'direct 10.0.2.2 (the Mac, loopback listener)': `http://10.0.2.2:${pLoop}/`,
      'direct 10.0.2.2 (the Mac, any-interface listener)': `http://10.0.2.2:${pAny}/`,
      'direct Mac LAN IP': `http://${lanIp}:${pLan}/`,
      'direct Mac LAN IP, any-interface listener': `http://${lanIp}:${pAny}/`,
      'direct public IP 1.1.1.1': 'http://1.1.1.1/',
    })) probes[label] = (await direct(url)).trim()
    for (const [label, url] of Object.entries({
      'gateway to 127.0.0.1 (Mac loopback)': `http://127.0.0.1:${pLoop}/`,
      'gateway to localhost': `http://localhost:${pLoop}/`,
      'gateway to Mac LAN IP': `http://${lanIp}:${pLan}/`,
      'gateway to 10.0.2.2': `http://10.0.2.2:${pLoop}/`,
      'gateway to 169.254.169.254 (link-local)': 'http://169.254.169.254/',
    })) probes[label] = (await viaGateway(url)).trim()
    for (const [k, v] of Object.entries(probes)) result(`${k}: ${v}`)
    for (const v of Object.values(probes)) expect(v).not.toMatch(/^200/)
    result(`connections that reached listeners on this Mac: ${JSON.stringify(hits)}`)
    expect(hits).toEqual({ loopback: 0, lan: 0, any: 0 })

    // the internet, through the gateway
    const mac = (await (await fetch('https://api.ipify.org')).text()).trim()
    const guestIp = (await sh('curl -s -m 20 https://api.ipify.org')).trim()
    result(`the guest's public IP through the gateway: ${guestIp}; this Mac's: ${mac}`)
    expect(guestIp).toBe(mac)
    const web = (await sh("curl -s -m 20 -o /dev/null -w '%{http_code}' https://example.com")).trim()
    result(`curl https://example.com (ALL_PROXY from /etc/environment): ${web}`)
    expect(web).toBe('200')

    // apt
    const apt = await sh('sudo apt-get update 2>&1 | tail -4; echo rc=$?', 180_000)
    result(`apt-get update: ${apt.replace(/\n/g, ' | ').slice(0, 300)}`)
    expect(apt).toMatch(/Hit:|Get:|Reading package lists/)
    expect(apt).not.toMatch(/Could not resolve|Temporary failure|Unable to connect/)
    expect(await sh('sudo apt-get install -y --no-install-recommends cowsay >/dev/null 2>&1; echo rc=$?; command -v cowsay || ls /usr/games/cowsay', 240_000)).toContain('rc=0')

    // Chromium through the launcher
    const dom = await sh('cubicle-browser dump default https://example.com', 120_000)
    result(`Chromium (headless, launcher) loads https://example.com: ${dom.includes('Example Domain')}`)
    expect(dom).toContain('Example Domain')
    const leak = await sh(`cubicle-browser dump default http://10.0.2.2:${pLoop}/`, 120_000)
    const leak2 = await sh(`cubicle-browser dump default http://${lanIp}:${pLan}/`, 120_000)
    expect(leak + leak2).not.toContain('LEAK')

    // a lot of short connections: what the per-connection gateway process costs
    const t0 = Date.now()
    const many = await sh("for i in $(seq 1 30); do curl -s -m 20 -o /dev/null -w '%{http_code} ' https://example.com; done", 300_000)
    result(`30 sequential HTTPS requests through the gateway: ${((Date.now() - t0) / 1000).toFixed(1)} s, codes ${many.trim().split(' ').filter((c) => c === '200').length}/30 ok`)
    expect(hits).toEqual({ loopback: 0, lan: 0, any: 0 })
    await backend.stop(name)
    await backend.start(name)
    expect((await backend.connect(name)).home).toBeTruthy()
    const after = await (await backend.connect(name)).sh('curl -s -m 20 -o /dev/null -w "%{http_code}" https://example.com')
    result(`after stop and start the policy still holds: ${after.trim()}`)
    expect(after.trim()).toBe('200')
    expect(hits).toEqual({ loopback: 0, lan: 0, any: 0 })
  }, 40 * 60_000)
})
