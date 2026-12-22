/** Guest network policy of the QEMU backend: argv, guest files and the stdio gateway. No VM. */
import { test, expect, describe } from 'bun:test'
import net from 'node:net'
import { gatewayCommand, installNetworkPolicy, netdevArg, netModeFor, GUEST_PROXY_URL } from '../src/backend/qemu-net'

describe('netdev argument', () => {
  test('restricted by default: restrict=on, SSH only on loopback, one guestfwd to the gateway', () => {
    const a = netdevArg(2222, 'restricted', 'bun /x/gw.ts')
    expect(a).toBe('user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22,guestfwd=tcp:10.0.2.100:1080-cmd:bun /x/gw.ts')
    expect(a.match(/hostfwd/g)!.length).toBe(1)
    expect(a).not.toMatch(/0\.0\.0\.0|smb|tftp|bootfile/)
  })
  test('open (image builds, or CUBICLE_QEMU_NET=open) drops restrict only', () => {
    expect(netdevArg(2222, 'open', 'g')).not.toContain('restrict')
    expect(netModeFor(undefined)).toBe('restricted')
    expect(netModeFor('open')).toBe('open')
    process.env.CUBICLE_QEMU_NET = 'open'
    try {
      expect(netModeFor('restricted')).toBe('open')
    } finally {
      delete process.env.CUBICLE_QEMU_NET
    }
  })
  test('paths with spaces or commas are quoted for QEMU; quotes are refused', () => {
    expect(gatewayCommand('/a/bun', '/b/gw.ts')).toBe('/a/bun /b/gw.ts')
    expect(gatewayCommand('/a/bun', '/Users/me/My Code,x/gw.ts')).toBe("/a/bun '/Users/me/My Code,,x/gw.ts'")
    expect(() => gatewayCommand('/a/bun', "/b/it's.ts")).toThrow(/cannot use/)
  })
})

describe('guest policy files', () => {
  test('written once, with nothing secret, and not again when unchanged', async () => {
    const sh: string[] = []
    const files = new Map<string, string>()
    let sum = ''
    const t: any = {
      home: '/home/cua',
      async sh(c: string) {
        sh.push(c)
        if (c.startsWith('cat /etc/cubicle/net-policy')) return sum
        const m = /echo ([0-9a-f]{16}) \| sudo tee \/etc\/cubicle\/net-policy/.exec(c)
        if (m) sum = m[1]!
        return c.includes('NETPOLICY') ? 'NETPOLICY' : ''
      },
      async writeFile(p: string, d: string) {
        files.set(p, d)
      },
    }
    expect(await installNetworkPolicy(t)).toBe(true)
    expect(files.get('/tmp/cubicle-proxy')).toBe(`${GUEST_PROXY_URL}\n`)
    expect(files.get('/tmp/cubicle-env')).toContain(`ALL_PROXY=${GUEST_PROXY_URL}`)
    expect(files.get('/tmp/cubicle-env')).toContain('NO_PROXY=localhost,127.0.0.1,::1')
    expect(files.get('/tmp/cubicle-apt')).toContain(`Acquire::https::Proxy "${GUEST_PROXY_URL}"`)
    const n = sh.length
    expect(await installNetworkPolicy(t)).toBe(false)
    expect(sh.length).toBe(n + 1) // only the check
  })
})

describe('the stdio gateway (what QEMU runs per guest connection)', () => {
  test('refuses Mac loopback and LAN-style targets, never connecting to them', async () => {
    let hits = 0
    const srv = net.createServer((c) => {
      hits++
      c.destroy()
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as net.AddressInfo).port
    const ask = async (atyp: 'ip' | 'name', host: string) => {
      const p = Bun.spawn([process.execPath, `${import.meta.dir}/../src/backend/qemu-gateway.ts`], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
      p.stdin.write(Buffer.from([5, 1, 0]))
      const req =
        atyp === 'ip'
          ? Buffer.from([5, 1, 0, 1, ...host.split('.').map(Number), port >> 8, port & 255])
          : Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), Buffer.from([port >> 8, port & 255])])
      p.stdin.write(req)
      p.stdin.flush()
      const out: Uint8Array[] = []
      for await (const c of p.stdout as AsyncIterable<Uint8Array>) {
        out.push(c)
        if (Buffer.concat(out).length >= 12) break
      }
      p.kill()
      const err = await new Response(p.stderr).text()
      const b = Buffer.concat(out)
      return { method: b[1], reply: b[3], err }
    }
    for (const [kind, host] of [['ip', '127.0.0.1'], ['ip', '10.0.2.2'], ['ip', '192.168.1.10'], ['ip', '169.254.169.254'], ['name', 'localhost']] as const) {
      const r = await ask(kind, host)
      expect(r.method).toBe(0)
      expect(r.reply).toBe(2) // connection not allowed by ruleset
      expect(r.err).toBe('') // stderr is the guest's socket under QEMU: nothing may be written there
    }
    expect(hits).toBe(0)
    srv.close()
  })
})
