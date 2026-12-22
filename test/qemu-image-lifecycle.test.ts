import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gcImages, inspectCandidate, promoteCandidate, rollbackImage } from '../src/backend/qemu-image-lifecycle'
import { strictImageReferences } from '../src/backend/qemu-image-refs'
import { withImageLock } from '../src/backend/qemu-image-lock'
import { sha256File } from '../src/backend/qemu'
import { buildImage } from '../src/backend/qemu-image'
let home: string
const env = { ...process.env }
const img = '/opt/homebrew/bin/qemu-img'
function run(...args: string[]) {
  const r = Bun.spawnSync([img, ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (!r.success) throw new Error(r.stderr.toString())
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cubicle-test-images-'))
  process.env.CUBICLE_HOME = home
  process.env.CUBICLE_QEMU_IMAGES = join(home, 'images')
  process.env.CUBICLE_QEMU_VMS = join(home, 'vms')
  process.env.CUBICLE_BACKUP_DIR = join(home, 'backups')
  process.env.CUBICLE_QEMU_IMG = img
  mkdirSync(join(home, 'images'))
})
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
  Object.assign(process.env, env)
  rmSync(home, { recursive: true, force: true })
})
async function image(size = '64M') {
  const tmp = join(home, `tmp-${size}.qcow2`)
  run('create', '-q', '-f', 'qcow2', tmp, size)
  const sha256 = await sha256File(tmp)
  const file = `cubicle-linux-20261222-${sha256.slice(0, 12)}.qcow2`
  const path = join(home, 'images', file)
  const data = readFileSync(tmp)
  writeFileSync(path, data); rmSync(tmp); chmodSync(path, 0o444)
  const manifest = { version: 1, file, sha256, file_size: data.length, chromium: 'Chromium 156.0.0.1', packages: [['chromium','156']], licenses: { chromium:['BSD'] }, cua_scan: [], fsl_pattern_matches: [], source: { sha256: 'a'.repeat(64), signed_sums_key: 'A'.repeat(40) }, provision_script_sha256: 'a'.repeat(64), chromium_debs: [{sha256:'b'.repeat(64)},{sha256:'c'.repeat(64)}] }
  writeFileSync(`${path}.json`, JSON.stringify(manifest))
  return { file, sha256, path, manifest }
}
function setCurrent(b: any) { writeFileSync(join(home, 'images/current.json'), JSON.stringify({ file:b.file, sha256:b.sha256 })) }
function proof(b: any, source: any) {
  const hash = (p: string) => new Bun.CryptoHasher('sha256').update(readFileSync(`${p}.json`)).digest('hex')
  writeFileSync(`${b.path}.validation.json`, JSON.stringify({ version:1, passed:true, candidate:{file:b.file,sha256:b.sha256}, source:{file:source.file,sha256:source.sha256}, manifest_sha256:hash(b.path), source_manifest_sha256:hash(source.path), network:'restricted', fixture:'persistentAndSessionHttpOnly+localStorage+indexedDB+serviceWorker+cacheStorage-v2', rollback:'untouched-source-snapshot' }))
}
test('promotion requires current-specific proof; rollback retains both images atomically', async () => {
  const a = await image(), b = await image('65M')
  setCurrent(a)
  await expect(promoteCandidate(b.file)).rejects.toThrow()
  proof(b,a)
  const state = await promoteCandidate(b.file)
  expect(state.rollback).toEqual({file:a.file,sha256:a.sha256})
  expect((await gcImages(true)).remove).toEqual([])
  expect((await rollbackImage()).file).toBe(a.file)
  expect((await gcImages()).retain).toHaveLength(2)
})
test('changed manifest, writable image, symlink, checksum drift and traversal are rejected', async () => {
  const a = await image(), b = await image('65M')
  setCurrent(a); proof(b,a)
  writeFileSync(`${b.path}.json`, JSON.stringify({...b.manifest, chromium:'Chromium 157.0.0.1'}))
  await expect(promoteCandidate(b.file)).rejects.toThrow(/validation/)
  chmodSync(b.path, 0o644)
  await expect(inspectCandidate(b.file)).rejects.toThrow(/immutable/)
  chmodSync(b.path, 0o444)
  await expect(inspectCandidate('../outside')).rejects.toThrow(/filename/)
  rmSync(b.path); symlinkSync(a.path,b.path)
  await expect(inspectCandidate(b.file)).rejects.toThrow(/regular/)
  rmSync(b.path); writeFileSync(b.path,'broken'); chmodSync(b.path,0o444)
  await expect(inspectCandidate(b.file)).rejects.toThrow()
})
test('GC follows actual multi-level overlay chains, not just vm.base metadata', async () => {
  const a = await image(), b = await image('65M'), unused = await image('66M')
  const dir = join(home,'vms/cubicle-test-chain'); mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'vm.json'),JSON.stringify({base:{path:b.path,sha256:b.sha256}}))
  const middle = join(dir,'middle.qcow2')
  run('create','-q','-f','qcow2','-F','qcow2','-b',a.path,middle)
  run('create','-q','-f','qcow2','-F','qcow2','-b',middle,join(dir,'disk.qcow2'))
  expect(strictImageReferences().get(realpathSync(a.path))).toEqual(['vm:cubicle-test-chain'])
  const dry = await gcImages()
  expect(dry.remove.map(x=>x.file)).toEqual([unused.file]); expect(existsSync(unused.path)).toBe(true)
  await gcImages(true)
  expect(existsSync(unused.path)).toBe(false); expect(existsSync(a.path)).toBe(true)
})
test('nested backup original bases and real disk chains retain images', async () => {
  const a = await image(), b = await image('65M')
  const dir = join(home,'backups/nested/b1'); mkdirSync(dir,{recursive:true})
  run('create','-q','-f','qcow2','-F','qcow2','-b',a.path,join(dir,'disk.qcow2'))
  writeFileSync(join(dir,'manifest.json'),JSON.stringify({files:['disk.qcow2'],original_bases:[b.path]}))
  const retained = (await gcImages(true)).retain
  expect(retained).toHaveLength(2)
  expect(retained.every(r=>r.references.includes('backup:b1'))).toBe(true)
  writeFileSync(join(dir,'manifest.json'),JSON.stringify({files:['disk.qcow2'],original_bases:[join(home,'missing')]}))
  await expect(gcImages(true)).rejects.toThrow()
  expect(existsSync(a.path)).toBe(true)
})
test('missing backing chain aborts deletion even when recorded base is valid', async () => {
  const a = await image(), b = await image('65M')
  const dir = join(home,'vms/cubicle-test-missing'); mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'vm.json'),JSON.stringify({base:{path:b.path,sha256:b.sha256}}))
  run('create','-q','-f','qcow2','-F','qcow2','-b',a.path,join(dir,'disk.qcow2'))
  rmSync(a.path)
  await expect(gcImages(true)).rejects.toThrow(/unresolved image chain/)
  expect(existsSync(b.path)).toBe(true)
})
test('canonical root aliases never make current or rollback collectible', async () => {
  const a = await image()
  setCurrent(a)
  symlinkSync(join(home,'images'), join(home,'alias'))
  process.env.CUBICLE_QEMU_IMAGES = join(home,'alias')
  expect((await gcImages(true)).remove).toEqual([])
  expect(existsSync(a.path)).toBe(true)
})
test('a pre-existing current pointer also pins its entire actual backing chain', async () => {
  const a = await image(), b = await image('65M')
  chmodSync(b.path,0o644); rmSync(b.path)
  run('create','-q','-f','qcow2','-F','qcow2','-b',a.path,b.path)
  chmodSync(b.path,0o444)
  setCurrent(b)
  const inventory = await gcImages(true)
  expect(inventory.remove).toEqual([])
  expect(inventory.retain).toHaveLength(2)
})
test('builder refuses implicit promotion before downloading or booting', async () => {
  await expect(buildImage({setCurrent:true})).rejects.toThrow(/candidate/)
  expect(existsSync(join(home,'images/current.json'))).toBe(false)
  expect(existsSync(join(home,'vms'))).toBe(false)
})
test('an unregistered open image is retained until its holder exits', async () => {
  const a = await image()
  const p = Bun.spawn([process.execPath,'-e',`import { openSync, closeSync } from 'node:fs'; const fd=openSync(${JSON.stringify(a.path)},'r'); console.log('ready'); await new Response(Bun.stdin.stream()).text(); closeSync(fd);`], {stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  try {
    const ready = await p.stdout.getReader().read()
    expect(new TextDecoder().decode(ready.value)).toContain('ready')
    const held = await gcImages(true)
    expect(held.remove).toEqual([])
    expect(held.retain[0]?.references).toContain(`open-file:${p.pid}`)
  } finally { p.stdin.end(); await p.exited }
  expect((await gcImages(true)).remove[0]?.file).toBe(a.file)
})
test('partial runtime, malformed backup, missing chain and invalid state block ALL deletion', async () => {
  const a = await image()
  const dir = join(home,'vms/unknown'); mkdirSync(dir,{recursive:true})
  await expect(gcImages(true)).rejects.toThrow()
  rmSync(join(home,'vms'),{recursive:true})
  mkdirSync(join(home,'backups/b1'),{recursive:true}); writeFileSync(join(home,'backups/b1/manifest.json'),'{')
  await expect(gcImages(true)).rejects.toThrow()
  rmSync(join(home,'backups'),{recursive:true})
  writeFileSync(join(home,'images/current.json'),JSON.stringify({file:'../../outside',sha256:a.sha256}))
  await expect(gcImages(true)).rejects.toThrow(/pointer/)
  expect(existsSync(a.path)).toBe(true)
})
test('cross-process lock refuses interference and stale lock fails closed; nested same-operation locking works', async () => {
  process.env.CUBICLE_QEMU_IMAGE_LOCK_WAIT_MS = '0'
  await withImageLock(async () => {
    await withImageLock(async()=>{})
    const r = Bun.spawnSync([process.execPath,'-e',`import { withImageLock } from ${JSON.stringify(join(import.meta.dir,'../src/backend/qemu-image-lock.ts'))}; await withImageLock(async()=>{});`],{env:process.env,stdout:'pipe',stderr:'pipe'})
    expect(r.exitCode).not.toBe(0); expect(r.stderr.toString()).toContain('busy or recovery')
  })
  mkdirSync(join(home,'images/.lifecycle-lock'))
  await expect(gcImages(true)).rejects.toThrow(/busy or recovery/)
})
test('admin CLI previews without opening a ledger and rejects misspelled destructive flags', async () => {
  const a = await image()
  const cli = join(import.meta.dir,'../bin/cubicle.ts')
  const dry = Bun.spawnSync([process.execPath,cli,'images','gc'],{env:process.env,stdout:'pipe',stderr:'pipe'})
  expect(dry.exitCode).toBe(0)
  expect(JSON.parse(dry.stdout.toString()).apply).toBe(false)
  expect(existsSync(a.path)).toBe(true)
  expect(existsSync(join(home,'ledger.db'))).toBe(false)
  const bad = Bun.spawnSync([process.execPath,cli,'images','gc','--aply'],{env:process.env,stdout:'pipe',stderr:'pipe'})
  expect(bad.exitCode).not.toBe(0)
  expect(bad.stderr.toString()).toContain('usage: cubicle images')
})
