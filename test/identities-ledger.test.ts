/** Identity ledger: migrations, grants, ordered publication, fencing, retention. Pure database, controlled clock. */
import { test, expect, describe } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Ledger, StaleFence } from '../src/ledger'
import { tempHome } from './helpers'

const DAY = 86_400_000

function mk() {
  const home = tempHome()
  const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
  let t = 1_800_000_000_000
  ledger.clock = () => t
  const advance = (ms: number) => (t += ms)
  return { home, ledger, advance, now: () => t }
}

const bundle = (n: string) => ({ bundle_path: `/b/${n}.age`, bytes: 10, sha256: 'a'.repeat(64), validation: 'listed', browser_version: '156.0.1', profiles: [] })

/** A computer row, lease and operation ready to publish. */
function runtime(l: Ledger, id: string, agent = 'a1') {
  l.insertComputer({ id, name: id, owner: agent, backend: 'fake', cua_id: `fake:${id}`, cua_uid: null, state: 'running', image: null, chromium_version: null, profiles: [], disk_paths: [] })
  const lease = l.acquireLease(id, `h-${id}`, 60_000)
  if (!lease.ok) throw new Error('lease')
  return { holder: `h-${id}`, fence: lease.fence }
}

describe('migration', () => {
  test('a ledger from before identities opens, keeps its rows and gains the new columns', () => {
    const home = tempHome()
    const db = new Database(join(home, 'ledger.db'))
    db.exec(`CREATE TABLE computers (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, backend TEXT NOT NULL, cua_id TEXT, cua_uid TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, image TEXT, chromium_version TEXT, profiles TEXT NOT NULL DEFAULT '[]', disk_paths TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE leases (computer_id TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
      INSERT INTO computers (id, name, owner, backend, state, created_at) VALUES ('cmp_old', 'old', 'a1', 'cua-qemu', 'stopped', '2026-01-01T00:00:00.000Z');
      INSERT INTO leases VALUES ('cmp_old', 'someone', 1)`)
    db.close()
    const l = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
    const c = l.computer('cmp_old')!
    expect(c.name).toBe('old')
    expect(c.retire_state).toBe('active')
    expect(c.identity_id).toBeNull()
    expect(l.leaseOf('cmp_old')!.fence).toBe(0)
    expect(l.acquireLease('cmp_old', 'new', 1000)).toEqual({ ok: true, fence: 1 })
  })

  test('the JSON export lists identities by label and counts, with no paths or secrets', () => {
    const { ledger } = mk()
    const idn = ledger.createSubject('identity', 'work-login', 'a1', 7 * DAY) as any
    const json = JSON.stringify(ledger.snapshot())
    expect(json).toContain('work-login')
    expect(json).toContain(idn.id)
    expect(json).not.toContain('bundle_path')
    expect(json).not.toContain('.age')
  })
})

describe('grants', () => {
  test('an agent sees only identities and projects it was granted; a wildcard grant reaches everyone', () => {
    const { ledger } = mk()
    const mine = ledger.createSubject('identity', 'mine', 'a1', DAY) as any
    ledger.createSubject('identity', 'theirs', 'a2', DAY)
    expect(ledger.subjectsFor('identity', 'a1').map((s) => s.label)).toEqual(['mine'])
    expect(ledger.subjectsFor('identity', 'a3')).toEqual([])
    ledger.grant('identity', mine.id, 'a3', 'use', 'a1')
    expect(ledger.roleOf('identity', mine.id, 'a3')).toBe('use')
    ledger.grant('identity', mine.id, '*', 'use', 'admin')
    expect(ledger.subjectsFor('identity', 'anyone').map((s) => s.label)).toEqual(['mine'])
    ledger.revoke('identity', mine.id, '*', 'admin')
    expect(ledger.subjectsFor('identity', 'anyone')).toEqual([])
    const p = ledger.createSubject('workspace', 'proj', 'a1', DAY) as any
    expect(ledger.roleOf('workspace', p.id, 'a2')).toBeNull()
  })
})

