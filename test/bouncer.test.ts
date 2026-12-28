/**
 * Boots are admitted by agent-bouncer. Runs against a fake `cua` and a fake
 * `agent-bouncer` that record their calls, so no VM and no real queue is touched.
 */
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LumeBackend } from '../src/backend/lume'
import { CuaBackend } from '../src/backend/cua'
import { admitArgv, gbOf } from '../src/bouncer'
import { FakeBackend } from '../src/backend/fake'
import { Lifecycle } from '../src/lifecycle'
import { ADMIN } from '../src/identity'
import { setup } from './helpers'

describe('gbOf', () => {
  test('reads Cua-style sizes', () => {
    expect(gbOf('3GB')).toBe(3)
    expect(gbOf('512mb')).toBe(0.5)
    expect(gbOf('2048')).toBe(2)
    expect(gbOf('lots')).toBeNull()
  })
})

describe('the sweep lowers the priority of running VMs', () => {
  test('a VM booted outside Cubicle still gets it, and a stopped one is left alone', async () => {
    const yielded: string[] = []
    class Fake extends FakeBackend {
      yieldCpu(handle: string) {
        yielded.push(handle)
      }
    }
    const env = setup(undefined, {}, new Fake())
    const run = await env.svc.create(env.agent('a'), 'up')
    const off = await env.svc.create(env.agent('b'), 'down')
    await env.svc.stop(ADMIN, off.id, {})
    const signals = { wakes: () => [], paused: () => false }
    await new Lifecycle(env.svc, { signals, nightlyWindow: [0, 0] } as any).sweep()
    expect(yielded).toEqual([run.cua_id!])
  })
})

describe('boots go through agent-bouncer', () => {
  let root: string
  let bouncerLog: string
  let cuaLog: string
  const saved: Record<string, string | undefined> = {}
  const ENV = ['CUBICLE_CUA_BIN', 'CUBICLE_CUA_STATE_DIR', 'CUBICLE_LUME_HOME', 'CUBICLE_BOUNCER', 'CUBICLE_BOUNCER_BIN', 'CUBICLE_VM_NICE']

  const script = (lines: string[]) => lines.join('\n') + '\n'
  const exe = (path: string, body: string) => {
    writeFileSync(path, body)
    chmodSync(path, 0o755)
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cubicle-bouncer-'))
    for (const k of ENV) saved[k] = process.env[k]
    const state = join(root, 'sandboxes')
    const lume = join(root, 'lume')
    mkdirSync(state)
    mkdirSync(join(lume, 'office'), { recursive: true })
    writeFileSync(join(lume, 'office', 'config.json'), JSON.stringify({ memorySize: 6 * 2 ** 30 }))
    const rec = { name: 'office', runtime_type: 'lume', host: '127.0.0.1', api_port: 3211, env_token: 'T', created_at: '2026-11-04T01:49:27Z' }
    writeFileSync(join(state, 'office.json'), JSON.stringify(rec))
    writeFileSync(join(state, 'cubicle-box.json'), JSON.stringify({ ...rec, name: 'cubicle-box', runtime_type: 'qemu' }))
    bouncerLog = join(root, 'bouncer.log')
    cuaLog = join(root, 'cua.log')
    exe(
      join(root, 'cua'),
      script([
        '#!/bin/bash',
        `echo "$*" >> ${JSON.stringify(cuaLog)}`,
        'case "$*" in',
        '  *"spaces start"*) echo "{}" ;;',
        '  *"echo up"*) echo up ;;',
        '  *"sandbox exec"*) echo ok ;;',
        '  *) echo "{}" ;;',
        'esac',
      ]),
    )
    // Records its arguments, then runs the command after `--` like the real one.
    exe(
      join(root, 'agent-bouncer'),
      script([
        '#!/bin/bash',
        `echo "$*" >> ${JSON.stringify(bouncerLog)}`,
        'while [ "$1" != "--" ]; do shift; done; shift',
        'exec "$@"',
      ]),
    )
    process.env.CUBICLE_CUA_BIN = join(root, 'cua')
    process.env.CUBICLE_CUA_STATE_DIR = state
    process.env.CUBICLE_LUME_HOME = lume
    process.env.CUBICLE_BOUNCER_BIN = join(root, 'agent-bouncer')
    process.env.CUBICLE_VM_NICE = '0'
    delete process.env.CUBICLE_BOUNCER
  })

  afterAll(() => {
    for (const k of ENV) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))
    rmSync(root, { recursive: true, force: true })
  })

  const bouncerCalls = () => (existsSync(bouncerLog) ? readFileSync(bouncerLog, 'utf8').trim().split('\n') : [])

  test('a macOS VM start is admitted with its own RAM, then runs', async () => {
    await new LumeBackend().start('local:office')
    const [call] = bouncerCalls()
    expect(call).toContain('run --wait --max-wait 7200')
    expect(call).toContain('--no-reap')
    expect(call).toContain('--label cubicle boot office')
    expect(call).toContain('--expect-ram 6144mb')
    expect(call).toContain('spaces start local:office')
    expect(readFileSync(cuaLog, 'utf8')).toContain('spaces start local:office')
  })

  test('a Linux VM start is admitted with the configured VM memory', async () => {
    rmSync(bouncerLog, { force: true })
    await new CuaBackend().start('cubicle-box')
    expect(bouncerCalls()[0]).toContain('--expect-ram 3072mb')
    expect(bouncerCalls()[0]).toContain('--label cubicle boot cubicle-box')
  })

  test('CUBICLE_BOUNCER=off starts the VM directly', async () => {
    rmSync(bouncerLog, { force: true })
    process.env.CUBICLE_BOUNCER = 'off'
    try {
      await new LumeBackend().start('local:office')
    } finally {
      delete process.env.CUBICLE_BOUNCER
    }
    expect(bouncerCalls()).toEqual([])
  })

  test('without the bouncer installed the command is unchanged', () => {
    process.env.CUBICLE_BOUNCER_BIN = join(root, 'nope')
    try {
      expect(admitArgv(['cua', 'x'], { label: 'l', ramGb: 1, cores: 1, secs: 1 })).toEqual(['cua', 'x'])
    } finally {
      process.env.CUBICLE_BOUNCER_BIN = join(root, 'agent-bouncer')
    }
  })
})
