#!/usr/bin/env bun
// Fake qemu-system-aarch64 for unit tests: honours -name, -pidfile, -qmp, -daemonize and the
// hostfwd port; answers the QMP commands Cubicle uses; exits on system_powerdown and quit.
import { appendFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

const a = process.argv.slice(2)
const val = (flag: string) => a[a.indexOf(flag) + 1]!
const pidfile = val('-pidfile')
const qmpArg = val('-qmp')
const sock = qmpArg.replace(/^unix:/, '').split(',')[0]!

if (a.includes('-daemonize') && !process.env.FAKE_QEMU_CHILD) {
  Bun.spawn([process.execPath, import.meta.path, ...a], { env: { ...process.env, FAKE_QEMU_CHILD: '1' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
  for (let i = 0; i < 100 && !existsSync(pidfile); i++) await Bun.sleep(50)
  if (!existsSync(pidfile)) process.exit(1)
  process.exit(0)
}

appendFileSync(join(dirname(pidfile), 'fake-qemu.argv'), JSON.stringify(a) + '\n')
rmSync(sock, { force: true })
const bye = () => {
  rmSync(sock, { force: true })
  rmSync(pidfile, { force: true })
  process.exit(0)
}
Bun.listen({
  unix: sock,
  socket: {
    open(s) {
      s.write(JSON.stringify({ QMP: { version: {}, capabilities: [] } }) + '\n')
    },
    data(s, d) {
      for (const line of Buffer.from(d).toString().split('\n').filter(Boolean)) {
        const c = JSON.parse(line)
        s.write(JSON.stringify({ return: c.execute === 'query-status' ? { status: 'running', running: true } : {} }) + '\n')
        if (c.execute === 'quit' || c.execute === 'system_powerdown') setTimeout(bye, 100)
      }
    },
  },
})
writeFileSync(pidfile, String(process.pid))
process.on('SIGTERM', bye)
setInterval(() => {}, 1000)