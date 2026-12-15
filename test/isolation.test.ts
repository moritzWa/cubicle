import { test, expect, describe } from 'bun:test'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { setup, gate, tempHome } from './helpers'
import { Database } from 'bun:sqlite'
import { ADMIN, callerFromToken, issueToken, IdentityError, sessionFromEnv } from '../src/identity'
import { ComputerUnavailable } from '../src/backend/types'
import { AdminOnly, NotYours, Cubicle } from '../src/service'
import { Ledger } from '../src/ledger'
import { FakeBackend } from '../src/backend/fake'

describe('ownership', () => {
  test('agent A cannot list, use, stop or erase agent B\'s computer', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    const B = agent('agent-b')
    const b = await svc.create(B, 'b-main')
    await svc.create(A, 'a-main')
    const bLogAfterCreate = [...fake.vms.get(b.cua_id!)!.log]

    expect(svc.list(A).map((c) => c.name)).toEqual(['a-main'])
    expect(svc.list(B).map((c) => c.name)).toEqual(['b-main'])

    // By id and by name: the same "not among yours" answer as a computer that does not exist.
    for (const ref of [b.id, 'b-main']) {
      await expect(svc.use(A, ref, async (vm) => vm.sh('whoami'))).rejects.toBeInstanceOf(NotYours)
      await expect(svc.stop(A, ref)).rejects.toBeInstanceOf(NotYours)
      await expect(svc.erase(A, ref, ref)).rejects.toBeInstanceOf(NotYours)
      await expect(svc.backup(A, ref)).rejects.toBeInstanceOf(NotYours)
      expect(() => svc.noteProfile(A, ref, 'default')).toThrow(NotYours)
    }
    const missingMsg = await svc.use(A, 'no-such', async () => 1).catch((e) => e.message.split('.')[0])
    const foreignMsg = await svc.use(A, 'b-main', async () => 1).catch((e) => e.message.split('.')[0])
    expect(foreignMsg.replace('b-main', 'X')).toBe(missingMsg.replace('no-such', 'X'))

    // B's VM was never touched.
    expect(fake.calls.filter((c) => c.includes(b.cua_id!) && !c.startsWith('create'))).toEqual([])
    expect(fake.vms.get(b.cua_id!)!.log).toEqual(bLogAfterCreate)
    expect(fake.vms.get(b.cua_id!)!.state).toBe('running')
  })

  test('agents cannot reassign; the admin path moves ownership', async () => {
    const { svc, agent, ledger } = setup()
    const A = agent('agent-a')
    const B = agent('agent-b')
    const c = await svc.create(A, 'shared-later')
    expect(() => svc.reassign(A, c.id, 'agent-b')).toThrow(AdminOnly)
    expect(() => svc.reassign(B, c.id, 'agent-b')).toThrow(AdminOnly)

    svc.reassign(ADMIN, c.id, 'agent-b')
    expect(svc.list(A)).toEqual([])
    expect(svc.list(B).map((x) => x.id)).toEqual([c.id])
    await expect(svc.use(A, c.id, async () => 1)).rejects.toBeInstanceOf(NotYours)
    expect(await svc.use(B, c.id, async (vm) => vm.sh('hi'))).toBe('ok hi')
    expect(ledger.events(c.id).some((e) => e.action === 'reassigned' && e.detail === 'agent-a -> agent-b')).toBe(true)
  })

  test('reassignment while a call waits for the lock is honored', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    agent('agent-b')
    const c = await svc.create(A, 'w')
    const hold = gate()
    const entered = gate()
    fake.onSh = async (_h, cmd) => {
      if (cmd === 'hold') {
        entered.open()
        await hold.p
      }
    }
    const first = svc.use(A, c.id, (vm) => vm.sh('hold'))
    await entered.p
    const second = svc.use(A, c.id, (vm) => vm.sh('after'))
    svc.reassign(ADMIN, c.id, 'agent-b')
    hold.open()
    await first
    await expect(second).rejects.toBeInstanceOf(NotYours)
  })

  test('an agent can own several computers and must name one when it has more than one', async () => {
    const { svc, agent } = setup()
    const A = agent('agent-a')
    await expect(svc.use(A, undefined, async () => 1)).rejects.toThrow(/no computer of your own yet/)
    await svc.create(A, 'one')
    expect(await svc.use(A, undefined, async (_vm, c) => c.name)).toBe('one')
    await svc.create(A, 'two')
    await expect(svc.use(A, undefined, async () => 1)).rejects.toThrow(/several computers/)
    expect(await svc.use(A, 'two', async (_vm, c) => c.name)).toBe('two')
  })

  test('erase needs the id or name repeated and leaves other computers alone', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'doomed')
    const keep = await svc.create(A, 'keep')
    await expect(svc.erase(A, c.id, 'yes')).rejects.toThrow(/confirm/)
    expect(fake.vms.has(c.cua_id!)).toBe(true)
    await svc.erase(A, c.id, 'doomed')
    expect(fake.vms.has(c.cua_id!)).toBe(false)
    expect(fake.vms.has(keep.cua_id!)).toBe(true)
    expect(svc.list(A).map((x) => x.name)).toEqual(['keep'])
  })
})

