#!/usr/bin/env bun
/**
 * ssh ProxyCommand: pipe stdin/stdout through a WebSocket. The Mac dials out to
 * the cloud computer's egress bridge with this; nothing listens on the Mac.
 */
const url = Bun.argv[2]
if (!url) {
  console.error('usage: ws-pipe.ts <wss-url>')
  process.exit(2)
}
const ws = new WebSocket(url)
ws.binaryType = 'arraybuffer'
const out = Bun.stdout.writer()
ws.onopen = async () => {
  for await (const chunk of Bun.stdin.stream()) {
    ws.send(chunk)
    while (ws.bufferedAmount > 4 << 20) await Bun.sleep(5)
  }
  ws.close()
}
ws.onmessage = (e) => {
  out.write(new Uint8Array(e.data as ArrayBuffer))
  out.flush()
}
ws.onclose = () => process.exit(0)
ws.onerror = () => {
  console.error(`ws-pipe: could not reach ${new URL(url).host}`)
  process.exit(1)
}