describe('ordered publication', () => {
  test('a delayed older checkpoint never replaces a newer default and is kept as a branch with a deadline', () => {
    const { ledger } = mk()
    const idn = ledger.createSubject('identity', 'x', 'a1', 7 * DAY) as any
    const A = runtime(ledger, 'cmp_a')
    const B = runtime(ledger, 'cmp_b')
    const ba = ledger.createBranch({ identity_id: idn.id, base_version: null, runtime_id: 'cmp_a', agent_id: 'a1' })
    const bb = ledger.createBranch({ identity_id: idn.id, base_version: null, runtime_id: 'cmp_b', agent_id: 'a1' })
    const opA = ledger.beginOp({ kind: 'checkpoint', computer_id: 'cmp_a', identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
    const opB = ledger.beginOp({ kind: 'checkpoint', computer_id: 'cmp_b', identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
    const sa = ledger.assignCheckpointSeq(opA.id)
    const sb = ledger.assignCheckpointSeq(opB.id)
    expect(sb).toBeGreaterThan(sa)
    // B uploads first.
    const rb = ledger.publish({ op_id: opB.id, ...B, identity: { ...bundle('b'), identity_id: idn.id, branch_id: bb.id }, final_state: 'done' })
    expect(rb.became_default.identity).toBe(true)
    // A's delayed upload lands second.
    const ra = ledger.publish({ op_id: opA.id, ...A, identity: { ...bundle('a'), identity_id: idn.id, branch_id: ba.id }, final_state: 'done' })
    expect(ra.became_default.identity).toBe(false)
    expect(ledger.defaultVersion('identity', idn.id)!.id).toBe(rb.identity!.id)
    const kept = ledger.version('identity', ra.identity!.id)!
    expect(kept.state).toBe('committed')
    expect(kept.retention_deadline).not.toBeNull()
    expect(ledger.versions('identity', idn.id).length).toBe(2)
  })

  test('publishing the same operation twice returns the first result (idempotent retry)', () => {
    const { ledger } = mk()
    const idn = ledger.createSubject('identity', 'x', 'a1', DAY) as any
    const A = runtime(ledger, 'cmp_a')
    const op = ledger.beginOp({ kind: 'checkpoint', computer_id: 'cmp_a', identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
    ledger.assignCheckpointSeq(op.id)
    const p = { op_id: op.id, ...A, identity: { ...bundle('a'), identity_id: idn.id, branch_id: null }, final_state: 'done' }
    const one = ledger.publish(p)
    const two = ledger.publish(p)
    expect(two.replay).toBe(true)
    expect(two.identity!.id).toBe(one.identity!.id)
    expect(ledger.versions('identity', idn.id).length).toBe(1)
  })

  test('beginOp continues the unfinished operation of that kind on that computer', () => {
    const { ledger } = mk()
    runtime(ledger, 'cmp_a')
    const a = ledger.beginOp({ kind: 'finish', computer_id: 'cmp_a', identity_id: null, project_id: null, actor: 'x', state: 'requested' })
    const b = ledger.beginOp({ kind: 'finish', computer_id: 'cmp_a', identity_id: null, project_id: null, actor: 'y', state: 'requested' })
    expect(b.id).toBe(a.id)
    ledger.updateOp(a.id, { state: 'done' })
    const c = ledger.beginOp({ kind: 'finish', computer_id: 'cmp_a', identity_id: null, project_id: null, actor: 'x', state: 'requested' })
    expect(c.id).not.toBe(a.id)
  })
})

describe('fencing', () => {
  test('a holder whose lease was taken over cannot publish; the new holder can', () => {
    const { ledger, advance } = mk()
    const idn = ledger.createSubject('identity', 'x', 'a1', DAY) as any
    const old = runtime(ledger, 'cmp_a')
    const op = ledger.beginOp({ kind: 'checkpoint', computer_id: 'cmp_a', identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
    ledger.assignCheckpointSeq(op.id)
    advance(61_000)
    const next = ledger.acquireLease('cmp_a', 'someone-else', 60_000)
    expect(next).toEqual({ ok: true, fence: old.fence + 1 })
    const attempt = { op_id: op.id, identity: { ...bundle('a'), identity_id: idn.id, branch_id: null }, final_state: 'done' }
    expect(() => ledger.publish({ ...attempt, ...old })).toThrow(StaleFence)
    expect(ledger.versions('identity', idn.id)).toEqual([])
    expect(ledger.publish({ ...attempt, holder: 'someone-else', fence: (next as any).fence }).identity).not.toBeNull()
  })

  test('an expired lease nobody took over still cannot publish, and a heartbeat keeps it past the old fixed TTL', () => {
    const { ledger, advance } = mk()
    const idn = ledger.createSubject('identity', 'x', 'a1', DAY) as any
    const h = runtime(ledger, 'cmp_a')
    const op = ledger.beginOp({ kind: 'checkpoint', computer_id: 'cmp_a', identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
    ledger.assignCheckpointSeq(op.id)
    for (let i = 0; i < 12; i++) {
      advance(30_000) // 6 minutes in total, longer than the old 5-minute TTL
      expect(ledger.renewLease('cmp_a', h.holder, h.fence, 60_000)).toBe(true)
      expect(ledger.acquireLease('cmp_a', 'intruder', 60_000).ok).toBe(false)
    }
    advance(61_000)
    expect(() => ledger.publish({ op_id: op.id, ...h, identity: { ...bundle('a'), identity_id: idn.id, branch_id: null }, final_state: 'done' })).toThrow(StaleFence)
  })

  test('a closed branch refuses publication', () => {
    const { ledger } = mk()
    const idn = ledger.createSubject('identity', 'x', 'a1', DAY) as any
    const h = runtime(ledger, 'cmp_a')
    const br = ledger.createBranch({ identity_id: idn.id, base_version: null, runtime_id: 'cmp_a', agent_id: 'a1' })
    const op = ledger.beginOp({ kind: 'checkpoint', computer_id: 'cmp_a', identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
    ledger.assignCheckpointSeq(op.id)
    ledger.closeBranch(br.id)
    expect(() => ledger.publish({ op_id: op.id, ...h, identity: { ...bundle('a'), identity_id: idn.id, branch_id: br.id }, final_state: 'done' })).toThrow(StaleFence)
  })
})

describe('retention', () => {
  test('superseded versions expire after the window; the default and the base of a live branch are kept', () => {
    const { ledger, advance } = mk()
    const idn = ledger.createSubject('identity', 'x', 'a1', 7 * DAY) as any
    const publish = (computer: string, tag: string, branchBase: string | null) => {
      const h = runtime(ledger, computer)
      const br = ledger.createBranch({ identity_id: idn.id, base_version: branchBase, runtime_id: computer, agent_id: 'a1' })
      const op = ledger.beginOp({ kind: 'checkpoint', computer_id: computer, identity_id: idn.id, project_id: null, actor: 'a1', state: 'checkpointing' })
      ledger.assignCheckpointSeq(op.id)
      return { br, v: ledger.publish({ op_id: op.id, ...h, identity: { ...bundle(tag), identity_id: idn.id, branch_id: br.id }, final_state: 'done' }).identity! }
    }
    const g1 = publish('cmp_1', 'g1', null)
    const g2 = publish('cmp_2', 'g2', g1.v.id)
    ledger.closeBranch(g1.br.id)
    ledger.closeBranch(g2.br.id)
    const g3 = publish('cmp_3', 'g3', g2.v.id) // a live branch based on g2
    advance(6 * DAY)
    expect(ledger.expiredVersions('identity')).toEqual([])
    advance(2 * DAY)
    const expired = ledger.expiredVersions('identity').map((v) => v.id)
    expect(expired).toEqual([g1.v.id]) // g2 is the live branch's base; g3 is the default
    ledger.closeBranch(g3.br.id)
    expect(ledger.expiredVersions('identity').map((v) => v.id).sort()).toEqual([g1.v.id, g2.v.id].sort())
    ledger.markDiscarded('identity', g1.v.id)
    expect(ledger.version('identity', g1.v.id)!.state).toBe('discarded')
    expect(ledger.version('identity', g1.v.id)!.bundle_path).toBeNull()
    expect(ledger.defaultVersion('identity', idn.id)!.id).toBe(g3.v.id)
  })
})
