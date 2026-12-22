/**
 * Real run of the direct macOS backend against ONE named, existing Lume VM.
 *
 *   CUBICLE_REAL_LUME=1 CUBICLE_REAL_LUME_VM=<name> bun test test/lume-direct.real.test.ts --timeout 1800000
 *
 * Use a throwaway Mac VM (a clone made with lume clone), never a shared one
 * another session is using. The guest needs: Remote Login on, user lume
 * (password lume, or CUBICLE_LUME_SSH_KEY), and Cua Driver installed with
 * Accessibility and Screen Recording granted (docs/macos.md, "Guest setup").
 *
 * It boots the VM if it is stopped (resuming a saved state), checks the shell,
 * the Cua Driver screenshot, the clipboard round trip, the VNC endpoint
 * (an RFB handshake with the password Lume made), then puts the VM back the
 * way it found it: stopped stays stopped (suspended when lume serve runs it).
 * Nothing is typed or clicked on the desktop. Not run by the normal test suite.
 */
import { test, expect, describe } from 'bun:test'
import { connect } from 'node:net'
import { LumeDirectBackend, lumeUid } from '../src/backend/lume-direct'
import { parseVncUrl } from '../src/backend/viewer'
import { lumeDirectHome } from '../src/backend/lume-direct'
import { join } from 'node:path'

const NAME = process.env.CUBICLE_REAL_LUME_VM ?? ''
const on = process.env.CUBICLE_REAL_LUME === '1' && NAME !== ''

function rfbBanner(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, host)
    const t = setTimeout(() => (s.destroy(), reject(new Error('no RFB banner in 10s'))), 10_000)
    s.once('data', (d) => (clearTimeout(t), s.destroy(), resolve(d.toString('latin1').slice(0, 12))))
    s.once('error', (e) => (clearTimeout(t), reject(e)))
  })
}

describe.skipIf(!on)('lume-direct on a real VM', () => {
  const b = new LumeDirectBackend()
  const adopted = { adopted: true }
  let wasRunning = false

  test('status and identity come from Lume and the bundle', async () => {
    const st = await b.status(NAME)
    expect(['running', 'stopped']).toContain(st.status)
    expect((st as any).uid).toBe(lumeUid(join(lumeDirectHome(), NAME)))
    wasRunning = st.status === 'running'
  })

  test('boots (or is already up) and answers over ssh', async () => {
    await b.start(NAME)
    const t = await b.connect(NAME)
    expect(await t.sh('sw_vers -productName')).toContain('macOS')
    expect(t.home).toMatch(/^\/Users\//)
  }, 1_800_000)

  test('the guest has Cua Driver with both permissions, and a screenshot is a PNG', async () => {
    const t = await b.connect(NAME)
    const d = await t.driverStatus()
    expect(d, d.detail).toMatchObject({ installed: true, accessibility: true, screenRecording: true })
    const png = await t.screenshot()
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  })

  test('the guest clipboard round-trips through pbcopy/pbpaste over ssh', async () => {
    const t = await b.connect(NAME)
    await t.setClipboard('cubicle clip \u00e9 @ test')
    expect(await t.getClipboard()).toBe('cubicle clip \u00e9 @ test')
  })

  test('Lume reports a VNC endpoint that speaks RFB', async () => {
    const out = await Bun.spawn([process.env.CUBICLE_LUME_BIN ?? 'lume', 'get', NAME, '--format', 'json'], { stdout: 'pipe' }).stdout
    const text = await new Response(out).text()
    const vm = JSON.parse(text.slice(text.search(/^\s*[[{]/m)))[0]
    const target = parseVncUrl(vm.vncUrl)
    expect(target).not.toBeNull()
    expect(await rfbBanner(target!.host, target!.port)).toMatch(/^RFB 00\d\.00\d/)
  })

  test('puts the VM back as it was', async () => {
    if (wasRunning) return
    await b.suspend(NAME, adopted)
    expect((await b.status(NAME)).status).toBe('stopped')
  }, 600_000)
})
