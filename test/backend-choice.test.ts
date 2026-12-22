/** The default Linux backend is an explicit setting, and doctor says what still needs Cua. */
import { test, expect, describe, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultBackend, setDefaultBackend } from '../src/config'
import { checkBackends, checkEnv, CUA_NEEDS } from '../src/preflight'
import { setup } from './helpers'

let dir: string
const saved = { b: process.env.CUBICLE_BACKEND, c: process.env.CUBICLE_CONFIG }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cubicle-backend-'))
  process.env.CUBICLE_CONFIG = join(dir, 'config.json')
  delete process.env.CUBICLE_BACKEND
})
afterEach(() => {
  for (const [k, v] of [['CUBICLE_BACKEND', saved.b], ['CUBICLE_CONFIG', saved.c]] as const) (v === undefined ? delete process.env[k] : (process.env[k] = v))
  rmSync(dir, { recursive: true, force: true })
})

describe('default backend', () => {
  test('cua-qemu until someone chooses; config.json, then CUBICLE_BACKEND, win in that order', () => {
    expect(defaultBackend()).toEqual({ name: 'cua-qemu', source: 'default' })
    setDefaultBackend('qemu')
    expect(defaultBackend()).toEqual({ name: 'qemu', source: 'config' })
    process.env.CUBICLE_BACKEND = 'cua-qemu'
    expect(defaultBackend()).toEqual({ name: 'cua-qemu', source: 'env' })
  })
  test('keeps other config keys, and refuses unknown names and "fake"', () => {
    writeFileSync(process.env.CUBICLE_CONFIG!, JSON.stringify({ paste: { notify: false } }))
    setDefaultBackend('qemu')
    expect(JSON.parse(readFileSync(process.env.CUBICLE_CONFIG!, 'utf8'))).toEqual({ paste: { notify: false }, backend: 'qemu' })
    expect(() => setDefaultBackend('qemo')).toThrow(/unknown backend/)
    expect(() => setDefaultBackend('fake')).toThrow(/unknown backend/)
    process.env.CUBICLE_BACKEND = 'nope'
    expect(() => defaultBackend()).toThrow(/unknown backend "nope"/)
  })
  test('doctor reports the choice and its source', async () => {
    setDefaultBackend('cua-qemu')
    const c = (await checkEnv()).find((x) => x.name === 'default backend')!
    expect(c.detail).toContain('cua-qemu')
    expect(c.detail).toContain('config.json')
  })
})

describe('doctor: what still needs Cua', () => {
  test('lists the backend of each computer and says Spaces cannot go while a Cua computer exists', async () => {
    const w = setup()
    const A = w.agent('a')
    const a = await w.svc.create(A, 'one')
    w.ledger.updateComputer(a.id, { backend: 'cua-qemu' } as any)
    const b = await w.svc.create(A, 'two')
    w.ledger.updateComputer(b.id, { backend: 'qemu' } as any)
    const out = checkBackends(w.svc)
    const by = (n: string) => out.find((x) => x.name === n)!
    expect(by('backend cua-qemu').detail).toContain('one')
    expect(by('backend qemu').detail).toContain('two')
    expect(by('needs (cua-qemu)').detail).toBe(CUA_NEEDS['cua-qemu']!)
    expect(by('needs (qemu)').detail).toContain('nothing from Cua')
    expect(by('Spaces removable')).toMatchObject({ ok: false, optional: true })
    expect(by('Spaces removable').detail).toContain('one')
    expect(by('Spaces removable').detail).not.toContain('two')
  })
  test('with only qemu computers it says Spaces is not needed by the ledger', async () => {
    const w = setup()
    const A = w.agent('a')
    const b = await w.svc.create(A, 'two')
    w.ledger.updateComputer(b.id, { backend: 'qemu' } as any)
    const r = checkBackends(w.svc).find((x) => x.name === 'Spaces removable')!
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('no ledger computer needs the Cua CLI or Spaces')
  })
})
