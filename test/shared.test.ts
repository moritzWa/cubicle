/** Shared computers: every agent sees them, one agent at a time holds a claim. */
import { test, expect, describe } from 'bun:test'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { setup, gate, tempHome } from './helpers'
import { ADMIN, callerFromToken, issueToken } from '../src/identity'
import { AdoptedProtected, AdminOnly, Busy, NotYours } from '../src/service'
import { SHARED } from '../src/ledger'

const IDLE = 15 * 60_000

/** A service on a hand-driven clock, with one adopted (so shared) computer. */
async function world(home = tempHome(), extra: Parameters<typeof setup>[1] = {}, prev?: ReturnType<typeof setup>) {
  const clock = { t: 1_765_000_000_000 }
  const w = setup(home, { now: () => clock.t, claimIdleMs: IDLE, sessionInfo: () => ({ title: null, gone: false }), ...extra }, prev?.fake)
  if (!prev) {
    w.fake.addExisting('fake:personal', 'running')
    await w.svc.adopt(ADMIN, 'fake:personal', { name: 'personal-chromium' })
  }
  return { ...w, clock, A: w.agent('agent-a'), B: w.agent('agent-b') }
}

describe('shared computers', () => {
  test('every agent sees a shared computer; the first user claims it, the second gets busy until release', async () => {
    const { svc, A, B, ledger } = await world()
    expect(svc.list(A).map((c) => [c.name, c.owner])).toEqual([['personal-chromium', SHARED]])
    expect(svc.list(B).map((c) => c.name)).toEqual(['personal-chromium'])

    expect(await svc.use(A, 'personal-chromium', (vm) => vm.sh('echo a'))).toBe('ok echo a')
    const busy = await svc.use(B, 'personal-chromium', (vm) => vm.sh('echo b')).catch((e) => e)
    expect(busy).toBeInstanceOf(Busy)
    expect(busy.message).toMatch(/personal-chromium is busy: held by agent-a since .* ~15 min/)
    await expect(svc.claim(B, 'personal-chromium')).rejects.toBeInstanceOf(Busy)
    await expect(svc.stop(B, 'personal-chromium')).rejects.toBeInstanceOf(Busy)

    expect(svc.release(B, 'personal-chromium')).toBe(false) // B cannot release A's claim
    expect(svc.release(A, 'personal-chromium')).toBe(true)
    expect((await svc.claim(B, 'personal-chromium')).claim!.holder).toBe('agent-b')
    expect(await svc.use(B, 'personal-chromium', (vm) => vm.sh('echo b'))).toBe('ok echo b')
    await expect(svc.use(A, 'personal-chromium', async () => 1)).rejects.toBeInstanceOf(Busy)
    const actions = ledger.events().map((e) => `${e.actor} ${e.action}`)
    expect(actions).toEqual(expect.arrayContaining(['agent-a claimed', 'agent-a released', 'agent-b claimed']))
  })

  test('a claim lapses after the idle time; every action renews it', async () => {
    const { svc, A, B, clock } = await world()
    await svc.use(A, 'personal-chromium', (vm) => vm.sh('one'))
    clock.t += IDLE - 1
    await expect(svc.claim(B, 'personal-chromium')).rejects.toBeInstanceOf(Busy)
    await svc.use(A, 'personal-chromium', (vm) => vm.sh('two')) // renews
    clock.t += IDLE - 1
    await expect(svc.claim(B, 'personal-chromium')).rejects.toBeInstanceOf(Busy)
    clock.t += 2
    expect((await svc.claim(B, 'personal-chromium')).claim!.holder).toBe('agent-b')
    await expect(svc.use(A, 'personal-chromium', async () => 1)).rejects.toBeInstanceOf(Busy)
  })

  test('another agent cannot claim while an action is in flight, and the holder is never interrupted', async () => {
    const { svc, A, B, fake } = await world()
    const hold = gate()
    const entered = gate()
    fake.onSh = async (_h, cmd) => {
      if (cmd === 'hold') {
        entered.open()
        await hold.p
      }
    }
    const first = svc.use(A, 'personal-chromium', (vm) => vm.sh('hold'))
    await entered.p
    await expect(svc.use(B, 'personal-chromium', (vm) => vm.sh('intrude'))).rejects.toBeInstanceOf(Busy)
    hold.open()
    expect(await first).toBe('ok hold')
    expect(fake.vms.get('fake:personal')!.log).toEqual(['hold'])
  })

  test('claim with a wait gets the computer once the holder releases, and gives up at the deadline', async () => {
    const tick = { onSleep: (_ms: number) => {} }
    const w = await world(tempHome(), {
      sleep: async (ms) => {
        tick.onSleep(ms)
      },
    })
    const { svc, A, B, clock } = w
    await svc.claim(A, 'personal-chromium')

    let sleeps = 0
    tick.onSleep = (ms) => {
      clock.t += ms
      if (++sleeps === 3) svc.release(A, 'personal-chromium')
    }
    const got = await svc.claim(B, 'personal-chromium', { waitMs: 60_000 })
    expect(got.claim!.holder).toBe('agent-b')
    expect(sleeps).toBe(3)

    tick.onSleep = (ms) => void (clock.t += ms)
    const err = await svc.claim(A, 'personal-chromium', { waitMs: 10_000 }).catch((e) => e)
    expect(err).toBeInstanceOf(Busy)
    expect(svc.claimOf(svc.resolve(B, 'personal-chromium'))!.holder).toBe('agent-b')
  })

  test('a claim survives a server restart', async () => {
    const home = tempHome()
    const first = await world(home)
    await first.svc.use(first.A, 'personal-chromium', (vm) => vm.sh('x'))
    first.ledger.close()

    const second = await world(home, {}, first)
    second.clock.t = first.clock.t + 60_000
    await expect(second.svc.claim(second.B, 'personal-chromium')).rejects.toBeInstanceOf(Busy)
    expect((await second.svc.claim(second.A, 'personal-chromium')).renewed).toBe(true)
    const json = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8'))
    expect(json.computers[0]).toMatchObject({ name: 'personal-chromium', shared: true, claim: { holder: 'agent-a' } })
  })

  test('the claim of an archived session ends; titles name the holder', async () => {
    const gone = new Set<string>()
    const { svc, A, B } = await world(tempHome(), {
      sessionInfo: (id) => ({ title: id === 'agent-a' ? 'palantir history blog' : null, gone: gone.has(id) }),
    })
    await svc.claim(A, 'personal-chromium')
    await expect(svc.claim(B, 'personal-chromium')).rejects.toThrow('held by "palantir history blog" (agent-a)')
    gone.add('agent-a')
    expect((await svc.claim(B, 'personal-chromium')).claim!.holder).toBe('agent-b')
  })

  test('agents cannot erase a shared computer or share their own; admin share keeps a current user holding it', async () => {
    const { svc, A, B, fake, agent } = await world()
    const c = svc.resolve(A, 'personal-chromium')
    await svc.claim(A, 'personal-chromium')
    await expect(svc.erase(A, c.id, c.id, { forceAdopted: true })).rejects.toBeInstanceOf(AdoptedProtected)
    expect(fake.vms.has('fake:personal')).toBe(true)

    const own = await svc.create(B, 'b-own')
    expect(() => svc.share(B, own.id)).toThrow(AdminOnly)

    // Migration: a computer that one agent owns becomes shared without interrupting that agent.
    const C = agent('agent-c')
    const cc = await svc.create(C, 'was-c-own')
    svc.share(ADMIN, cc.id, { holder: 'agent-c' })
    expect(await svc.use(C, 'was-c-own', (vm) => vm.sh('still mine'))).toBe('ok still mine')
    await expect(svc.use(B, 'was-c-own', async () => 1)).rejects.toBeInstanceOf(Busy)
  })
})

