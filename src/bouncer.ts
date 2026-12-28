/**
 * Boots go through agent-bouncer, so a VM starts only when the Mac has the RAM,
 * CPU and swap headroom for it, and its host processes then run at low priority
 * so a busy VM cannot starve the desktop. Off with CUBICLE_BOUNCER=off.
 */
import { existsSync } from 'node:fs'

export type Admit = { label: string; ramGb: number; cores: number; secs: number }

const BIN = () => process.env.CUBICLE_BOUNCER_BIN ?? `${process.env.HOME}/.local/bin/agent-bouncer`
const MAX_WAIT_SECS = () => process.env.CUBICLE_BOUNCER_MAX_WAIT ?? '7200'

export const bouncerOn = () => process.env.CUBICLE_BOUNCER !== 'off' && existsSync(BIN())

/** Wrap argv in `agent-bouncer run`. --no-reap: a VM the command starts must outlive it. */
export function admitArgv(argv: string[], a: Admit): string[] {
  if (!bouncerOn()) return argv
  return [
    BIN(), 'run', '--wait', '--max-wait', MAX_WAIT_SECS(), '--no-reap', '--label', a.label,
    '--expect-ram', `${Math.ceil(a.ramGb * 1024)}mb`, '--expect-cores', String(a.cores), '--expect-secs', `${a.secs}s`,
    '--', ...argv,
  ]
}

/** "3GB", "512mb" or "2048" (MB) to GB; null when it cannot be read. */
export function gbOf(size: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(gb|g|gib|mb|m|mib)?\s*$/i.exec(size)
  if (!m) return null
  const n = Number(m[1])
  return /^g/i.test(m[2] ?? '') ? n : n / 1024
}

/** Processes that hold files open in the VM's directory: its QEMU or Virtualization host. */
export function vmPids(dir: string | null): number[] {
  if (!dir) return []
  const r = Bun.spawnSync(['lsof', '-t', '+d', dir], { stdout: 'pipe', stderr: 'ignore' })
  const pids = [...new Set(r.stdout.toString().split(/\s+/).map(Number).filter((n) => n > 1))]
  // Not the shared lume or cua daemons, which also keep files open there.
  return pids.filter((pid) => /VirtualMachine|qemu/i.test(Bun.spawnSync(['ps', '-o', 'command=', '-p', String(pid)]).stdout.toString()))
}

/** Give the VM's host processes a higher niceness (CUBICLE_VM_NICE, default 10; 0 leaves them alone). */
export function lowerPriority(pids: number[]) {
  const nice = Number(process.env.CUBICLE_VM_NICE ?? 10)
  if (!(nice > 0)) return
  for (const pid of pids) Bun.spawnSync(['renice', '-n', String(Math.min(nice, 19)), '-p', String(pid)], { stdout: 'ignore', stderr: 'ignore' })
}
