/**
 * "Agents appear with your own IP": a cloud computer's browser sends its
 * traffic out through the owner's Mac, so sites see the home IP instead of a
 * datacenter IP. See docs/egress.md.
 *
 *   Chromium (cloud) --socks5--> 127.0.0.1:1080 (cloud) ==ssh -R==> SOCKS server (Mac) --> site
 *
 * The Mac dials out: ssh runs over a WebSocket to the sandbox's exposed HTTPS
 * port (bin/ws-pipe.ts -> vmagent/cubicle-egress-bridge.py -> sshd on the
 * sandbox's loopback). Nothing listens on the Mac's network interfaces and no
 * third-party relay is involved.
 *
 * Fail closed: Chromium is started with a fixed --proxy-server and no direct
 * fallback, so with the tunnel down pages fail instead of loading from the
 * cloud IP, and the browser tools refuse with EgressUnavailable until the
 * tunnel is back. A running Chromium without the proxy flag is restarted.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes, createHash } from 'node:crypto'
import { cubicleHome } from './paths'
import type { Computer } from './ledger'
import type { Vm } from './vm'
import { startSocks } from './socks'

export type EgressMode = 'mac' | 'direct'

/** Cloud computers browse through the Mac unless opted out; local VMs are already NATed through it. */
export const egressMode = (c: Pick<Computer, 'backend'> & { egress?: string | null }): EgressMode =>
  c.egress === 'mac' || c.egress === 'direct' ? c.egress : c.backend === 'e2b' ? 'mac' : 'direct'

export const GUEST_SOCKS_PORT = 1080
export const BRIDGE_PORT = 2222
const SSHD_PORT = 2022
const PROXY_FLAG = `--proxy-server=socks5://127.0.0.1:${GUEST_SOCKS_PORT}`

export class EgressUnavailable extends Error {
  constructor(readonly detail: string) {
    super(
      `egress via your Mac unavailable: ${detail}. The browser stays blocked rather than use the cloud IP; Cubicle keeps reconnecting. ` +
        'The Mac must be awake and online. To browse from the cloud IP instead: cubicle egress <computer> direct',
    )
  }
}

/**
 * Chromium flags for a mode. socks5:// in Chromium resolves hostnames at the
 * proxy (the Mac); the resolver rule stops any local lookup (prefetch, etc.).
 */
