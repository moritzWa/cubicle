/**
 * The guest's only way out: one SOCKS5 connection per process, on stdin/stdout.
 * QEMU starts it for every guest connection to 10.0.2.100:1080 (guestfwd, see qemu-net.ts). It dials
 * only public internet addresses (src/socks.ts), resolving names here on the Mac, so a guest cannot
 * reach this Mac's loopback services, its LAN, link-local or Tailscale addresses through it.
 *
 * Nothing listens on the Mac: the process lives as long as one guest connection and writes nothing to
 * stderr (QEMU hands the guest the same socket for it).
 */
import { Duplex } from 'node:stream'
import { serveSocks } from '../socks'

const client = new Duplex({
  read() {},
  write(chunk, _enc, cb) {
    process.stdout.write(chunk, () => cb())
  },
  final(cb) {
    process.stdout.end()
    cb()
  },
})
process.stdin.on('data', (d) => client.push(d))
process.stdin.on('end', () => client.push(null))
process.stdin.on('error', () => client.destroy())
process.stdout.on('error', () => client.destroy())
client.on('close', () => process.exit(0))
serveSocks(client)
