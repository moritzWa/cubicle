/**
 * Disaster recovery for QEMU computers: a backup is the VM's full disk (the
 * qcow2 overlay plus every backing image it depends on), so the guest's
 * keyring, browser profiles and everything else come back exactly.
 *
 * Copies are APFS clones (cp -c) where the filesystem allows: instant and
 * nearly free until the VM writes new blocks. A clone on the same disk is not
 * off-machine disaster recovery; copy the backup directory elsewhere for that.
 * See docs/recovery.md.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const GiB = 1024 ** 3
const minFreeBytes = () => Number(process.env.CUBICLE_MIN_FREE_GB ?? 5) * GiB
const QEMU_IMG = () => process.env.CUBICLE_QEMU_IMG ?? 'qemu-img'

function sh(argv: string[], cwd?: string) {
  const r = Bun.spawnSync(argv, { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (!r.success) throw new Error(`${argv.join(' ')} failed: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`)
  return r.stdout.toString()
}

type ChainEntry = { filename: string; 'actual-size'?: number; format: string; 'backing-filename'?: string }

export function backingChain(image: string): ChainEntry[] {
  return JSON.parse(sh([QEMU_IMG(), 'info', '--backing-chain', '--output=json', image]))
}

const volumeId = (p: string) => statSync(p).dev
export const freeBytes = (p: string) => {
  const s = statfsSync(p)
  return Number(s.bavail) * Number(s.bsize)
}

function nearestExisting(p: string) {
  let d = p
  while (!existsSync(d)) d = dirname(d)
  return d
}

/**
 * Refuse before writing anything if the copy could leave the host with less
 * than CUBICLE_MIN_FREE_GB (default 5) free. A clone onto the same volume costs
 * almost nothing now, but the margin is still required.
 */
export function checkSpace(src: string, dest: string, bytes: number) {
  const destDir = nearestExisting(dest)
  const same = volumeId(src) === volumeId(destDir)
  const need = (same ? 0 : bytes) + minFreeBytes()
  const free = freeBytes(destDir)
  if (free < need)
    throw new Error(
      `not enough free disk at ${destDir}: ${(free / GiB).toFixed(1)} GiB free, need ${(need / GiB).toFixed(1)} GiB ` +
        `(${same ? 'APFS clone on the same volume' : 'full copy to another volume'} plus the ${minFreeBytes() / GiB} GiB margin)`,
    )
  return { same, free }
}

/** cp -c clones on APFS; falls back to a real copy elsewhere. Returns whether it cloned. */
export function cloneFile(src: string, dest: string): boolean {
  if (Bun.spawnSync(['cp', '-c', src, dest]).success) return true
  sh(['cp', src, dest])
  return false
}

const VM_FILES = ['disk.qcow2', 'efivars.qcow2']

export async function backupQemuDisk(vmDir: string, dest: string, meta: Record<string, unknown>) {
  if (existsSync(dest)) throw new Error(`backup directory ${dest} already exists`)
  const overlay = join(vmDir, 'disk.qcow2')
  const chain = backingChain(overlay)
  const bases = chain.slice(1).map((c) => c.filename)
  const sources = [...VM_FILES.map((f) => join(vmDir, f)).filter(existsSync), ...bases]
  const bytes = sources.reduce((n, f) => n + statSync(f).size, 0)
  const { same } = checkSpace(vmDir, dest, bytes)

  mkdirSync(dest, { recursive: true, mode: 0o700 })
  let cloned = true
  try {
    for (const f of VM_FILES) if (existsSync(join(vmDir, f))) cloned = cloneFile(join(vmDir, f), join(dest, f)) && cloned
    bases.forEach((b, i) => {
      cloned = cloneFile(b, join(dest, `base-${i}.qcow2`)) && cloned
    })
    relinkChain(dest, 'disk.qcow2', bases.length, 'base-')
    sh([QEMU_IMG(), 'check', 'disk.qcow2'], dest)
  } catch (e) {
    rmSync(dest, { recursive: true, force: true })
    throw e
  }
  const manifest = {
    version: 1,
    created_at: new Date().toISOString(),
    source_dir: vmDir,
    files: [...VM_FILES.filter((f) => existsSync(join(dest, f))), ...bases.map((_, i) => `base-${i}.qcow2`)],
    original_bases: bases,
    bytes,
    clone: cloned,
    same_volume: same,
    ...meta,
  }
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  return { path: dest, bytes, clone: cloned, manifest }
}

/** Point the overlay at base-0, base-0 at base-1, and so on, with paths relative to dir. */
function relinkChain(dir: string, overlay: string, n: number, prefix: string) {
  const names = [overlay, ...Array.from({ length: n }, (_, i) => `${prefix}${i}.qcow2`)]
  for (let i = 0; i < n; i++) sh([QEMU_IMG(), 'rebase', '-u', '-f', 'qcow2', '-b', names[i + 1]!, '-F', 'qcow2', names[i]!], dir)
}

/** Replace a stopped VM's disk with a backup's. The VM directory then holds its own copy of every base. */
export async function restoreQemuDisk(backupDir: string, vmDir: string) {
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'))
  const bases: string[] = manifest.files.filter((f: string) => f.startsWith('base-'))
  checkSpace(backupDir, vmDir, Number(manifest.bytes ?? 0))
  for (const f of VM_FILES) {
    if (!existsSync(join(backupDir, f))) continue
    rmSync(join(vmDir, f), { force: true })
    cloneFile(join(backupDir, f), join(vmDir, f))
  }
  bases.forEach((b, i) => {
    rmSync(join(vmDir, `cubicle-base-${i}.qcow2`), { force: true })
    cloneFile(join(backupDir, b), join(vmDir, `cubicle-base-${i}.qcow2`))
  })
  relinkChain(vmDir, 'disk.qcow2', bases.length, 'cubicle-base-')
  sh([QEMU_IMG(), 'check', 'disk.qcow2'], vmDir)
  return { files: [...VM_FILES, ...bases.map((_, i) => `cubicle-base-${i}.qcow2`)].map((f) => join(vmDir, f)), source: basename(backupDir) }
}
