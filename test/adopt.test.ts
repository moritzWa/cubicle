import { test, expect, describe } from 'bun:test'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { setup, tempHome } from './helpers'
import { ADMIN, issueToken, IdentityError } from '../src/identity'
import { AdminOnly, AdoptedProtected, NotYours } from '../src/service'
import { Ledger, SHARED, UNASSIGNED } from '../src/ledger'

const PROFILE = { name: 'personal', path: '/home/cua/chromium-personal', sites: ['LinkedIn', 'Instagram'] }

describe('adopt', () => {
  test('registers an existing VM as it is: no start, stop, rename, create or write', async () => {
    const { svc, fake, ledger, home } = setup()
    const vm = fake.addExisting('fake:profile-proof', 'stopped')
    const c = await svc.adopt(ADMIN, 'fake:profile-proof', { name: 'personal', profile: PROFILE })

    expect(fake.calls).toEqual(['inspect fake:profile-proof'])
    expect(vm.state).toBe('stopped')
    expect(vm.log).toEqual([])
    expect(fake.vms.size).toBe(1)
    expect(c).toMatchObject({ cua_id: 'fake:profile-proof', cua_uid: vm.uid, state: 'stopped', owner: SHARED, adopted: true })
    expect(c.profiles).toEqual([{ ...PROFILE, accounts: [], last_verified_login: null }])
    expect(ledger.events(c.id).map((e) => e.action)).toEqual(['adopted'])

    const json = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8'))
    expect(json.computers[0]).toMatchObject({ id: c.id, adopted: true, owner: SHARED, shared: true, claim: null })
    expect(json.computers[0].protected).toContain('adopted')
  })

  test('is admin only, refuses a missing VM and a VM already in the ledger', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    fake.addExisting('fake:x')
    await expect(svc.adopt(A, 'fake:x', { name: 'x' })).rejects.toBeInstanceOf(AdminOnly)
    await expect(svc.adopt(ADMIN, 'fake:nope', { name: 'nope' })).rejects.toThrow('no VM')
    await svc.adopt(ADMIN, 'fake:x', { name: 'x' })
    await expect(svc.adopt(ADMIN, 'fake:x', { name: 'x2' })).rejects.toThrow('already in the ledger')
  })

  test('erase and recreate refuse an adopted VM unless --force-adopted', async () => {
    const { svc, fake } = setup()
    const vm = fake.addExisting('fake:keep', 'running')
    const c = await svc.adopt(ADMIN, 'fake:keep', { name: 'keep' })

    await expect(svc.erase(ADMIN, c.id, c.id)).rejects.toBeInstanceOf(AdoptedProtected)
    await expect(svc.recreate(ADMIN, c.id, c.id)).rejects.toBeInstanceOf(AdoptedProtected)
    expect(fake.calls.filter((x) => !x.startsWith('inspect'))).toEqual([])
    expect(fake.vms.get('fake:keep')).toBe(vm)
    expect(vm.state).toBe('running')

    // An agent that was handed the computer cannot force it either.
    const { token } = issueToken(svc.ledger, { name: 'agent-a' })
    svc.reassign(ADMIN, c.id, 'agent-a')
    const A = { kind: 'agent' as const, agentId: svc.ledger.agentByToken(token)!.id }
    await expect(svc.erase(A, c.id, c.id, { forceAdopted: true })).rejects.toBeInstanceOf(AdoptedProtected)
    expect(fake.vms.has('fake:keep')).toBe(true)

    await svc.erase(ADMIN, c.id, c.id, { forceAdopted: true })
    expect(fake.vms.has('fake:keep')).toBe(false)
  })

  test('create still only makes prefixed VMs', async () => {
    const { svc, agent, fake } = setup()
    const c = await svc.create(agent('agent-a'), 'fresh')
    expect(c.cua_id!.startsWith('fake:cubicle-test-fresh-')).toBe(true)
    expect(c.adopted).toBe(false)
    expect(fake.calls[0]).toStartWith('create cubicle-test-')
  })
})

describe('unassigned adopted computers', () => {
  test('no agent can list, resolve, use, stop or back it up until reassigned', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    fake.addExisting('fake:secret', 'stopped')
    const c = await svc.adopt(ADMIN, 'fake:secret', { name: 'secret', owner: UNASSIGNED })

    expect(svc.list(A)).toEqual([])
    for (const ref of [c.id, 'secret']) {
      await expect(svc.use(A, ref, async (vm) => vm.sh('id'))).rejects.toBeInstanceOf(NotYours)
      await expect(svc.stop(A, ref)).rejects.toBeInstanceOf(NotYours)
      await expect(svc.backup(A, ref)).rejects.toBeInstanceOf(NotYours)
    }
    expect(fake.calls).toEqual(['inspect fake:secret'])
    expect(svc.list(ADMIN).map((x) => x.id)).toEqual([c.id])

    svc.reassign(ADMIN, c.id, 'agent-a')
    expect(svc.list(A).map((x) => x.id)).toEqual([c.id])
    svc.reassign(ADMIN, c.id, UNASSIGNED)
    expect(svc.list(A)).toEqual([])
  })

  test('no agent identity can take the reserved owner names', () => {
    const { ledger } = setup()
    for (const name of [UNASSIGNED, SHARED, 'Shared', 'admin', 'admin:x', 'Unassigned']) expect(() => issueToken(ledger, { name })).toThrow(IdentityError)
  })
})

describe('external backups and old ledgers', () => {
  test('backup-register records a backup made outside Cubicle', async () => {
    const { svc, fake, home } = setup()
    fake.addExisting('fake:b')
    const c = await svc.adopt(ADMIN, 'fake:b', { name: 'b' })
    const dir = join(home, 'pre-adopt')
    mkdirSync(dir)
    writeFileSync(join(dir, 'disk.qcow2'), 'x'.repeat(100))
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, created_at: '2026-12-15T19:25:00.000Z', bytes: 4096, clone: true }))
    const b = svc.registerBackup(ADMIN, c.id, dir)
    expect(b).toMatchObject({ path: dir, bytes: 4096, clone: true, created_at: '2026-12-15T19:25:00.000Z' })
    expect(() => svc.registerBackup(ADMIN, c.id, dir)).toThrow('already registered')
    const json = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8'))
    expect(json.computers[0].backups.map((x: any) => x.path)).toEqual([dir])
    expect(fake.calls).toEqual(['inspect fake:b'])
  })

  test('a ledger made before adopt existed gains the column and keeps its rows', async () => {
    const home = tempHome()
    const { Database } = await import('bun:sqlite')
    const db = new Database(join(home, 'ledger.db'), { create: true })
    db.exec(`CREATE TABLE computers (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, backend TEXT NOT NULL, cua_id TEXT, cua_uid TEXT,
      state TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, image TEXT, chromium_version TEXT, profiles TEXT NOT NULL DEFAULT '[]', disk_paths TEXT NOT NULL DEFAULT '[]')`)
    db.exec(`INSERT INTO computers (id, name, owner, backend, state, created_at) VALUES ('cmp_old', 'old', 'agent-a', 'fake', 'stopped', '2026-12-01T00:00:00Z')`)
    db.close()
    const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
    expect(ledger.computer('cmp_old')).toMatchObject({ name: 'old', adopted: false })
    ledger.close()
  })
})
