/** Read-only, fail-closed dependency inventory. No registry prefix filter: stopped,
 * restored, partial and unknown runtime directories can all pin an image. */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { cubicleHome, backupRoot } from '../paths'

export const imageRoot = () => process.env.CUBICLE_QEMU_IMAGES ?? `${cubicleHome()}/images`
export type ImagePointer = { file: string; sha256: string }
export function pointer(p: any): ImagePointer {
  if (!p || typeof p.file !== 'string' || !/^cubicle-linux-\d{8}-[a-f0-9]{12}\.qcow2$/.test(p.file) ||
      !/^[a-f0-9]{64}$/.test(p.sha256) || !p.file.endsWith(`-${p.sha256.slice(0, 12)}.qcow2`))
    throw new Error('unresolved image pointer')
  return { file: p.file, sha256: p.sha256 }
}
export function readImageState(): ImagePointer & { rollback?: ImagePointer } {
  const j = JSON.parse(readFileSync(join(imageRoot(), 'current.json'), 'utf8'))
  return { ...pointer(j), ...(j.rollback ? { rollback: pointer(j.rollback) } : {}) }
}
export function diskChain(file: string): string[] {
  const r = Bun.spawnSync([process.env.CUBICLE_QEMU_IMG ?? '/opt/homebrew/bin/qemu-img', 'info', '-U', '--backing-chain', '--output=json', file], { stdout: 'pipe', stderr: 'pipe' })
  if (!r.success) throw new Error(`unresolved image chain ${file}: ${r.stderr.toString().trim()}`)
  const chain = JSON.parse(r.stdout.toString())
  if (!Array.isArray(chain) || !chain.length) throw new Error(`invalid image chain ${file}`)
  let parent = dirname(resolve(file))
  const paths = chain.map((c: any) => {
    if (!c || typeof c.filename !== 'string' || !['qcow2', 'raw'].includes(c.format)) throw new Error(`invalid image chain ${file}`)
    const p = realpathSync(resolve(parent, c.filename))
    parent = dirname(p)
    return p
  })
  if (paths[0] !== realpathSync(file) || new Set(paths).size !== paths.length || chain.at(-1)['backing-filename'])
    throw new Error(`incomplete image chain ${file}`)
  return paths
}
export function strictImageReferences(): Map<string, string[]> {
  const refs = new Map<string, string[]>()
  const add = (p: string, who: string) => {
    if (typeof p !== 'string' || !isAbsolute(p)) throw new Error(`unresolved image reference for ${who}`)
    const real = realpathSync(p) // Missing original references keep GC blocked, even for self-contained backups.
    refs.set(real, [...new Set([...(refs.get(real) ?? []), who])])
  }
  const chain = (p: string, who: string) => diskChain(p).forEach(f => add(f, who))
  function runtimeDisks(dir: string, who: string) {
    for (const n of readdirSync(dir)) {
      const path = join(dir, n), st = lstatSync(path)
      if (st.isDirectory()) runtimeDisks(path, who)
      else if (n.endsWith('.qcow2')) chain(path, who)
      else if (st.isSymbolicLink()) throw new Error(`unresolved runtime symlink ${path}`)
    }
  }
  if (existsSync(join(imageRoot(), 'current.json'))) {
    const state = readImageState()
    chain(join(resolve(imageRoot()), state.file), 'current')
    if (state.rollback) chain(join(resolve(imageRoot()), state.rollback.file), 'rollback')
  }
  const vms = process.env.CUBICLE_QEMU_VMS ?? `${cubicleHome()}/vms`
  for (const n of existsSync(vms) ? readdirSync(vms) : []) {
    const dir = join(vms, n)
    if (!lstatSync(dir).isDirectory()) throw new Error(`unresolved runtime entry ${dir}`)
    const r = JSON.parse(readFileSync(join(dir, 'vm.json'), 'utf8'))
    if (!r.base || !/^[a-f0-9]{64}$/.test(r.base.sha256)) throw new Error(`unresolved runtime metadata ${dir}`)
    add(r.base.path, `vm:${n}`)
    chain(join(dir, 'disk.qcow2'), `vm:${n}`)
    runtimeDisks(dir, `vm:${n}`)
  }
  function backups(dir: string) {
    const entries = readdirSync(dir)
    const mf = join(dir, 'manifest.json')
    if (existsSync(mf)) {
      const m = JSON.parse(readFileSync(mf, 'utf8'))
      if (!Array.isArray(m.original_bases) || !Array.isArray(m.files) || !m.files.includes('disk.qcow2'))
        throw new Error(`unresolved backup manifest ${mf}`)
      const who = `backup:${dir.split('/').at(-1)}`
      for (const b of m.original_bases) add(b, who)
      for (const f of m.files) {
        if (typeof f !== 'string' || !/^[a-zA-Z0-9_-]+\.qcow2$/.test(f)) throw new Error(`unresolved backup disk ${mf}`)
        chain(join(dir, f), who)
      }
      for (const n of entries.filter(n => n !== 'manifest.json' && !m.files.includes(n))) {
        const child = join(dir, n)
        if (!lstatSync(child).isDirectory()) throw new Error(`unresolved backup entry ${child}`)
        backups(child)
      }
      return
    }
    if (!entries.length) return
    for (const n of entries) {
      const child = join(dir, n)
      if (!lstatSync(child).isDirectory()) throw new Error(`unresolved backup entry ${child}`)
      backups(child)
    }
  }
  if (existsSync(backupRoot())) backups(backupRoot())
  return refs
}
