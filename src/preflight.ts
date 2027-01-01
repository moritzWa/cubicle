/** Human-readable checks for the things that actually go wrong on first run. */
import type { Vm } from './vm'
import { cubicleHome } from './paths'
import type { Cubicle } from './service'
import type { Computer } from './ledger'
import type { Transport } from './backend/types'
import { ADMIN } from './identity'
import { existsSync } from 'node:fs'
import { egressMode, GUEST_SOCKS_PORT } from './egress'
import { configPath, defaultBackend } from './config'
import { GATEWAY_HOST, GATEWAY_PORT } from './backend/qemu-net'

export type Check = { ok: boolean; name: string; detail: string; optional?: boolean }

const which = (bin: string) => {
  if (!Bun.which(bin)) return null // spawnSync throws for a missing binary (no Cua Spaces installed)
  const r = Bun.spawnSync([bin, '--version'])
  return r.success ? r.stdout.toString().trim().split('\n')[0]! : null
}

export async function checkEnv(): Promise<Check[]> {
  const checks: Check[] = []
  const chosen = defaultBackend()
  const backend = chosen.name
  checks.push({ ok: true, name: 'default backend', detail: `${backend} for new computers (${chosen.source === 'env' ? 'CUBICLE_BACKEND' : chosen.source === 'config' ? configPath() : 'built-in default'}); existing computers keep their own` })

  if (backend === 'qemu') {
    const bin = process.env.CUBICLE_QEMU_BIN ?? '/opt/homebrew/bin/qemu-system-aarch64'
    const q = which(bin)
    checks.push(q ? { ok: true, name: 'qemu', detail: q } : { ok: false, name: 'qemu', detail: `${bin} not found. brew install qemu` })
    const cur = `${process.env.CUBICLE_QEMU_IMAGES ?? `${cubicleHome()}/images`}/current.json`
    checks.push(existsSync(cur) ? { ok: true, name: 'base image', detail: cur } : { ok: false, name: 'base image', detail: `${cur} is missing. Build it: bun src/backend/qemu-image.ts build` })
  }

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

const guestIp = async (t: Transport, viaMac: boolean, proxyAddr = `127.0.0.1:${GUEST_SOCKS_PORT}`) => {
  const proxy = viaMac ? `--socks5-hostname ${proxyAddr} ` : ''
  return ipOf(await t.sh(`curl -s -m 10 ${proxy}https://api.ipify.org || curl -s -m 10 ${proxy}https://ipv4.icanhazip.com`, 30_000))
}

/** The IP each computer's browser appears from. Never boots a stopped computer. */
export async function egressReport(c: Computer, mac: string | null, t: Transport | null, state: string): Promise<Check> {
  const name = `egress ${c.name}`
  if (!t) return { ok: true, optional: true, name, detail: `${state}, not checked (doctor does not boot computers)` }
  const mode = egressMode(c)
  if (c.backend === 'qemu') {
    // The only way out of a qemu computer is the gateway on this Mac (docs/backend-qemu.md); there is no direct mode.
    const ip = await guestIp(t, true, `${GATEWAY_HOST}:${GATEWAY_PORT}`)
    const same = mac ? (ip === mac ? 'same as this Mac' : `not this Mac's ${mac}`) : 'Mac IP unknown'
    return ip ? { ok: !mac || ip === mac, name, detail: `${ip} through the gateway on your Mac (${same}); the guest has no other route out` } : { ok: false, name, detail: 'could not reach api.ipify.org through the gateway' }
  }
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

/** What each kind of computer needs from Cua software. Linux `qemu` needs none. */
export const CUA_NEEDS: Record<string, string> = {
  'cua-qemu': 'the cua CLI and the Cua Spaces daemon: create, start/stop, shell, screenshot, viewer, delete all go through them',
  'cua-lume': 'the cua CLI and Cua Spaces (macOS through the legacy path)',
  'lume-direct': 'no cua CLI or Spaces; still the lume binary (from Cua\'s runtime folder unless on PATH), the Cua-built macOS image and the guest Cua Driver',
  qemu: 'nothing from Cua (QEMU, ssh and the Cubicle image only)',
  e2b: 'nothing from Cua (cloud sandboxes)',
  fake: 'nothing (tests)',
}

const running = (pattern: string) => Bun.spawnSync(['pgrep', '-f', pattern]).stdout.toString().trim().split('\n').filter(Boolean).length

/**
 * cubicle doctor: which backend each computer uses, and what still needs the cua CLI or the Cua Spaces app,
 * i.e. what blocks removing Spaces. Read-only: boots nothing, deletes nothing.
 */
export function checkBackends(svc: Cubicle): Check[] {
  const live = svc.ledger.computers().filter((c) => c.state !== 'erased')
  const out: Check[] = []
  const by = new Map<string, Computer[]>()
  for (const c of live) by.set(c.backend, [...(by.get(c.backend) ?? []), c])
  if (!live.length) out.push({ ok: true, optional: true, name: 'computers', detail: 'none in the ledger' })
  for (const [kind, cs] of [...by].sort()) {
    const names = cs.map((c) => `${c.name} (${c.state}${c.cua_id ? `, ${c.cua_id}` : ''})`).join('; ')
    out.push({ ok: true, name: `backend ${kind}`, detail: `${cs.length} computer${cs.length === 1 ? '' : 's'}: ${names.length > 400 ? names.slice(0, 400) + '...' : names}` })
  }
  const needCua = live.filter((c) => c.backend === 'cua-qemu' || c.backend === 'cua-lume')
  const cuaCli = which(process.env.CUBICLE_CUA_BIN ?? 'cua')
  const spaces = running('Cua Spaces|cua-spacesd')
  out.push({
    ok: true,
    optional: true,
    name: 'cua software',
    detail: `cua CLI ${cuaCli ? 'installed' : 'not installed'}; Cua Spaces/daemon processes: ${spaces}`,
  })
  for (const kind of [...by.keys()].sort()) out.push({ ok: true, optional: true, name: `needs (${kind})`, detail: CUA_NEEDS[kind] ?? 'unknown backend' })
  out.push(
    needCua.length
      ? { ok: false, optional: true, name: 'Spaces removable', detail: `no: ${needCua.length} computer${needCua.length === 1 ? ' still uses' : 's still use'} the Cua backend (${needCua.map((c) => c.name).join(', ')}). Migrate or retire them first; legacy VMs outside the ledger are listed by 'cubicle inventory'` }
      : live.some((c) => c.backend === 'lume-direct')
        ? { ok: true, name: 'Spaces removable', detail: 'for the ledger computers yes, once the Macs run on lume-direct; they still need lume (run `lume serve` yourself) and the guest Cua Driver. Raw Spaces outside the ledger: cubicle inventory' }
        : { ok: true, name: 'Spaces removable', detail: 'no ledger computer needs the Cua CLI or Spaces. Raw Spaces outside the ledger: cubicle inventory' },
  )
  return out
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
