/** Human-readable checks for the things that actually go wrong on first run. */
import type { Vm } from './vm'
import { cubicleHome } from './paths'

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
