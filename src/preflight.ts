/** Human-readable checks for the things that actually go wrong on first run. */
import type { Vm } from './vm'
import { cubicleHome } from './paths'
import type { Cubicle } from './service'
import type { Computer } from './ledger'
import type { Transport } from './backend/types'
import { ADMIN } from './identity'
import { egressMode, GUEST_SOCKS_PORT } from './egress'

export type Check = { ok: boolean; name: string; detail: string; optional?: boolean }

const which = (bin: string) => {
  const r = Bun.spawnSync([bin, '--version'])
  return r.success ? r.stdout.toString().trim().split('\n')[0]! : null
}

export async function checkEnv(): Promise<Check[]> {
  const checks: Check[] = []
  const backend = process.env.CUBICLE_BACKEND ?? 'cua-qemu'

  if (backend === 'cua-qemu') {
    const cua = which(process.env.CUBICLE_CUA_BIN ?? 'cua')
    checks.push(
      cua
        ? { ok: true, name: 'cua CLI', detail: cua }
        : { ok: false, name: 'cua CLI', detail: 'cua not found. Install: curl -fsSL https://cua.ai/install.sh | sh' },
    )
    const qemu = which(process.env.CUBICLE_QEMU_IMG ?? 'qemu-img')
    checks.push(
      qemu
        ? { ok: true, name: 'qemu-img', detail: qemu }
        : { ok: false, name: 'qemu-img', detail: 'qemu-img not found (needed for backups). brew install qemu' },
    )
  }

  checks.push(
    process.env.E2B_API_KEY
      ? { ok: true, name: 'E2B key', detail: 'E2B_API_KEY is set', optional: backend !== 'e2b' }
      : {
          ok: false,
          optional: backend !== 'e2b',
          name: 'E2B key',
          detail: backend === 'e2b' ? 'E2B_API_KEY is not set. Get one at https://e2b.dev, then put it in .env' : 'not set (only needed for CUBICLE_BACKEND=e2b)',
        },
  )

  const op = Bun.spawnSync(['op', '--version'])
  checks.push(
    op.success
      ? { ok: true, name: '1Password CLI', detail: `op ${op.stdout.toString().trim()}`, optional: true }
      : {
          ok: false,
          optional: true,
          name: '1Password CLI',
          detail: 'op not found (optional). Needed only for computer_paste from 1Password:\n  brew install 1password-cli\n  then 1Password > Settings > Developer > "Integrate with 1Password CLI"',
        },
  )

  checks.push({ ok: true, name: 'ledger', detail: `${cubicleHome()}/ledger.db (export: ledger.json)` })
  return checks
}

export const formatChecks = (checks: Check[]) =>
  checks.map((c) => `${c.ok ? '✓' : c.optional ? '-' : '✗'} ${c.name.padEnd(15)} ${c.detail}`).join('\n')

export async function checkVm(vm: Vm): Promise<Check[]> {
  const [chrome, access] = await Promise.all([
    vm.sh('pgrep -c -f "chrom" || echo 0'),
    vm.sh('python3 -c "import pyatspi; print(\'ok\')" 2>&1 | tail -1'),
  ])
  return [
    { ok: chrome !== '0', name: 'browser', detail: `${chrome} processes` },
    { ok: access === 'ok', name: 'accessibility', detail: access },
  ]
}

const IP = /^[0-9a-f.:]{3,45}$/i
const ipOf = (s: string) => {
  const line = s.trim().split('\n').pop()!.trim()
  return IP.test(line) ? line : null
}

/** This Mac's public IP as sites see it. */
export async function macPublicIp(): Promise<string | null> {
  for (const url of ['https://api.ipify.org', 'https://ipv4.icanhazip.com']) {
    try {
      const ip = ipOf(await (await fetch(url, { signal: AbortSignal.timeout(8000) })).text())
      if (ip) return ip
    } catch {}
  }
  return null
}

const guestIp = async (t: Transport, viaMac: boolean) => {
  const proxy = viaMac ? `--socks5-hostname 127.0.0.1:${GUEST_SOCKS_PORT} ` : ''
  return ipOf(await t.sh(`curl -s -m 10 ${proxy}https://api.ipify.org || curl -s -m 10 ${proxy}https://ipv4.icanhazip.com`, 30_000))
}

/** The IP each computer's browser appears from. Never boots a stopped computer. */
export async function egressReport(c: Computer, mac: string | null, t: Transport | null, state: string): Promise<Check> {
  const name = `egress ${c.name}`
  if (!t) return { ok: true, optional: true, name, detail: `${state}, not checked (doctor does not boot computers)` }
  const mode = egressMode(c)
  const same = (ip: string) => (mac ? (ip === mac ? 'same as this Mac' : `not this Mac's ${mac}`) : 'Mac IP unknown')
  if (mode === 'mac') {
    const [via, cloud] = await Promise.all([guestIp(t, true), guestIp(t, false)])
    if (!via) return { ok: false, name, detail: `egress via your Mac unavailable (tunnel down): the browser is blocked, it does not fall back to the cloud IP ${cloud ?? '?'}` }
    return { ok: !mac || via === mac, name, detail: `${via} via your Mac (${same(via)}); cloud IP ${cloud ?? '?'} is not used by the browser` }
  }
  const ip = await guestIp(t, false)
  if (!ip) return { ok: false, name, detail: 'could not reach api.ipify.org from the computer' }
  const why = c.backend === 'e2b' ? 'direct from the cloud (opted out of Mac egress)' : 'direct (local VM traffic is NATed through this Mac)'
  return { ok: true, name, detail: `${ip} ${why}; ${same(ip)}` }
}

/** cubicle doctor: egress per computer that is running (or only the named one). */
export async function checkEgress(svc: Cubicle, only?: string): Promise<Check[]> {
  const mac = await macPublicIp()
  const out: Check[] = [{ ok: !!mac, optional: true, name: 'Mac public IP', detail: mac ?? 'could not reach api.ipify.org' }]
  const computers = only ? [svc.resolve(ADMIN, only)] : svc.ledger.computers().filter((c) => c.state === 'running')
  for (const c of computers) {
    try {
      if (!c.cua_id) {
        out.push(await egressReport(c, mac, null, c.state))
        continue
      }
      const b = svc.backendOf(c)
      const st = await b.status(c.cua_id)
      out.push(await egressReport(c, mac, st.status === 'running' ? await b.connect(c.cua_id) : null, st.status))
    } catch (e: any) {
      out.push({ ok: false, name: `egress ${c.name}`, detail: String(e?.message ?? e).slice(0, 200) })
    }
  }
  return out
}
