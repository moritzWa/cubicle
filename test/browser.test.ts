import { test, expect } from 'bun:test'
import { chooseProfile, ensureBrowser } from '../src/browser'
import type { Computer, Profile } from '../src/ledger'
import { Vm } from '../src/vm'

const p = (name: string, extra: Partial<Profile> = {}): Profile => ({ name, path: `/home/cua/.cubicle/profiles/${name}`, sites: [], accounts: [], last_verified_login: null, ...extra })
const c = (profiles: Profile[]) => ({ backend: 'cua-qemu', profiles }) as Computer

test('reuse the single labeled profile rather than a stray default', () => {
  expect(chooseProfile(c([p('personal', { sites: ['Meta Ads'] }), p('default')]))).toBe('personal')
  expect(chooseProfile(c([]))).toBe('default')
  expect(chooseProfile(c([p('only')]))).toBe('only')
  expect(chooseProfile(c([p('personal'), p('work')]), 'work')).toBe('work')
  expect(() => chooseProfile(c([p('personal'), p('work')]))).toThrow('Choose a saved browser profile')
  expect(() => chooseProfile(c([]), '../bad')).toThrow('bad profile name')
})

test('recorded adopted path, durable selection, quoted URL and PID binding', async () => {
  const commands: string[] = []
  const vm = new Vm({ home: '/home/cua', display: ':1', sh: async (cmd: string) => {
    commands.push(cmd)
    if (cmd.endsWith(' selected')) return 'personal'
    if (cmd.includes(' register ')) return 'registered'
    if (cmd.includes(' start ')) return 'running personal 123'
    return '{"chrome":true}'
  } } as any)
  const computer = c([p('personal', { path: '/home/cua/chromium-personal' })])
  expect(await ensureBrowser(vm, computer, undefined, 'https://example.test/$(not-a-command)')).toBe('/home/cua/chromium-personal')
  expect(commands[1]).toContain("register personal '/home/cua/chromium-personal'")
  expect(commands[2]).toContain("'https://example.test/$(not-a-command)'")
  expect(commands[3]).toContain('CUBICLE_BROWSER_PID=123')
  expect(vm.browserPid).toBe(123)
  expect(vm.browserProfile).toBe('personal')
})

test('conflicting existing path is refused before launching anything', async () => {
  const commands: string[] = []
  const vm = new Vm({ home: '/home/cua', display: ':1', sh: async (cmd: string) => { commands.push(cmd); return 'profile already points elsewhere' } } as any)
  await expect(ensureBrowser(vm, c([]), 'personal')).rejects.toThrow('profile path refused')
  expect(commands).toHaveLength(1)
  expect(commands[0]).not.toContain(' start ')
})

test('legacy E2B also records the selected profile for MCP metadata', async () => {
  const vm = new Vm({ home: '/home/user', sh: async () => '' } as any)
  expect(await ensureBrowser(vm, { ...c([]), backend: 'e2b', egress: 'direct' }, 'default')).toBe('/home/user/.config/google-chrome')
  expect(vm.browserProfile).toBe('default')
})