describe('private computers stay private next to shared ones', () => {
  test('an agent\'s own computers are invisible to others, and name-less calls only pick own computers', async () => {
    const { svc, A, B } = await world()
    await expect(svc.use(A, undefined, async () => 1)).rejects.toThrow(/no computer of your own yet.*Shared computers \(use by name\): personal-chromium/)
    const a = await svc.create(A, 'a-main')
    expect(svc.list(B).map((c) => c.name)).toEqual(['personal-chromium'])
    expect(svc.list(A).map((c) => c.name).sort()).toEqual(['a-main', 'personal-chromium'])
    for (const ref of [a.id, 'a-main']) {
      await expect(svc.use(B, ref, async () => 1)).rejects.toBeInstanceOf(NotYours)
      await expect(svc.claim(B, ref)).rejects.toBeInstanceOf(NotYours)
    }
    expect(await svc.use(A, undefined, (vm) => vm.sh('own'))).toBe('ok own') // never the shared one by default
    expect(svc.claimOf(svc.resolve(A, 'personal-chromium'))).toBeNull()
    expect((await svc.claim(A, 'a-main')).claim).toBeNull()
  })

  test('a subagent holds its parent\'s claim; an unrelated session gets busy', async () => {
    const { svc, ledger } = await world()
    const dbPath = join(tempHome(), 'opencode.db')
    const oc = new Database(dbPath)
    oc.run('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT)')
    for (const [id, parent] of <[string, string | null][]>[['ses_root', null], ['ses_child', 'ses_root'], ['ses_other', null]])
      oc.run('INSERT INTO session_v2 VALUES (?, ?)', [id, parent])
    oc.close()
    const env = (id: string) => ({ OPENCODE_SESSION_ID: id, CUBICLE_OPENCODE_DB: dbPath })
    const P = callerFromToken(ledger, issueToken(ledger, { env: env('ses_root') }).token, {})
    const C = callerFromToken(ledger, issueToken(ledger, { env: env('ses_child') }).token, {})
    const O = callerFromToken(ledger, issueToken(ledger, { env: env('ses_other') }).token, {})

    await svc.claim(P, 'personal-chromium')
    expect(await svc.use(C, 'personal-chromium', (vm) => vm.sh('child'))).toBe('ok child')
    await expect(svc.use(O, 'personal-chromium', async () => 1)).rejects.toBeInstanceOf(Busy)
    expect(svc.release(C, 'personal-chromium')).toBe(true)
    expect((await svc.claim(O, 'personal-chromium')).claim!.holder).toBe('opencode:ses_other')
  })
})
