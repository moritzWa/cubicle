/** Start the right browser for a computer: always a named, persistent profile. */
import type { Vm } from './vm'
import type { Computer } from './ledger'
import { chromeOnBus } from './accessibility'
import { launchChrome } from './provision'
import { chromeEgressFlags, chromeNeedsRestart, egressMode, ensureEgress, writeEgressPolicy } from './egress'

export const DEFAULT_PROFILE = 'default'
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,62}$/

export function checkProfileName(name: string) {
  if (!PROFILE.test(name)) throw new Error(`bad profile name "${name}": lowercase letters, digits, - and _`)
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'"

/** Never invent a fresh default beside a known signed-in profile. */
export function chooseProfile(c: Computer, saved = ''): string {
  if (saved) {
    checkProfileName(saved)
    return saved
  }
  const known = c.profiles.filter((p) => p.last_verified_login || p.sites.length || p.accounts.length)
  const candidates = known.length ? known : c.profiles
  if (candidates.length === 1) return candidates[0]!.name
  if (candidates.length > 1) throw new Error(`Choose a saved browser profile with computer_browser: ${candidates.map((p) => p.name).join(', ')}. No new profile was opened.`)
  return DEFAULT_PROFILE
}

/** Returns the profile's path inside the computer. */
export async function ensureBrowser(vm: Vm, c: Computer, profile?: string, url?: string, deps: { ensureEgress?: typeof ensureEgress } = {}): Promise<string> {
  profile ??= chooseProfile(c, c.backend === 'e2b' ? '' : (await vm.x('cubicle-browser selected')).trim())
  checkProfileName(profile)
  if (c.backend === 'e2b') {
    const mode = egressMode(c)
    if (mode === 'mac') await (deps.ensureEgress ?? ensureEgress)(vm, c)
    await writeEgressPolicy(vm, mode)
    const main = (await vm.sh("p=$(pgrep -o -x chrome) && tr '\\0' ' ' < /proc/$p/cmdline")).trim()
    // Never keep browsing on a Chromium started for the other mode (e.g. without the proxy).
    if (main && chromeNeedsRestart(main, mode)) await vm.sh('pkill -x chrome; for i in $(seq 1 20); do pgrep -x chrome >/dev/null || break; sleep 0.5; done; pkill -9 -x chrome; true', 30_000)
    await launchChrome(vm, url ?? 'about:blank', chromeEgressFlags(mode))
    vm.browserProfile = profile
    return '/home/user/.config/google-chrome'
  }
  const path = c.profiles.find((p) => p.name === profile)?.path ?? `${vm.home}/.cubicle/profiles/${profile}`
  const registered = await vm.x(`cubicle-browser register ${profile} ${quote(path)}`)
  if (registered.trim() !== 'registered') throw new Error(`browser profile path refused: ${registered.slice(-300)}`)
  const out = await vm.x(`cubicle-browser start ${profile}${url ? ' ' + quote(url) : ''}`, 60_000)
  if (!/^(started|running) /m.test(out)) throw new Error(`browser did not start: ${out.slice(-300)}`)
  vm.browserPid = Number(out.match(/^(?:started|running) \S+ (\d+)/m)?.[1])
  vm.browserProfile = profile
  for (let i = 0; i < 20; i++) {
    if (await chromeOnBus(vm)) break
    await Bun.sleep(500)
  }
  return path
}

/** Close a profile's browser cleanly so cookies and local storage reach the disk. */
export const stopBrowser = (vm: Vm, profile: string) => vm.x(`cubicle-browser stop ${profile}`, 30_000)