describe('concurrency', () => {
  test('operations on two computers overlap', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    const c1 = await svc.create(A, 'one')
    const c2 = await svc.create(A, 'two')
    const hold1 = gate()
    const in1 = gate()
    const in2 = gate()
    fake.onSh = async (h, cmd) => {
      if (cmd !== 'work') return
      if (h === c1.cua_id) {
        in1.open()
        await hold1.p
      } else in2.open()
    }
    let done1 = false
    const op1 = svc.use(A, c1.id, (vm) => vm.sh('work')).then(() => (done1 = true))
    await in1.p
    const op2 = svc.use(A, c2.id, (vm) => vm.sh('work'))
    // op2 enters and finishes while op1 is still inside its command.
    await in2.p
    await op2
    expect(done1).toBe(false)
    hold1.open()
    await op1
  })

  test('operations on the same computer serialize (same process)', async () => {
    const queued = gate()
    const { svc, fake, agent } = setup(undefined, { lockOpts: { onQueue: () => queued.open() } })
    const A = agent('agent-a')
    const c = await svc.create(A, 'one')
    const hold = gate()
    const in1 = gate()
    const order: string[] = []
    fake.onSh = async (_h, cmd) => {
      order.push(`enter ${cmd}`)
      if (cmd === 'first') {
        in1.open()
        await hold.p
      }
      order.push(`exit ${cmd}`)
    }
    const op1 = svc.use(A, c.id, (vm) => vm.sh('first'))
    await in1.p
    const op2 = svc.use(A, c.id, (vm) => vm.sh('second'))
    await queued.p
    expect(order).toEqual(['enter first'])
    hold.open()
    await Promise.all([op1, op2])
    expect(order).toEqual(['enter first', 'exit first', 'enter second', 'exit second'])
  })

  test('operations on the same computer serialize across processes (ledger lease)', async () => {
    const home = tempHome()
    const fake = new FakeBackend()
    const waiting = gate()
    const one = setup(home, {}, fake)
    // A second service on the same ledger file: what a second MCP server process sees.
    const ledger2 = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
    const svc2 = new Cubicle(ledger2, { fake }, { defaultBackend: 'fake', lockOpts: { pollMs: 5, onWait: () => waiting.open() } })
    const A = one.agent('agent-a')
    const c = await one.svc.create(A, 'one')
    const hold = gate()
    const in1 = gate()
    const order: string[] = []
    fake.onSh = async (_h, cmd) => {
      order.push(`enter ${cmd}`)
      if (cmd === 'first') {
        in1.open()
        await hold.p
      }
      order.push(`exit ${cmd}`)
    }
    const op1 = one.svc.use(A, c.id, (vm) => vm.sh('first'))
    await in1.p
    const op2 = svc2.use(A, c.id, (vm) => vm.sh('second'))
    await waiting.p
    expect(order).toEqual(['enter first'])
    hold.open()
    await Promise.all([op1, op2])
    expect(order).toEqual(['enter first', 'exit first', 'enter second', 'exit second'])
  })
})

