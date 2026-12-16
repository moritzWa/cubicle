/**
 * Real end-to-end check of "agents appear with your own IP" on an E2B cloud
 * computer. Costs a few cents of E2B time. Uses a throwaway CUBICLE_HOME and
 * kills the sandbox at the end.
 *
 *   bun test/e2e-egress.ts
 *
 * Checks: the browser's apparent IP equals this Mac's public IP; DNS resolves
 * through the tunnel (pages still load with the sandbox's own DNS broken); the
 * kill-switch (tunnel down = pages fail and browser tools refuse, never the
 * cloud IP); and automatic reconnect after the ssh link drops.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnv } from '../src/env'

process.env.CUBICLE_HOME = mkdtempSync(join(tmpdir(), 'cubicle-test-egress-'))
await loadEnv()
const { Ledger } = await import('../src/ledger')
const { Cubicle } = await import('../src/service')
const { E2bBackend } = await import('../src/backend/e2b')
const { issueToken, callerFromToken } = await import('../src/identity')
const { ensureBrowser } = await import('../src/browser')
const { chromeEgressFlags, ensureEgress, EgressUnavailable, stopTunnel, tunnelPid, hostAlias } = await import('../src/egress')
const { macPublicIp, egressReport } = await import('../src/preflight')
const { Vm } = await import('../src/vm')

const results: [string, boolean, string][] = []
const check = (name: string, ok: boolean, detail: string) => {
  results.push([name, ok, detail])
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`)
}
const IP = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/

const ledger = new Ledger()
const backend = new E2bBackend()
const svc = new Cubicle(ledger, { e2b: backend }, { defaultBackend: 'e2b', prefix: 'cubicle-test-' })
const { token } = issueToken(ledger, { name: 'cubicle-test-egress' })
const me = callerFromToken(ledger, token, {})

const mac = await macPublicIp()
console.log(`Mac public IP: ${mac}`)
const c = await svc.create(me, 'cubicle-test-egress')
console.log(`created ${c.cua_id}`)
try {
  const t = await backend.connect(c.cua_id!)
  const vm = new Vm(t)
  const cloud = (await vm.sh('curl -s -m 10 https://api.ipify.org')).trim()
  console.log(`sandbox's own (datacenter) IP: ${cloud}`)

  const t0 = Date.now()
  await ensureBrowser(vm, ledger.computer(c.id)!, 'default', 'https://api.ipify.org')
  console.log(`browser up through the Mac in ${Date.now() - t0} ms`)
  const main = await vm.sh("p=$(pgrep -o -x chrome) && tr '\\0' ' ' < /proc/$p/cmdline")
  check('running browser has the fixed SOCKS proxy', main.includes('--proxy-server=socks5://127.0.0.1:1080') && main.includes('--host-resolver-rules'), main.slice(0, 200))

  const flags = chromeEgressFlags('mac').map((f) => `'${f}'`).join(' ')
  const browse = async (url = 'https://api.ipify.org') =>
    vm.sh(`rm -rf /tmp/hl; timeout 40 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir=/tmp/hl ${flags} --dump-dom '${url}' 2>/dev/null`, 60_000)

  const seen = (await browse()).match(IP)?.[1] ?? ''
  check('browser IP equals the Mac public IP', !!mac && seen === mac, `browser sees ${seen}, Mac ${mac}, cloud ${cloud}`)
  check('browser IP is not the cloud IP', seen !== cloud, `${seen} vs ${cloud}`)
  const curlVia = (await vm.sh('curl -s -m 10 --socks5-hostname 127.0.0.1:1080 https://ipv4.icanhazip.com')).trim()
  check('second IP service agrees', curlVia === mac, `icanhazip via tunnel: ${curlVia}`)

  // DNS: break the sandbox's resolver; the browser must still load (names resolved on the Mac).
  await vm.sh('sudo cp /etc/resolv.conf /tmp/resolv.bak && echo "nameserver 127.0.0.9" | sudo tee /etc/resolv.conf >/dev/null')
  const directDns = await vm.sh('getent hosts api.ipify.org || echo NO_LOCAL_DNS')
  const withoutLocalDns = (await browse()).match(IP)?.[1] ?? ''
  await vm.sh('sudo cp /tmp/resolv.bak /etc/resolv.conf')
  check('DNS goes through the tunnel', directDns.includes('NO_LOCAL_DNS') && withoutLocalDns === mac, `local DNS broken (${directDns.trim().slice(0, 40)}), browser still got ${withoutLocalDns}`)

  // Private destinations on the Mac side are refused.
  const lan = await vm.sh('curl -s -m 8 -o /dev/null -w "%{http_code}" --socks5-hostname 127.0.0.1:1080 http://192.168.1.1/ ; echo " exit=$?"')
  check("home network / Mac loopback unreachable from the page", !lan.startsWith('200'), lan.trim())

  // Reconnect: drop the ssh link (as a network blip would); the tunnel process redials.
  const pid = tunnelPid(c.id)
  Bun.spawnSync(['pkill', '-f', `HostKeyAlias=${hostAlias(c.id)}`])
  await Bun.sleep(500)
  const gap = (await browse()).match(IP)?.[1] ?? 'no page'
  const r0 = Date.now()
  let back = false
  while (Date.now() - r0 < 60_000 && !back) {
    back = (await vm.sh('nc -z -w 2 127.0.0.1 1080 && echo up')).trim().endsWith('up')
    if (!back) await Bun.sleep(1000)
  }
  const after = (await browse()).match(IP)?.[1] ?? ''
  check('kill-switch during a drop: no cloud-IP fallback', gap !== cloud, `during the drop the browser got: ${gap}`)
  check('auto-reconnect after the ssh link drops', back && after === mac && tunnelPid(c.id) === pid, `back in ${Date.now() - r0} ms, IP ${after}`)

  // Kill-switch: tunnel process gone and not restarted -> pages fail, tools refuse.
  stopTunnel(c.id)
  await Bun.sleep(1500)
  const dead = await browse()
  const deadIp = dead.match(IP)?.[1] ?? null
  check('tunnel down: browser loads nothing (no cloud IP)', deadIp !== cloud && deadIp !== mac, deadIp ? `got ${deadIp}` : 'page failed to load')
  const refused = await ensureEgress(vm, ledger.computer(c.id)!, { waitMs: 3000, startTunnel: () => {} }).then(() => null, (e) => e)
  check('tunnel down: browser tools refuse with a clear error', refused instanceof EgressUnavailable, String(refused?.message).slice(0, 120))
  const report = await egressReport(ledger.computer(c.id)!, mac, t, 'running')
  check('doctor reports the down tunnel', !report.ok && report.detail.includes('unavailable'), report.detail)

  // And it comes back on the next browser call.
  await ensureBrowser(vm, ledger.computer(c.id)!, 'default')
  const again = (await browse()).match(IP)?.[1] ?? ''
  check('next browser call restarts the tunnel', again === mac, again)
  const ok = await egressReport(ledger.computer(c.id)!, mac, t, 'running')
  check('doctor reports the Mac IP', ok.ok, ok.detail)
} finally {
  stopTunnel(c.id)
  await backend.destroy(c.cua_id!).catch((e) => console.log('destroy failed', e))
  console.log(`sandbox ${c.cua_id} killed`)
}
const failed = results.filter((r) => !r[1])
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
