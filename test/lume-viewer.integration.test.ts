/** Explicit real acceptance: Chromium in a disposable Linux VM drives the Mac's actual noVNC viewer. */
import { test, expect } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { LumeDirectBackend } from '../src/backend/lume-direct'
import { QemuBackend, readRecord, vmDirOf } from '../src/backend/qemu'
import { closeAllViewers } from '../src/backend/qemu-viewer'
import { setVncViewer, novncViewer } from '../src/backend/viewer'
import { Ledger } from '../src/ledger'
import { sessionFromEnv } from '../src/identity'
import { out } from '../src/profiles'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const vm = process.env.CUBICLE_REAL_LUME_VM ?? ''
const enabled = process.env.CUBICLE_REAL_LUME_VIEWER === '1' && !!vm

test.skipIf(!enabled)('real Mac noVNC renders and types through guest Chromium; original daemon is restored', async () => {
  const ledger = new Ledger()
  try {
    const c = ledger.computers().find(c => c.name === vm && c.owner === 'shared' && c.adopted)
    const claim = c && ledger.claimOf(c.id)
    if (!claim || claim.holder !== sessionFromEnv()?.id || claim.expires_at <= Date.now()) throw new Error('exclusively claim the Mac before this test')
  } finally { ledger.close() }
  const mac = await new LumeDirectBackend().connect(vm)
  const linux = new QemuBackend()
  const suffix = randomBytes(4).toString('hex')
  const name = `cubicle-test-mac-viewer-${suffix}`
  const file = `/tmp/cubicle-vnc-${suffix}.txt`
  let helper = false, paused = false, ownDocumentClosed = false
  let forward: Bun.Subprocess | undefined, chrome: Bun.Subprocess | undefined
  let ws: WebSocket | undefined
  let grant: Awaited<ReturnType<typeof mac.viewer>> | undefined
  let mcp: Client | undefined
  let ownWindow: any
  try {
    // The old service's virtual display can leave Lume's physical framebuffer on its boot image.
    // Hold the exclusive claim and restore this service even if a viewer assertion fails.
    const legacyLoaded = await out(mac, 'if launchctl print gui/$(id -u)/com.trycua.spacesd >/dev/null 2>&1; then printf loaded; fi')
    if (legacyLoaded === 'loaded') {
      await out(mac, 'launchctl bootout gui/$(id -u)/com.trycua.spacesd')
      paused = true
    }
    await mac.writeFile(file, '')
    await out(mac, `open -a TextEdit ${file}`)
    for (let i = 0; i < 40; i++) {
      const j = JSON.parse(await mac.tool('list_windows', { app: 'TextEdit', session: 'cubicle-vnc-test' }))
      ownWindow = j.windows?.find((w: any) => w.title === file.split('/').at(-1))
      if (ownWindow) break
      await Bun.sleep(250)
    }
    if (!ownWindow) throw new Error('own fixture document did not open')
    helper = true
    await linux.create(name)
    const guest = await linux.connect(name)
    setVncViewer(novncViewer)
    let url: string
    if (process.env.CUBICLE_AGENT_TOKEN) {
      mcp = new Client({ name: 'cubicle-real-mac-viewer', version: '1' })
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, '../bin/mcp.ts')],
        env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        stderr: 'inherit',
      }))
      const result = await mcp.callTool({ name: 'computer_takeover', arguments: {
        agent_token: process.env.CUBICLE_AGENT_TOKEN, computer: vm, reason: 'exclusive real viewer acceptance', minutes: 3,
      } })
      if (result.isError) throw new Error(JSON.stringify(result.content))
      const text = (result.content as any[]).filter(c => c.type === 'text').map(c => c.text).join('\n')
      const match = text.match(/open (https?:\/\/\S+)/)
      if (!match) throw new Error('MCP takeover did not return a viewer URL')
      url = match[1]!
    } else {
      grant = await mac.viewer({ ttlMs: 180_000 })
      url = grant.url
    }
    const viewer = new URL(url)
    const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const cdpPort = listener.port
    listener.stop(true)
    const dir = vmDirOf(name), rec = readRecord(name)!
    forward = Bun.spawn([
      '/usr/bin/ssh', '-F', '/dev/null', '-i', join(dir, 'id_ed25519'),
      '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${join(dir, 'known_hosts')}`, '-o', `HostKeyAlias=${name}`,
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10', '-p', String(rec.ssh_port),
      '-N', '-L', `127.0.0.1:${cdpPort}:127.0.0.1:9223`, '-R', `127.0.0.1:${viewer.port}:127.0.0.1:${viewer.port}`, 'cua@127.0.0.1',
    ], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    chrome = guest.spawn!('exec chromium --headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu --user-data-dir=/tmp/cubicle-vnc-browser --remote-debugging-port=9223 --window-size=1280,1000 about:blank')
    let target: any
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(viewer.href)}`, { method: 'PUT', signal: AbortSignal.timeout(1000) })
        if (r.ok) { target = await r.json(); break }
      } catch {}
      await Bun.sleep(250)
    }
    if (!target) throw new Error('guest CDP did not start')
    const socketUrl = new URL(target.webSocketDebuggerUrl)
    socketUrl.port = String(cdpPort)
    ws = new WebSocket(socketUrl.href)
    let next = 0
    const waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
    ws.addEventListener('message', e => {
      const j = JSON.parse(String(e.data)), p = waiting.get(j.id)
      if (!p) return
      waiting.delete(j.id); clearTimeout(p.timer)
      j.error ? p.reject(new Error(JSON.stringify(j.error))) : p.resolve(j.result)
    })
    await new Promise<void>((resolve, reject) => { ws!.addEventListener('open', () => resolve(), { once: true }); ws!.addEventListener('error', () => reject(new Error('CDP websocket failed')), { once: true }) })
    const send = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
      const id = ++next
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`CDP ${method} timed out`)) }, 15_000)
      waiting.set(id, { resolve, reject, timer }); ws!.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async (expression: string) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value
    let state: any
    for (let i = 0; i < 100; i++) {
      state = await evaluate(`({connected:document.documentElement.classList.contains('noVNC_connected'),status:document.getElementById('noVNC_status')?.textContent,canvas:(()=>{const c=document.querySelector('canvas');if(!c)return null;const r=c.getBoundingClientRect();return {width:c.width,height:c.height,x:r.x,y:r.y,w:r.width,h:r.height}})()})`)
      if (state.connected && state.canvas?.width >= 800) break
      await Bun.sleep(250)
    }
    const png = await send('Page.captureScreenshot', { format: 'png' })
    if (process.env.CUBICLE_REAL_LUME_ARTIFACT) writeFileSync(process.env.CUBICLE_REAL_LUME_ARTIFACT, Buffer.from(png.data, 'base64'))
    if (!state?.connected) console.log(await evaluate(`({title:document.title,origin:location.origin,text:document.body?.innerText.slice(0,1200)})`))
    expect(Boolean(state?.connected), String(state?.status ?? '')).toBe(true)
    const nativePng = Buffer.from(await mac.screenshot())
    expect(state.canvas.width).toBe(nativePng.readUInt32BE(16))
    expect(state.canvas.height).toBe(nativePng.readUInt32BE(20))
    const c = state.canvas
    const point = { x: c.x + (ownWindow.bounds.x + 100) * c.w / c.width, y: c.y + (ownWindow.bounds.y + 100) * c.h / c.height }
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
    for (const key of 'cubicle-vnc-proof') {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key })
    }
    const ownState = JSON.parse(await mac.tool('get_window_state', { pid: ownWindow.pid, window_id: ownWindow.window_id, include_screenshot: false, query: 'AXTextArea', session: 'cubicle-vnc-test' }))
    expect(ownState.tree_markdown).toContain('cubicle-vnc-proof')
    await mac.key('cmd+s')
    let saved = ''
    for (let i = 0; i < 20 && saved !== 'cubicle-vnc-proof'; i++) {
      await Bun.sleep(250)
      saved = new TextDecoder().decode(await mac.readFile(file))
    }
    expect(saved).toBe('cubicle-vnc-proof')
    await mac.key('cmd+w'); ownDocumentClosed = true
    await send('Browser.close').catch(() => {})
    console.log('guest Chromium connected to real Mac noVNC; framebuffer and pointer/keyboard file proof passed')
  } finally {
    try {
      ws?.close(); grant?.revoke(); closeAllViewers()
      if (mcp) {
        try {
          await mcp.callTool({ name: 'computer_takeover_end', arguments: { agent_token: process.env.CUBICLE_AGENT_TOKEN, computer: vm } })
        } finally { await mcp.close() }
      }
      chrome?.kill('SIGTERM'); if (chrome) await chrome.exited
      forward?.kill('SIGTERM'); if (forward) await forward.exited
      if (helper) await linux.destroy(name)
      if (ownDocumentClosed) await mac.sh(`rm -f ${file}`)
    } finally {
      if (paused) await out(mac, 'launchctl bootstrap gui/$(id -u) /Library/LaunchAgents/com.trycua.spacesd.plist; launchctl kickstart gui/$(id -u)/com.trycua.spacesd')
    }
  }
}, 900_000)