describe('reconnect, never replace', () => {
  test('a stopped computer is started, the same VM', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'one')
    await svc.stop(A, c.id)
    expect(fake.vms.get(c.cua_id!)!.state).toBe('stopped')
    await svc.use(A, c.id, (vm) => vm.sh('x'))
    expect(fake.calls.filter((x) => x.startsWith('create'))).toHaveLength(1)
    expect(fake.calls).toContain(`start ${c.cua_id}`)
    expect(svc.ledger.computer(c.id)!.cua_uid).toBe(fake.vms.get(c.cua_id!)!.uid)
  })

  test('a missing VM is an error naming the computer, and nothing new is created', async () => {
    const { svc, fake, agent, ledger } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'precious')
    fake.vms.delete(c.cua_id!)
    const err = await svc.use(A, c.id, async () => 1).catch((e) => e)
    expect(err).toBeInstanceOf(ComputerUnavailable)
    expect(err.message).toContain('existing computer unavailable')
    expect(err.message).toContain('precious')
    expect(err.message).toContain(c.id)
    expect(fake.calls.filter((x) => x.startsWith('create'))).toHaveLength(1)
    expect(ledger.computers({ includeErased: true })).toHaveLength(1)
    expect(ledger.computer(c.id)!.state).toBe('unavailable')
    // Asking again still errors; it never falls back to a fresh VM.
    await expect(svc.use(A, c.id, async () => 1)).rejects.toBeInstanceOf(ComputerUnavailable)
    expect(fake.vms.size).toBe(0)
  })

  test('an unreachable VM is an error, not a replacement', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'net')
    fake.unreachable.add(c.cua_id!)
    await expect(svc.use(A, c.id, async () => 1)).rejects.toThrow(/existing computer unavailable: "net"/)
    expect(fake.calls.filter((x) => x.startsWith('create'))).toHaveLength(1)
  })

  test('a VM that will not start is marked unavailable, listed that way, and never replaced', async () => {
    const { svc, fake, agent, ledger } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'broken')
    await svc.stop(A, c.id)
    fake.failStart.add(c.cua_id!)
    await expect(svc.use(A, c.id, async () => 1)).rejects.toThrow(/existing computer unavailable: "broken".*would not start/)
    expect(ledger.computer(c.id)!.state).toBe('unavailable')
    expect(svc.list(A)[0]!.state).toBe('unavailable')
    expect(fake.calls.filter((x) => x.startsWith('create'))).toHaveLength(1)
  })

  test('a running VM whose guest rejects the connection is a clear unavailable error, and recovers once it answers', async () => {
    const { svc, fake, agent, ledger } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'mute')
    await svc.stop(A, c.id)
    fake.failConnect.add(c.cua_id!)
    const err = await svc.use(A, c.id, async () => 1).catch((e) => e)
    expect(err).toBeInstanceOf(ComputerUnavailable)
    expect(err.message).toContain('existing computer unavailable: "mute"')
    expect(err.message).toContain('guest does not answer')
    expect(ledger.computer(c.id)!.state).toBe('unavailable')
    fake.failConnect.delete(c.cua_id!)
    expect(await svc.use(A, c.id, async () => 7)).toBe(7)
    expect(ledger.computer(c.id)!.state).toBe('running')
    expect(fake.calls.filter((x) => x.startsWith('create'))).toHaveLength(1)
  })

  test('a different VM under the same name is detected by its uid', async () => {
    const { svc, fake, agent } = setup()
    const A = agent('agent-a')
    const c = await svc.create(A, 'one')
    fake.vms.get(c.cua_id!)!.uid = 'someone-elses-vm'
    await expect(svc.use(A, c.id, async () => 1)).rejects.toThrow(/different VM now carries the name/)
  })
})

describe('ledger durability', () => {
  test('survives a server restart: computers, owners, tokens', async () => {
    const home = tempHome()
    const first = setup(home)
    const { token } = issueToken(first.ledger, { name: 'agent-a' })
    const A = callerFromToken(first.ledger, token, {})
    const c = await first.svc.create(A, 'one')
    first.svc.noteProfile(A, c.id, 'personal', { sites: ['example.test'], last_verified_login: '2026-12-15T00:00:00Z' })
    first.ledger.close()

    const second = setup(home, {}, first.fake)
    const A2 = callerFromToken(second.ledger, token, {})
    expect(A2).toEqual(A)
    const list = second.svc.list(A2)
    expect(list.map((x) => [x.id, x.owner, x.cua_id])).toEqual([[c.id, 'agent-a', c.cua_id]])
    expect(list[0]!.profiles[0]).toMatchObject({ name: 'personal', sites: ['example.test'], last_verified_login: '2026-12-15T00:00:00Z' })
  })

  test('concurrent writers in separate processes lose nothing, and ledger.json stays whole', async () => {
    const home = tempHome()
    const W = 4, N = 25
    const procs = Array.from({ length: W }, (_, i) =>
      Bun.spawn(['bun', `${import.meta.dir}/fixtures/ledger-writer.ts`, home, `writer-${i}`, String(N)], { stdout: 'pipe', stderr: 'pipe' }),
    )
    const codes = await Promise.all(procs.map((p) => p.exited))
    const errs = await Promise.all(procs.map((p) => new Response(p.stderr).text()))
    expect(errs.filter(Boolean)).toEqual([])
    expect(codes).toEqual([0, 0, 0, 0])
    const ledger = new Ledger(join(home, 'ledger.db'), join(home, 'ledger.json'))
    expect(ledger.computers()).toHaveLength(W * N)
    const json = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8'))
    expect(json.version).toBe(1)
    expect(json.computers).toHaveLength(W * N)
    for (const c of json.computers) {
      expect(Object.keys(c)).toEqual(expect.arrayContaining(['id', 'cua_id', 'owner', 'state', 'profiles', 'disk_paths']))
    }
  })

  test('ledger.json never contains agent tokens', async () => {
    const { svc, agent, home } = setup()
    const A = agent('agent-a')
    await svc.create(A, 'one')
    const raw = readFileSync(join(home, 'ledger.json'), 'utf8')
    expect(raw).not.toContain('cbt_')
    expect(raw).not.toContain('token')
  })
})

