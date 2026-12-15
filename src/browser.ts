/** Start the right browser for a computer: always a named, persistent profile. */
import type { Vm } from './vm'
import type { Computer } from './ledger'
import { chromeOnBus } from './accessibility'
import { launchChrome } from './provision'

export const DEFAULT_PROFILE = 'default'
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,62}$/

export function checkProfileName(name: string) {
  if (!PROFILE.test(name)) throw new Error(`bad profile name "${name}": lowercase letters, digits, - and _`)
}

/** Returns the profile's path inside the computer. */
export async function ensureBrowser(vm: Vm, c: Computer, profile = DEFAULT_PROFILE, url?: string): Promise<string> {
  checkProfileName(profile)
  if (c.backend === 'e2b') {
    await launchChrome(vm, url ?? 'about:blank')
    return '/home/user/.config/google-chrome'
  }
  const out = await vm.x(`cubicle-browser start ${profile}${url ? ' ' + JSON.stringify(url) : ''}`, 60_000)
  if (!/^(started|running) /m.test(out)) throw new Error(`browser did not start: ${out.slice(-300)}`)
  for (let i = 0; i < 20; i++) {
    if (await chromeOnBus(vm)) break
    await Bun.sleep(500)
  }
  return `${vm.home}/.cubicle/profiles/${profile}`
}

/** Close a profile's browser cleanly so cookies and local storage reach the disk. */
export const stopBrowser = (vm: Vm, profile: string) => vm.x(`cubicle-browser stop ${profile}`, 30_000)
