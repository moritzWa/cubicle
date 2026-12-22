/**
 * Guest network policy for the QEMU backend.
 *
 * QEMU's user-mode network normally lets the guest reach this Mac's loopback services (as 10.0.2.2) and
 * its LAN. Here the netdev is `restrict=on`: the guest cannot contact the host and nothing is routed
 * from it to the outside, except the explicit forwards: SSH in (127.0.0.1 only, qemu.ts) and one way
 * out, a SOCKS5 gateway at 10.0.2.100:1080 that QEMU serves by running qemu-gateway.ts per connection.
 * The gateway dials public internet addresses only. Sites still see this Mac's IP.
 *
 * Inside the guest (installNetworkPolicy, idempotent, run on every connect; sshd reads /etc/environment when a
 * connection opens, so the backend then closes its shared SSH connection and the next command sees it): /etc/cubicle/proxy holds the
 * proxy URL, which cubicle-browser gives Chromium (--proxy-server, no direct fallback); ALL_PROXY, apt
 * and wget use it too. Programs that ignore proxy settings, and anything that is not TCP (ping, raw UDP,
 * QUIC), have no way out. That is the price of the isolation.
 */
import type { Transport } from './types'

export const GATEWAY_HOST = '10.0.2.100'
export const GATEWAY_PORT = 1080
export const GUEST_PROXY_URL = `socks5h://${GATEWAY_HOST}:${GATEWAY_PORT}`
const GATEWAY_SCRIPT = `${import.meta.dir}/qemu-gateway.ts`

export type NetMode = 'restricted' | 'open'

/** CUBICLE_QEMU_NET=open turns the isolation off (the old, unfiltered NAT): for debugging only. */
export const netModeFor = (recorded?: NetMode): NetMode => (process.env.CUBICLE_QEMU_NET === 'open' ? 'open' : recorded ?? 'restricted')

/**
 * The command QEMU runs for each guest connection to the gateway. QEMU splits it like a shell would (single
 * quotes work) and reads commas in option values as separators (doubled commas are literal commas).
 */
export function gatewayCommand(bun = process.execPath, script = GATEWAY_SCRIPT) {
  for (const p of [bun, script]) if (/['"\\\n]/.test(p)) throw new Error(`cannot use ${p} in a QEMU guestfwd command (quote, backslash or newline)`)
  return [bun, script].map((p) => (/[^A-Za-z0-9_\/.:-]/.test(p) ? `'${p.replaceAll(',', ',,')}'` : p)).join(' ')
}

/** The -netdev argument: SSH forward on loopback, the SOCKS gateway, and (unless open) no other way in or out. */
export function netdevArg(sshPort: number, mode: NetMode = 'restricted', gateway = gatewayCommand()) {
  return [
    'user,id=net0',
    mode === 'restricted' ? 'restrict=on' : '',
    `hostfwd=tcp:127.0.0.1:${sshPort}-:22`,
    `guestfwd=tcp:${GATEWAY_HOST}:${GATEWAY_PORT}-cmd:${gateway}`,
  ].filter(Boolean).join(',')
}

const PROXY_FILE = '/etc/cubicle/proxy'
const ENV_BLOCK = [
  '# cubicle: the only way out of this computer is the gateway on the Mac',
  `ALL_PROXY=${GUEST_PROXY_URL}`,
  `all_proxy=${GUEST_PROXY_URL}`,
  'NO_PROXY=localhost,127.0.0.1,::1',
  'no_proxy=localhost,127.0.0.1,::1',
].join('\n')
const APT_CONF = `Acquire::http::Proxy "${GUEST_PROXY_URL}";\nAcquire::https::Proxy "${GUEST_PROXY_URL}";\n`

/** Write the proxy settings into the guest (only when they differ), so Chromium, apt and curl use the gateway. */
export async function installNetworkPolicy(t: Transport): Promise<boolean> {
  const want = [GUEST_PROXY_URL, ENV_BLOCK, APT_CONF].join('\n--\n')
  const sum = new Bun.CryptoHasher('sha256').update(want).digest('hex').slice(0, 16)
  if ((await t.sh(`cat /etc/cubicle/net-policy 2>/dev/null`)).trim() === sum) return false
  await t.writeFile('/tmp/cubicle-proxy', GUEST_PROXY_URL + '\n')
  await t.writeFile('/tmp/cubicle-env', ENV_BLOCK + '\n')
  await t.writeFile('/tmp/cubicle-apt', APT_CONF)
  const out = await t.sh(
    [
      'set -e',
      'sudo mkdir -p /etc/cubicle /etc/apt/apt.conf.d',
      `sudo install -m 0644 /tmp/cubicle-proxy ${PROXY_FILE}`,
      'sudo install -m 0644 /tmp/cubicle-apt /etc/apt/apt.conf.d/99cubicle-proxy',
      "sudo sh -c \"grep -v -e '^# cubicle:' -e '^ALL_PROXY=' -e '^all_proxy=' -e '^NO_PROXY=' -e '^no_proxy=' /etc/environment > /tmp/env.new || true; cat /tmp/cubicle-env >> /tmp/env.new; cat /tmp/env.new > /etc/environment; rm -f /tmp/env.new\"",
      // systemd user services (the desktop, the launcher's children) read the manager's environment too
      'sudo mkdir -p /etc/systemd/user.conf.d',
      `printf '[Manager]\\nDefaultEnvironment=ALL_PROXY=${GUEST_PROXY_URL} NO_PROXY=localhost,127.0.0.1,::1\\n' | sudo tee /etc/systemd/user.conf.d/cubicle-proxy.conf >/dev/null`,
      'rm -f /tmp/cubicle-proxy /tmp/cubicle-env /tmp/cubicle-apt',
      `echo ${sum} | sudo tee /etc/cubicle/net-policy >/dev/null`,
      'echo NETPOLICY',
    ].join('\n'),
    60_000,
  )
  if (!out.includes('NETPOLICY')) throw new Error(`could not install the network policy in the guest: ${out.slice(-300)}`)
  return true
}
