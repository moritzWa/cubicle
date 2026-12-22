// @ts-nocheck: the page.evaluate callbacks run in the browser
/**
 * Drive the takeover viewer with a real browser (Playwright's headless Chromium, not a repo
 * dependency: pass its module path and executable in CUBICLE_PLAYWRIGHT_CORE / CUBICLE_BROWSER_EXE)
 * against a real guest desktop, and report what worked: keyboard, @ through three input paths,
 * clipboard both ways, resize, reload and dropped-connection reconnect.
 */
import type { QemuTransport } from '../src/backend/qemu'

export type ViewerFacts = {
  status: string | null
  canvas: [number, number]
  typed: string
  typedViaText: string
  guestClipboardFromPanel: string
  hostPanelFromGuest: string
  sshClipboard: string
  resized: { guest: string; canvas: [number, number] }
  afterReload: [number, number]
  reconnected: { tunnelBefore: string; tunnelAfter: string; typed: string }
}

export async function driveViewer(t: QemuTransport, url: string): Promise<ViewerFacts> {
  const { chromium } = await import(process.env.CUBICLE_PLAYWRIGHT_CORE!)
  const browser = await chromium.launch({ executablePath: process.env.CUBICLE_BROWSER_EXE, headless: true })
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true, permissions: ['clipboard-read', 'clipboard-write'] })
    const page = await ctx.newPage()
    const g = (c: string) => t.sh(`export DISPLAY=:1; ${c}`, 30_000)
    const size = () => page.evaluate(() => { const c = document.querySelector('canvas') as HTMLCanvasElement; return [c.width, c.height] as [number, number] })
    const waitCanvas = () => page.waitForFunction(() => ((document.querySelector('canvas') as HTMLCanvasElement | null)?.width ?? 0) > 100, null, { timeout: 30_000 })
    await page.goto(url)
    await waitCanvas()
    await Bun.sleep(1500)
    const f: Partial<ViewerFacts> = {}
    f.status = await page.evaluate(() => document.querySelector('#noVNC_status')?.textContent ?? null)
    f.canvas = await size()

    // the xterm records every character it receives in a file
    await g(`rm -f /tmp/typed.txt; (setsid xterm -geometry 60x10+40+300 -e 'cat > /tmp/typed.txt' >/dev/null 2>&1 &); sleep 1.5`)
    await page.mouse.click(150, 380)
    await Bun.sleep(300)
    await page.keyboard.type('A1@') // browser layout, key chord for @
    const cdp = await ctx.newCDPSession(page)
    // ADNW-like: the browser reports the character @ on a physical key that is not Digit2, no shift
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '@', code: 'KeyV', text: '@', windowsVirtualKeyCode: 0 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '@', code: 'KeyV' })
    await page.keyboard.press('Enter')
    await Bun.sleep(500)
    f.typed = await g('cat /tmp/typed.txt')
    // text input: noVNC's keyboard box gets the character from the browser (IME or mobile keyboard), no key chord
    await page.evaluate(() => (document.querySelector('#noVNC_keyboard_button') as HTMLElement).click())
    await Bun.sleep(300)
    await cdp.send('Input.insertText', { text: '@€ü' })
    await page.keyboard.press('Enter')
    await Bun.sleep(500)
    f.typedViaText = (await g('cat /tmp/typed.txt')).split('\n').slice(1).join('\n')

    // clipboard, browser to guest, through noVNC's clipboard panel
    await page.evaluate(() => (document.querySelector('#noVNC_clipboard_button') as HTMLElement).click())
    await page.fill('#noVNC_clipboard_text', 'from-host \u00e4@')
    await page.dispatchEvent('#noVNC_clipboard_text', 'change')
    await Bun.sleep(800)
    f.guestClipboardFromPanel = await t.getClipboard()
    // clipboard, guest to browser panel
    await t.setClipboard('from-guest-@\u00fc')
    await Bun.sleep(1200)
    f.hostPanelFromGuest = await page.inputValue('#noVNC_clipboard_text')
    // SSH clipboard action (the fallback for anything noVNC's panel does not cover)
    await t.setClipboard('via-ssh-\u00e9')
    f.sshClipboard = await t.getClipboard()

    await page.setViewportSize({ width: 1000, height: 700 })
    await Bun.sleep(1500)
    f.resized = { guest: await g('xdpyinfo | grep dimensions'), canvas: await size() }
    await page.reload()
    await waitCanvas()
    await Bun.sleep(1500)
    f.afterReload = await size()

    const pids = async () => (await Bun.$`pgrep -f 'ssh.* -W 127.0.0.1:5901'`.nothrow().text()).trim()
    const tunnelBefore = await pids()
    await Bun.$`pkill -f 'ssh.* -W 127.0.0.1:5901'`.nothrow()
    await Bun.sleep(4000)
    const tunnelAfter = await pids()
    await page.mouse.click(150, 380)
    await page.keyboard.type('after-reconnect')
    await page.keyboard.press('Enter')
    await Bun.sleep(600)
    f.reconnected = { tunnelBefore, tunnelAfter, typed: await g('cat /tmp/typed.txt') }
    await g('pkill xterm || true')
    return f as ViewerFacts
  } finally {
    await browser.close()
  }
}