export const chromeEgressFlags = (mode: EgressMode): string[] =>
  mode === 'mac' ? [PROXY_FLAG, '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] : []

/** A running Chromium started for the other mode must be restarted (never keep browsing direct). */
export const chromeNeedsRestart = (cmdline: string, mode: EgressMode) => (mode === 'mac') !== cmdline.includes(PROXY_FLAG)

/** Chrome policy for mac mode: WebRTC may not send UDP around the proxy (it would reveal the cloud IP). */
export const EGRESS_POLICY = JSON.stringify({ WebRtcIPHandlingPolicy: 'disable_non_proxied_udp' })

// ---- keys and files on the Mac ------------------------------------------------

export const egressDir = (computerId: string) => `${cubicleHome()}/egress/${computerId}`
export const hostAlias = (computerId: string) => `cubicle-egress-${computerId}`

export type EgressKeys = { dir: string; clientKey: string; clientPub: string; hostKey: string; hostPub: string; token: string; knownHosts: string }

export function ensureKeys(computerId: string): EgressKeys {
  const dir = egressDir(computerId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const k of ['client_key', 'host_key']) {
    if (!existsSync(`${dir}/${k}`)) {
      const r = Bun.spawnSync(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', hostAlias(computerId), '-f', `${dir}/${k}`])
      if (!r.success) throw new Error(`ssh-keygen failed: ${r.stderr.toString().trim()}`)
    }
  }
  if (!existsSync(`${dir}/token`)) writeFileSync(`${dir}/token`, randomBytes(24).toString('hex'), { mode: 0o600 })
  const hostPub = readFileSync(`${dir}/host_key.pub`, 'utf8').trim()
  const knownHosts = `${dir}/known_hosts`
  writeFileSync(knownHosts, `${hostAlias(computerId)} ${hostPub.split(' ').slice(0, 2).join(' ')}\n`, { mode: 0o600 })
  return {
    dir,
    clientKey: `${dir}/client_key`,
    clientPub: readFileSync(`${dir}/client_key.pub`, 'utf8').trim(),
    hostKey: `${dir}/host_key`,
    hostPub,
    token: readFileSync(`${dir}/token`, 'utf8').trim(),
    knownHosts,
  }
}

const BRIDGE_SRC = `${import.meta.dir}/../vmagent/cubicle-egress-bridge.py`

export function sshdConfig(home: string) {
  const d = `${home}/.cubicle/egress`
  return [
    `Port ${SSHD_PORT}`,
    'ListenAddress 127.0.0.1',
    `HostKey ${d}/host_key`,
    `PidFile ${d}/sshd.pid`,
    `AuthorizedKeysFile ${d}/authorized_keys`,
    'PubkeyAuthentication yes',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'UsePAM no',
    'StrictModes no',
    'AllowTcpForwarding remote',
    'GatewayPorts no',
    `PermitListen 127.0.0.1:${GUEST_SOCKS_PORT}`,
    'PermitTTY no',
    'X11Forwarding no',
    'AllowAgentForwarding no',
    'ClientAliveInterval 10',
    'ClientAliveCountMax 3',
    '',
  ].join('\n')
}

// ---- inside the cloud computer -------------------------------------------------

/** Install and start sshd (loopback only) and the WebSocket bridge. Idempotent and fast when already up. */
export async function ensureGuest(vm: Vm, keys: EgressKeys) {
  const d = `${vm.home}/.cubicle/egress`
  const bridge = await Bun.file(BRIDGE_SRC).text()
  const stamp = createHash('sha256').update(keys.token + keys.clientPub + keys.hostPub + bridge + sshdConfig(vm.home)).digest('hex').slice(0, 16)
  const sshdPat = `[s]shd -f ${d}/sshd_config`
  const bridgePat = '[c]ubicle-egress-bridge.py'
  const up = await vm.sh(`[ "$(cat ${d}/stamp 2>/dev/null)" = "${stamp}" ] && pgrep -f "${sshdPat}" >/dev/null && pgrep -f "${bridgePat}" >/dev/null && echo up`)
  if (up.trim() === 'up') return
  await vm.sh(`mkdir -p ${d} && chmod 700 ${d}; pkill -f "${sshdPat}"; pkill -f "${bridgePat}"; true`)
  await vm.t.writeFile(`${d}/host_key`, readFileSync(keys.hostKey, 'utf8'))
  await vm.t.writeFile(`${d}/authorized_keys`, `restrict,port-forwarding,permitlisten="127.0.0.1:${GUEST_SOCKS_PORT}" ${keys.clientPub}\n`)
  await vm.t.writeFile(`${d}/sshd_config`, sshdConfig(vm.home))
  await vm.t.writeFile(`${d}/token`, keys.token)
  await vm.t.writeFile(`${d}/cubicle-egress-bridge.py`, bridge)
  const out = await vm.sh(
    [
      `chmod 600 ${d}/host_key ${d}/token ${d}/authorized_keys`,
      'sudo mkdir -p /run/sshd',
      `/usr/sbin/sshd -f ${d}/sshd_config -E ${d}/sshd.log || { echo SSHD_FAILED; tail -5 ${d}/sshd.log; }`,
      `(setsid nohup python3 ${d}/cubicle-egress-bridge.py ${BRIDGE_PORT} 127.0.0.1 ${SSHD_PORT} ${d}/token </dev/null >${d}/bridge.log 2>&1 &)`,
      'sleep 1',
      `pgrep -f "${bridgePat}" >/dev/null || { echo BRIDGE_FAILED; tail -5 ${d}/bridge.log; }`,
      `echo ${stamp} > ${d}/stamp`,
      'echo GUEST_OK',
    ].join('\n'),
    60_000,
  )
  if (!out.includes('GUEST_OK') || out.includes('_FAILED')) throw new EgressUnavailable(`could not start the tunnel endpoint in the computer: ${out.slice(-300)}`)
}

/** Install the mac-mode Chrome policy, or remove it in direct mode. */
export const writeEgressPolicy = (vm: Vm, mode: EgressMode) =>
  vm.sh(
    mode === 'mac'
      ? `sudo mkdir -p /etc/opt/chrome/policies/managed && echo '${EGRESS_POLICY}' | sudo tee /etc/opt/chrome/policies/managed/cubicle-egress.json >/dev/null`
      : 'sudo rm -f /etc/opt/chrome/policies/managed/cubicle-egress.json',
  )

// ---- the tunnel process on the Mac ---------------------------------------------

const pidFile = (computerId: string) => `${egressDir(computerId)}/tunnel.pid`

export function tunnelPid(computerId: string): number | null {
  try {
    const pid = Number(readFileSync(pidFile(computerId), 'utf8').trim())
    if (!pid) return null
    process.kill(pid, 0)
    const cmd = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command=']).stdout.toString()
    return cmd.includes('egress-tunnel') && cmd.includes(computerId) ? pid : null
  } catch {
    return null
  }
}

export function stopTunnel(computerId: string) {
  const pid = tunnelPid(computerId)
  if (pid) process.kill(pid, 'SIGTERM')
  return pid
}

const CLI = `${import.meta.dir}/../bin/cubicle.ts`

/** Start the detached tunnel process for a computer unless one is already running. */
export function ensureTunnel(computerId: string, sandboxId: string, host: string, user: string) {
  if (tunnelPid(computerId)) return
  const log = `${egressDir(computerId)}/tunnel.log`
  Bun.spawnSync(['/bin/sh', '-c', 'nohup "$@" >>"$LOG" 2>&1 </dev/null &', 'sh', process.execPath, CLI, 'egress-tunnel', computerId, sandboxId, host, user], {
    env: { ...process.env, LOG: log },
  })
}

export function sshArgs(computerId: string, keys: EgressKeys, host: string, user: string, macSocksPort: number) {
  const pipe = `'${process.execPath}' '${import.meta.dir}/../bin/ws-pipe.ts' 'wss://${host}/${keys.token}'`
  return [
    'ssh', '-N', '-T', '-F', '/dev/null',
    '-i', keys.clientKey,
    '-o', 'IdentitiesOnly=yes',
    '-o', `UserKnownHostsFile=${keys.knownHosts}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `HostKeyAlias=${hostAlias(computerId)}`,
    '-o', `ProxyCommand=${pipe}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=20',
    '-o', 'BatchMode=yes',
    '-R', `127.0.0.1:${GUEST_SOCKS_PORT}:127.0.0.1:${macSocksPort}`,
    `${user}@${hostAlias(computerId)}`,
  ]
}

export type SandboxState = 'running' | 'paused' | 'missing' | 'unknown'

/**
 * The long-running tunnel (cubicle egress-tunnel). Runs the Mac-side SOCKS
 * server and keeps ssh connected, reconnecting with backoff. Exits once the
 * sandbox is paused or gone; the next browser call starts it again.
 */
export async function runTunnel(
  computerId: string,
  sandboxId: string,
  host: string,
  user: string,
  sandboxState: (id: string) => Promise<SandboxState>,
) {
  const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`)
  if (tunnelPid(computerId) && tunnelPid(computerId) !== process.pid) return log('another tunnel is already running')
  const keys = ensureKeys(computerId)
  writeFileSync(pidFile(computerId), String(process.pid))
  Bun.spawnSync(['pkill', '-f', `HostKeyAlias=${hostAlias(computerId)}`])
  const socks = await startSocks({ log })
  log(`socks on 127.0.0.1:${socks.port}, tunnel to ${host}`)
  let ssh: Bun.Subprocess | null = null
  let stopping = false
  const stop = () => {
    stopping = true
    ssh?.kill()
    try {
      if (readFileSync(pidFile(computerId), 'utf8').trim() === String(process.pid)) rmSync(pidFile(computerId))
    } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  let backoff = 1000
  let notRunning = 0
  while (!stopping) {
    const st = await sandboxState(sandboxId).catch(() => 'unknown' as const)
    if (st === 'paused' || st === 'missing') {
      if (++notRunning >= 2) {
        log(`sandbox ${st}; tunnel exits`)
        break
      }
    } else notRunning = 0
    const t0 = Date.now()
    ssh = Bun.spawn(sshArgs(computerId, keys, host, user, socks.port), { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
    log(`ssh connecting (pid ${ssh.pid})`)
    const [err, code] = await Promise.all([new Response(ssh.stderr as ReadableStream).text(), ssh.exited])
    const lived = Date.now() - t0
    log(`ssh exited ${code} after ${Math.round(lived / 1000)}s: ${err.trim().split('\n').slice(-2).join(' | ')}`)
    if (lived > 60_000) backoff = 1000
    await Bun.sleep(backoff)
    backoff = Math.min(backoff * 2, 15_000)
  }
  stop()
}

/**
 * Make sure a mac-mode cloud computer's browser can only reach the internet
 * through the Mac, and that the tunnel is up right now. Throws
 * EgressUnavailable (the browser tool is refused) if it is not up in time.
 */
export async function ensureEgress(
  vm: Vm,
  c: Pick<Computer, 'id' | 'cua_id'>,
  opts: { waitMs?: number; startTunnel?: typeof ensureTunnel } = {},
) {
  const host = vm.t.publicHost?.(BRIDGE_PORT)
  if (!host) throw new EgressUnavailable('this computer has no exposed port to tunnel through')
  const keys = ensureKeys(c.id)
  await ensureGuest(vm, keys)
  ;(opts.startTunnel ?? ensureTunnel)(c.id, c.cua_id ?? vm.id, host, vm.home.split('/').pop()!)
  const deadline = Date.now() + (opts.waitMs ?? 25_000)
  for (;;) {
    const r = await vm.sh(`nc -z -w 2 127.0.0.1 ${GUEST_SOCKS_PORT} && echo up`, 10_000)
    if (r.trim().endsWith('up')) return
    if (Date.now() > deadline) {
      const tail = existsSync(`${keys.dir}/tunnel.log`) ? readFileSync(`${keys.dir}/tunnel.log`, 'utf8').trim().split('\n').slice(-1)[0] : ''
      throw new EgressUnavailable(`the tunnel from your Mac is not connected${tail ? ` (last: ${tail.slice(0, 200)})` : ''}`)
    }
    await Bun.sleep(1000)
  }
}

/** Tidy up a computer's tunnel and keys (on erase). */
export function forgetEgress(computerId: string) {
  stopTunnel(computerId)
  rmSync(egressDir(computerId), { recursive: true, force: true })
}
