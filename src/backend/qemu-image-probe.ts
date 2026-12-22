/** Synthetic closed profiles only. Rollback uses the untouched source snapshot,
 * never a downgrade of a profile mutated by a newer browser. */
import { randomBytes } from 'node:crypto'
import { QemuBackend, type BaseImage, readRecord } from './qemu'
import type { Transport } from './types'

export async function probeBrowserCompatibility(source: BaseImage, candidate: BaseImage) {
  if (process.env.CUBICLE_QEMU_NET === 'open') throw new Error('image validation requires restricted networking')
  const id = randomBytes(5).toString('hex')
  const a = `cubicle-test-image-${id}-source`, b = `cubicle-test-image-${id}-candidate`
  const backend = new QemuBackend()
  const fixture = await Bun.file(`${import.meta.dir}/../../vmagent/image/compat-fixture.py`).text()
  async function checked(t: Transport, cmd: string, ms = 60_000) {
    const out = await t.sh(`set -e\n${cmd}\necho PROBE_OK`, ms)
    if (!out.endsWith('PROBE_OK')) throw new Error(`image compatibility guest operation failed: ${out.slice(-400)}`)
    return out.slice(0, -8).trim()
  }
  async function server(t: Transport) {
    await t.writeFile('/tmp/cubicle-compat.py', fixture)
    await checked(t, `setsid python3 /tmp/cubicle-compat.py ${id} >/tmp/cubicle-compat.log 2>&1 </dev/null &\nfor i in $(seq 1 30); do curl --noproxy '*' -fsS http://127.0.0.1:8765/health >/dev/null && break; sleep 1; done\ncurl --noproxy '*' -fsS http://127.0.0.1:8765/health >/dev/null`)
  }
  async function exercise(t: Transport, phase: string, seed: boolean) {
    await checked(t, `rm -f /tmp/cubicle-compat-result-${phase}\ncubicle-browser start compatibility http://127.0.0.1:8765/${seed ? 'seed' : 'check'}?phase=${phase}`)
    let result = ''
    for (let i = 0; i < 60; i++) {
      result = await t.sh(`cat /tmp/cubicle-compat-result-${phase} 2>/dev/null`)
      if (result.startsWith(`${phase}:`)) break
      await Bun.sleep(500)
    }
    if (result !== `${phase}:PASS`) throw new Error(`synthetic identity ${phase} failed: ${result.slice(0, 200)}`)
    await checked(t, "cubicle-browser stop compatibility\n! pgrep -af '[/]usr/lib/chromium/chromium.*--user-data-dir=.*/compatibility' >/dev/null")
  }
  try {
    await backend.create(a, { base: source, network: 'restricted' })
    let at = await backend.connect(a)
    await server(at)
    await exercise(at, 'source', true)
    const from = at.spawn('tar -C "$HOME/.cubicle/profiles" -czf - compatibility')
    const archive = await new Response(from.stdout).arrayBuffer()
    if (await from.exited !== 0 || archive.byteLength < 1000) throw new Error('synthetic identity snapshot failed')
    await backend.stop(a)
    await backend.create(b, { base: candidate, network: 'restricted' })
    const bt = await backend.connect(b)
    await checked(bt, 'mkdir -p "$HOME/.cubicle/profiles"')
    const to = bt.spawn('tar -C "$HOME/.cubicle/profiles" -xzf -', new Blob([archive]).stream())
    await new Response(to.stdout).arrayBuffer()
    if (await to.exited !== 0) throw new Error('synthetic identity restore failed')
    await server(bt)
    const chromium = await checked(bt, 'chromium --version')
    if (chromium !== candidate.manifest.chromium) throw new Error('guest Chromium differs from candidate manifest')
    await exercise(bt, 'candidate', false)
    if (readRecord(b)?.net === 'open') throw new Error('validation guest lost network isolation')
    await backend.destroy(b)
    await backend.start(a)
    at = await backend.connect(a)
    await server(at)
    await exercise(at, 'rollback-original', false)
    return { fixture: 'persistentAndSessionHttpOnly+localStorage+indexedDB+serviceWorker+cacheStorage-v2', source_chromium: source.manifest.chromium, candidate_chromium: chromium, rollback: 'untouched-source-snapshot', network: 'restricted' }
  } finally {
    const cleanup = await Promise.allSettled([backend.destroy(b), backend.destroy(a)])
    const failed = cleanup.filter(r => r.status === 'rejected')
    if (failed.length) throw new Error(`validation VM cleanup failed; retain and reconcile ${a}, ${b}: ${failed.map(r => (r as PromiseRejectedResult).reason).join('; ')}`)
  }
}
