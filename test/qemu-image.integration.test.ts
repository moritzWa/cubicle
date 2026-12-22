/** Real image-lifecycle acceptance, private registry and synthetic profiles only.
 * CUBICLE_REAL_QEMU_IMAGES=1 bun test test/qemu-image.integration.test.ts --timeout 3600000
 * Run through heavy-job. No shared pointer/base/real computer is changed.
 * Candidate re-encodes the same OS/browser: tests image transitions, not a new Chromium major. */
import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cloneFile } from '../src/backup'
import { sha256File } from '../src/backend/qemu'
import { gcImages, promoteCandidate, rollbackImage, validateCandidate } from '../src/backend/qemu-image-lifecycle'

test.skipIf(process.env.CUBICLE_REAL_QEMU_IMAGES !== '1')('real QEMU image validation, explicit promotion, rollback and GC on private copies', async () => {
  const shared = process.env.CUBICLE_TEST_IMAGE_SOURCE ?? `${process.env.HOME}/.cubicle/images`
  const sourceState = JSON.parse(readFileSync(join(shared, 'current.json'), 'utf8'))
  const source = join(shared, sourceState.file)
  const before = await sha256File(source)
  const home = mkdtempSync(join(tmpdir(), 'cubicle-test-image-lifecycle-'))
  const originalEnv = { ...process.env }
  Object.assign(process.env, {
    CUBICLE_HOME: home, CUBICLE_QEMU_IMAGES: join(home, 'images'), CUBICLE_QEMU_VMS: join(home, 'vms'),
    CUBICLE_BACKUP_DIR: join(home, 'backups'), CUBICLE_QEMU_PREFIX: 'cubicle-test-',
  })
  delete process.env.CUBICLE_QEMU_BASE
  delete process.env.CUBICLE_QEMU_NET
  const images = join(home, 'images')
  mkdirSync(images)
  try {
    cloneFile(source, join(images, sourceState.file))
    chmodSync(join(images, sourceState.file), 0o444)
    const manifest = JSON.parse(readFileSync(`${source}.json`, 'utf8'))
    writeFileSync(join(images, `${sourceState.file}.json`), JSON.stringify(manifest))
    writeFileSync(join(images, 'current.json'), JSON.stringify({ file: sourceState.file, sha256: sourceState.sha256 }))
    // Different qcow2 encoding, identical guest package versions; no apt/release build.
    const tmp = join(home, 'candidate.qcow2')
    const converted = Bun.spawnSync(['/opt/homebrew/bin/qemu-img', 'convert', '-c', '-O', 'qcow2', '-o', 'cluster_size=131072', source, tmp], { stdout:'pipe', stderr:'pipe' })
    expect(converted.success).toBe(true)
    const sha = await sha256File(tmp)
    expect(sha).not.toBe(before)
    const file = `cubicle-linux-20261222-${sha.slice(0,12)}.qcow2`
    const path = join(images, file)
    cloneFile(tmp,path); rmSync(tmp); chmodSync(path,0o444)
    writeFileSync(`${path}.json`, JSON.stringify({...manifest,file,sha256:sha,file_size:statSync(path).size}))
    await expect(promoteCandidate(file)).rejects.toThrow()
    const proof = await validateCandidate(file)
    expect(proof.passed).toBe(true)
    expect(proof.network).toBe('restricted')
    const promoted = await promoteCandidate(file)
    expect(promoted.file).toBe(file)
    expect(promoted.rollback?.file).toBe(sourceState.file)
    expect((await gcImages(true)).retain).toHaveLength(2)
    const rolled = await rollbackImage()
    expect(rolled.file).toBe(sourceState.file)
    expect(rolled.rollback.file).toBe(file)
    const unknown = join(home,'vms/cubicle-test-unresolved')
    mkdirSync(unknown,{recursive:true})
    await expect(gcImages(true)).rejects.toThrow()
    rmSync(unknown,{recursive:true})
    expect(existsSync(path)).toBe(true)
    expect(await sha256File(source)).toBe(before)
    console.log('IMAGE_LIFECYCLE_PROOF', JSON.stringify({ ...proof, promoted, rolled, shared_source_unchanged:true, unresolved_reference_blocks_gc:true }))
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k]
    Object.assign(process.env, originalEnv)
    // validateCandidate cleans its owned test VMs before returning or rejecting.
    // On a failed destroy leave recovery evidence instead of removing a live disk.
    const ps = Bun.spawnSync(['ps','-axo','command='],{stdout:'pipe'}).stdout.toString()
    if (ps.includes(`${home}/vms/`)) throw new Error(`retain test recovery directory with live QEMU: ${home}`)
    rmSync(home,{recursive:true,force:true})
  }
})
