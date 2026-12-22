/** Wire the service to the ledger and the configured backends. */
import { Ledger } from './ledger'
import { defaultBackend } from './config'
import { Cubicle } from './service'
import { CuaBackend, cuaPrefix } from './backend/cua'
import { E2bBackend } from './backend/e2b'
import { LumeBackend } from './backend/lume'
import { LumeDirectBackend } from './backend/lume-direct'
import { FakeBackend } from './backend/fake'
import { QemuBackend } from './backend/qemu'
import { novncViewer, setVncViewer } from './backend/viewer'
import type { Backend } from './backend/types'

/**
 * Local Cua QEMU VMs are the default. E2B stays available with
 * CUBICLE_BACKEND=e2b; cloud offloading is deferred. "fake" is for tests.
 */
export function makeService(ledger = new Ledger()) {
  setVncViewer(novncViewer) // Mac takeover goes through the same noVNC proxy as the Linux computers
  const backends: Record<string, Backend> = { 'cua-qemu': new CuaBackend(), 'cua-lume': new LumeBackend(), 'lume-direct': new LumeDirectBackend(), e2b: new E2bBackend() }
  backends.qemu = new QemuBackend() // direct QEMU/HVF, no Cua; opt-in with CUBICLE_BACKEND=qemu (docs/backend-qemu.md)
  if (process.env.CUBICLE_BACKEND === 'fake') backends.fake = new FakeBackend()
  return new Cubicle(ledger, backends, { defaultBackend: defaultBackend().name, prefix: cuaPrefix() })
}