describe('identity', () => {
  test('no token, unknown token and a mismatched dedicated token are refused', () => {
    const { ledger } = setup()
    const { token } = issueToken(ledger, { name: 'agent-a' })
    expect(() => callerFromToken(ledger, undefined, {})).toThrow(IdentityError)
    expect(() => callerFromToken(ledger, 'cbt_forged', {})).toThrow(/unknown agent_token/)
    const { token: other } = issueToken(ledger, { name: 'agent-b' })
    expect(() => callerFromToken(ledger, other, { CUBICLE_AGENT_TOKEN: token })).toThrow(/dedicated to another agent/)
    expect(callerFromToken(ledger, undefined, { CUBICLE_AGENT_TOKEN: token })).toEqual({ kind: 'agent', agentId: 'agent-a' })
  })

  test('a session gets the same identity back; different sessions get different ones', () => {
    const { ledger } = setup()
    const a1 = issueToken(ledger, { env: { OPENCODE_SESSION_ID: 'ses_one' } })
    const a2 = issueToken(ledger, { env: { OPENCODE_SESSION_ID: 'ses_one' } })
    const b = issueToken(ledger, { env: { CLAUDE_CODE_SESSION_ID: 'abc' } })
    expect(a1.token).toBe(a2.token)
    expect(a1.agent.id).toBe('opencode:ses_one')
    expect(b.agent.id).toBe('claude:abc')
    expect(b.token).not.toBe(a1.token)
    expect(() => issueToken(ledger, { env: {} })).toThrow(/no session id/)
  })

  test('an OpenCode subagent shares its top-level session\'s identity and computers; other sessions stay apart', async () => {
    const { svc, ledger } = setup()
    const dbPath = join(tempHome(), 'opencode.db')
    const oc = new Database(dbPath)
    oc.run('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT)')
    for (const [id, parent] of <[string, string | null][]>[['ses_root', null], ['ses_child', 'ses_root'], ['ses_grandchild', 'ses_child'], ['ses_other', null], ['ses_loop_a', 'ses_loop_b'], ['ses_loop_b', 'ses_loop_a']])
      oc.run('INSERT INTO session_v2 VALUES (?, ?)', [id, parent])
    oc.close()
    const env = (id: string) => ({ OPENCODE_SESSION_ID: id, CUBICLE_OPENCODE_DB: dbPath })

    const root = issueToken(ledger, { env: env('ses_root') })
    const child = issueToken(ledger, { env: env('ses_child') })
    const grandchild = issueToken(ledger, { env: env('ses_grandchild') })
    const other = issueToken(ledger, { env: env('ses_other') })
    expect(root.agent.id).toBe('opencode:ses_root')
    expect(child.token).toBe(root.token)
    expect(grandchild.token).toBe(root.token)
    expect(other.agent.id).toBe('opencode:ses_other')
    expect(other.token).not.toBe(root.token)
    expect(sessionFromEnv(env('ses_child'))).toEqual({ id: 'opencode:ses_root', key: 'opencode:ses_root', via: 'ses_child' })
    expect(sessionFromEnv(env('ses_root'))).toEqual({ id: 'opencode:ses_root', key: 'opencode:ses_root' })

    // Unknown sessions, a missing database and a parent cycle all fall back safely.
    expect(issueToken(ledger, { env: env('ses_unknown') }).agent.id).toBe('opencode:ses_unknown')
    expect(issueToken(ledger, { env: { OPENCODE_SESSION_ID: 'ses_child', CUBICLE_OPENCODE_DB: join(tempHome(), 'none.db') } }).agent.id).toBe('opencode:ses_child')
    expect(['opencode:ses_loop_a', 'opencode:ses_loop_b']).toContain(issueToken(ledger, { env: env('ses_loop_a') }).agent.id)

    const P = callerFromToken(ledger, root.token, {})
    const C = callerFromToken(ledger, child.token, {})
    const O = callerFromToken(ledger, other.token, {})
    const c = await svc.create(P, 'parent-main')
    expect(svc.list(C).map((x) => x.id)).toEqual([c.id])
    expect(await svc.use(C, 'parent-main', async (vm) => vm.sh('hi'))).toBe('ok hi')
    expect(svc.list(O)).toEqual([])
    await expect(svc.use(O, 'parent-main', async () => 1)).rejects.toBeInstanceOf(NotYours)
  })
})
