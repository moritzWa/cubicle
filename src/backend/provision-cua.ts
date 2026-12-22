/**
 * Turn a fresh Cua Linux VM (ghcr.io/trycua/linux, Ubuntu 24.04, user cua,
 * display :1) into a Cubicle computer. Idempotent.
 */
import type { Transport } from './types'

const VMAGENT = `${import.meta.dir}/../../vmagent`
export const LAUNCHER = '/usr/local/bin/cubicle-browser'

const launcherVersion = async () =>
  (await Bun.file(`${VMAGENT}/cubicle-browser`).text()).match(/^VERSION=(\S+)/m)?.[1] ?? '0'

/** Copy the launcher and accessibility helper in when they are missing or stale. Fast; runs on connect. */
export async function installAgents(t: Transport) {
  const want = await launcherVersion()
  const have = (await t.sh(`${LAUNCHER} version 2>/dev/null || echo none`)).trim()
  if (have !== want) {
    await t.writeFile('/tmp/cubicle-browser', await Bun.file(`${VMAGENT}/cubicle-browser`).text())
    await t.sh(`sudo install -m 0755 /tmp/cubicle-browser ${LAUNCHER} && rm -f /tmp/cubicle-browser`)
  }
  await t.writeFile(`${t.home}/accessibility.py`, await Bun.file(`${VMAGENT}/accessibility.py`).text())
}

/**
 * Full setup, once per new computer. Returns the pinned Chromium version.
 * Pinning: apt-mark hold stops upgrades, and the launcher refuses to open a
 * profile if the binary no longer matches /etc/cubicle/chromium-version.
 */
export async function provisionCua(t: Transport): Promise<string> {
  await installAgents(t)
  const version = (await t.sh(`/usr/bin/chromium --version | awk '{print $2}'`)).trim()
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) throw new Error(`could not read the Chromium version: ${version}`)
  const policy = JSON.stringify({
    // "Continue where you left off". Chromium writes session cookies (no Expires/Max-Age) to the profile only
    // when this is set, and deletes them at the next start otherwise. Without it a saved identity loses them.
    RestoreOnStartup: 1,
    PasswordManagerEnabled: false,
    AutofillAddressEnabled: false,
    AutofillCreditCardEnabled: false,
    PromotionalTabsEnabled: false,
    DefaultBrowserSettingEnabled: false,
    BrowserSignin: 0,
  })
  await t.writeFile('/tmp/cubicle-policy.json', policy)
  const out = await t.sh(
    [
      'set -e',
      'sudo apt-mark hold chromium chromium-common >/dev/null',
      'sudo mkdir -p /etc/cubicle /etc/chromium/policies/managed',
      `echo ${version} | sudo tee /etc/cubicle/chromium-version >/dev/null`,
      'sudo install -m 0644 /tmp/cubicle-policy.json /etc/chromium/policies/managed/cubicle.json && rm -f /tmp/cubicle-policy.json',
      // The screensaver blanks the screen and looks like a dead desktop.
      'sudo rm -f /etc/xdg/autostart/xscreensaver.desktop /etc/xdg/autostart/xfce4-screensaver.desktop',
      'pkill -x xscreensaver || true',
      'DISPLAY=:1 xset s off -dpms s noblank || true',
      'mkdir -p ~/.cubicle/profiles',
      'echo PROVISIONED',
    ].join('\n'),
    120_000,
  )
  if (!out.includes('PROVISIONED')) throw new Error(`provisioning failed: ${out.slice(-400)}`)
  return version
}
