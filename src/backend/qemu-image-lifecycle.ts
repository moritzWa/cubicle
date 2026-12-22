/** Explicit image lifecycle. Building is never promotion; all mutations are locked.
 * current.json is the one atomic commit point, including its rollback pointer. */
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { sha256File, type BaseImage } from './qemu'
import { withImageLock } from './qemu-image-lock'
import { diskChain, imageRoot, pointer, readImageState, strictImageReferences, type ImagePointer } from './qemu-image-refs'
import { probeBrowserCompatibility } from './qemu-image-probe'

function syncDir(dir: string) {
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function syncImage(file: string) {
  for (const path of [file, `${file}.json`]) {
    const fd = openSync(path, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
}
function atomicJson(file: string, value: unknown) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const fd = openSync(tmp, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, file)
    syncDir(imageRoot())
  } finally { rmSync(tmp, { force: true }) }
}
const manifestHash = (file: string) => new Bun.CryptoHasher('sha256').update(readFileSync(`${file}.json`)).digest('hex')
const ref = (b: BaseImage): ImagePointer => ({ file: basename(b.path), sha256: b.sha256 })
const same = (a: ImagePointer | null, b: ImagePointer | null) => JSON.stringify(a) === JSON.stringify(b)
const current = (): ImagePointer | null => existsSync(join(imageRoot(), 'current.json')) ? pointer(readImageState()) : null
function openReferences(path: string): string[] {
  const p = Bun.spawnSync(['lsof', '-t', path], { stdout: 'pipe', stderr: 'pipe' })
  const out = p.stdout.toString().trim(), err = p.stderr.toString().trim()
  // lsof exits 1 for no matches. Missing tooling, warnings or malformed output are not proof of no users.
  if (err || ![0, 1].includes(p.exitCode) || (out && !/^\d+(\s+\d+)*$/.test(out)) || (p.exitCode === 0 && !out))
    throw new Error(`cannot resolve open image references for ${path}: ${err || p.exitCode}`)
  return out ? [...new Set(out.split(/\s+/))].map(pid => `open-file:${pid}`) : []
}

/** Full hash every time, never trust the boot-time size/mtime cache. Flat qcow2 only. */
export async function inspectCandidate(file: string): Promise<BaseImage> {
  if (basename(file) !== file) throw new Error('candidate must be an image filename, not a path')
  const path = join(resolve(imageRoot()), file)
  const st = lstatSync(path)
  if (!st.isFile() || (st.mode & 0o222)) throw new Error('candidate must be an immutable regular file')
  const mf = JSON.parse(readFileSync(`${path}.json`, 'utf8'))
  pointer({ file, sha256: mf.sha256 })
  if (mf.version !== 1 || mf.file !== file || mf.file_size !== st.size || !/Chromium \d+\./.test(mf.chromium) ||
      !Array.isArray(mf.packages) || !mf.packages.length || !mf.licenses || typeof mf.licenses !== 'object' || !Object.keys(mf.licenses).length ||
      !Array.isArray(mf.cua_scan) || mf.cua_scan.length || !Array.isArray(mf.fsl_pattern_matches) || mf.fsl_pattern_matches.length ||
      !/^[a-f0-9]{64}$/.test(mf.source?.sha256) || !/^[A-F0-9]{40}$/.test(mf.source?.signed_sums_key) ||
      !/^[a-f0-9]{64}$/.test(mf.provision_script_sha256) || !Array.isArray(mf.chromium_debs) || mf.chromium_debs.length < 2 ||
      mf.chromium_debs.some((d: any) => !/^[a-f0-9]{64}$/.test(d.sha256)))
    throw new Error(`candidate manifest incomplete or license/software scan failed: ${file}`)
  if (await sha256File(path) !== mf.sha256) throw new Error(`candidate checksum mismatch: ${file}`)
  if (diskChain(path).length !== 1) throw new Error('candidate must be flat, with no backing file')
  const r = Bun.spawnSync([process.env.CUBICLE_QEMU_IMG ?? '/opt/homebrew/bin/qemu-img', 'check', '--output=json', path], { stdout: 'pipe', stderr: 'pipe' })
  if (!r.success) throw new Error(`candidate qcow2 check failed: ${r.stderr.toString()}`)
  const check = JSON.parse(r.stdout.toString())
  if (check.corruptions || check.leaks || check['check-errors']) throw new Error('candidate qcow2 is not clean')
  return { path, sha256: mf.sha256, size: st.size, manifest: mf }
}

export async function validateCandidate(file: string) {
  return withImageLock(async () => {
    const reportPath = join(imageRoot(), `${file}.validation.json`)
    // Validate the name before touching a previous report.
    if (!/^cubicle-linux-\d{8}-[a-f0-9]{12}\.qcow2$/.test(file)) throw new Error('candidate must be a managed image filename')
    rmSync(reportPath, { force: true })
    const candidate = await inspectCandidate(file)
    const sourceRef = current()
    const source = sourceRef ? await inspectCandidate(sourceRef.file) : candidate
    const candidateManifest = manifestHash(candidate.path), sourceManifest = manifestHash(source.path)
    const facts = await probeBrowserCompatibility(source, candidate)
    // Detect out-of-band edits during the real guest check.
    await inspectCandidate(file)
    if (sourceRef) await inspectCandidate(sourceRef.file)
    if (manifestHash(candidate.path) !== candidateManifest || manifestHash(source.path) !== sourceManifest)
      throw new Error('image manifest changed during validation')
    if (!same(sourceRef, current())) throw new Error('current image changed during validation')
    const report = {
      version: 1, passed: true, candidate: ref(candidate), source: sourceRef,
      manifest_sha256: candidateManifest, source_manifest_sha256: sourceManifest,
      checked_at: new Date().toISOString(), ...facts,
    }
    atomicJson(reportPath, report)
    return report
  })
}
export async function promoteCandidate(file: string) {
  return withImageLock(async () => {
    const candidate = await inspectCandidate(file)
    const before = current()
    if (same(before, ref(candidate))) throw new Error('candidate is already current')
    const report = JSON.parse(readFileSync(`${candidate.path}.validation.json`, 'utf8'))
    if (report.version !== 1 || report.passed !== true || !same(report.candidate, ref(candidate)) || !same(report.source, before) ||
        report.manifest_sha256 !== manifestHash(candidate.path) || report.network !== 'restricted' ||
        report.fixture !== 'persistentAndSessionHttpOnly+localStorage+indexedDB+serviceWorker+cacheStorage-v2' || report.rollback !== 'untouched-source-snapshot')
      throw new Error('missing, stale or incompatible candidate validation; validate against current first')
    if (before) {
      const source = await inspectCandidate(before.file)
      if (report.source_manifest_sha256 !== manifestHash(source.path)) throw new Error('source manifest changed since validation')
      syncImage(source.path)
    }
    syncImage(candidate.path)
    const state = { ...ref(candidate), ...(before ? { rollback: before } : {}) }
    atomicJson(join(imageRoot(), 'current.json'), state)
    return state
  })
}
export async function rollbackImage() {
  return withImageLock(async () => {
    const state = readImageState()
    if (!state.rollback) throw new Error('no rollback image retained')
    await inspectCandidate(state.file)
    await inspectCandidate(state.rollback.file)
    syncImage(join(imageRoot(), state.file))
    syncImage(join(imageRoot(), state.rollback.file))
    const next = { ...state.rollback, rollback: pointer(state) }
    atomicJson(join(imageRoot(), 'current.json'), next)
    return next
  })
}

/** Default is preview. Unknown/missing records, malformed backups, locked or unresolved
 * chains abort the whole operation before any unlink. Only managed flat images are eligible. */
export async function gcImages(apply = false) {
  return withImageLock(async () => {
    const refs = strictImageReferences()
    const remove: { file: string; sha256: string; bytes: number }[] = []
    const retain: { file: string; references: string[] }[] = []
    for (const file of readdirSync(imageRoot()).filter(f => /^cubicle-linux-.*\.qcow2$/.test(f))) {
      const path = join(resolve(imageRoot()), file)
      const used = [...(refs.get(realpathSync(path)) ?? []), ...openReferences(path)]
      if (used?.length) retain.push({ file, references: used })
      else {
        const b = await inspectCandidate(file)
        remove.push({ file, sha256: b.sha256, bytes: b.size })
      }
    }
    // No async gap between the last reference inventory and deletion; all backend
    // reference changes take this same lock. Direct external qemu-img edits are unsupported.
    strictImageReferences()
    if (apply) {
      // Also protect files held by an unregistered/older runtime. The filesystem
      // inventory is authoritative only for clients obeying the shared lock.
      for (const { file } of remove) {
        if (openReferences(join(imageRoot(), file)).length) throw new Error(`image became open during GC: ${file}`)
      }
      for (const { file } of remove) {
        for (const suffix of ['', '.json', '.verified', '.validation.json']) rmSync(join(imageRoot(), file + suffix), { force: true })
      }
      syncDir(imageRoot())
    }
    return { apply, retain, remove }
  })
}

export async function imageCommand(args: string[]) {
  const [cmd, file] = args
  if (cmd === 'validate' && file && args.length === 2) return validateCandidate(file)
  if (cmd === 'promote' && file && args.length === 2) return promoteCandidate(file)
  if (cmd === 'rollback' && args.length === 1) return rollbackImage()
  if (cmd === 'gc' && (args.length === 1 || (args.length === 2 && file === '--apply'))) return gcImages(file === '--apply')
  throw new Error('usage: cubicle images validate|promote <filename> | rollback | gc [--apply]')
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await imageCommand(process.argv.slice(2)), null, 2))
  } catch (e: any) { console.error(e.message); process.exitCode = 1 }
}
