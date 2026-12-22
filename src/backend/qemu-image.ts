/**
 * Build the Cubicle Linux base image from the official Ubuntu 24.04 arm64 cloud
 * image, with no Cua software:
 *
 *   bun src/backend/qemu-image.ts build [--keep-download] [--no-current]
 *
 * 1. download the pinned cloud image, check its sha256 against Canonical's
 *    GPG-signed SHA256SUMS (key fingerprint pinned below);
 * 2. boot it on a throwaway overlay and run vmagent/image/provision-guest.sh in it;
 * 3. clean cloud-init state, power off, flatten the overlay into one compressed
 *    qcow2, name it by its sha256, and write <image>.json (manifest) beside it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { QemuBackend, imagesRoot, readRecord, sha256File, vmDirOf, qemuPrefix } from './qemu'
import { randomBytes } from 'node:crypto'
import { withImageLock } from './qemu-image-lock'
import { installNetworkPolicy, GUEST_PROXY_URL } from './qemu-net'

export const UBUNTU = {
  release: 'release-20261213',
  file: 'ubuntu-24.04-server-cloudimg-arm64.img',
  sha256: 'ea34206e23c020547e9545654f3ac9369bfd6e02b5d29e0686b143a14cbe73a7',
  base: 'https://cloud-images.ubuntu.com/releases/noble/release-20261213',
  signingKey: 'D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81',
} as const

const QEMU_IMG = () => process.env.CUBICLE_QEMU_IMG ?? '/opt/homebrew/bin/qemu-img'
const log = (s: string) => console.error(`[build-image] ${s}`)

async function download(url: string, dest: string) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`GET ${url}: ${r.status}`)
  await Bun.write(dest, r)
}

/** SHA256SUMS must carry a good signature from Canonical's image signing key, and name our file. */
async function verifySums(dir: string) {
  const gh = mkdirSyncTmp()
  try {
    const key = await fetch(`https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x${UBUNTU.signingKey.slice(-16)}`)
    await Bun.write(join(gh, 'key.asc'), key)
    const env = { ...process.env, GNUPGHOME: gh }
    Bun.spawnSync(['gpg', '--batch', '--import', join(gh, 'key.asc')], { env, stdout: 'pipe', stderr: 'pipe' })
    const v = Bun.spawnSync(['gpg', '--batch', '--status-fd', '1', '--verify', join(dir, 'SHA256SUMS.gpg'), join(dir, 'SHA256SUMS')], { env, stdout: 'pipe', stderr: 'pipe' })
    const status = v.stdout.toString()
    if (!status.includes(`VALIDSIG ${UBUNTU.signingKey}`)) throw new Error(`SHA256SUMS signature is not valid for key ${UBUNTU.signingKey}`)
  } finally {
    rmSync(gh, { recursive: true, force: true })
  }
  const line = readFileSync(join(dir, 'SHA256SUMS'), 'utf8').split('\n').find((l) => l.endsWith(`*${UBUNTU.file}`))
  if (!line?.startsWith(UBUNTU.sha256)) throw new Error(`SHA256SUMS does not list ${UBUNTU.sha256} for ${UBUNTU.file}`)
}

const mkdirSyncTmp = () => {
  const d = join(tmpdir(), `cubicle-gpg-${randomBytes(4).toString('hex')}`)
  mkdirSync(d, { mode: 0o700 })
  return d
}

export async function fetchUbuntu(keep: boolean) {
  const dir = join(imagesRoot(), 'dl', UBUNTU.release)
  mkdirSync(dir, { recursive: true })
  const img = join(dir, UBUNTU.file)
  if (!existsSync(join(dir, 'SHA256SUMS.gpg'))) {
    await download(`${UBUNTU.base}/SHA256SUMS`, join(dir, 'SHA256SUMS'))
    await download(`${UBUNTU.base}/SHA256SUMS.gpg`, join(dir, 'SHA256SUMS.gpg'))
  }
  await verifySums(dir)
  if (!existsSync(img)) {
    log(`downloading ${UBUNTU.file}`)
    await download(`${UBUNTU.base}/${UBUNTU.file}`, img)
  }
  const sha = await sha256File(img)
  if (sha !== UBUNTU.sha256) throw new Error(`${img} has sha256 ${sha}, expected ${UBUNTU.sha256}`)
  return { dir, img, sha, keep }
}

const read = async (t: { readFile(p: string): Promise<Uint8Array> }, p: string) => new TextDecoder().decode(await t.readFile(p))

export async function buildImage(o: { keepDownload?: boolean; setCurrent?: boolean } = {}) {
  if (o.setCurrent) throw new Error('build only creates a candidate; use qemu-image-lifecycle.ts validate then promote')
  return withImageLock(() => buildCandidate(o))
}

async function buildCandidate(o: { keepDownload?: boolean; setCurrent?: boolean }) {
  const t0 = Date.now()
  const dl = await fetchUbuntu(!!o.keepDownload)
  const backend = new QemuBackend({ provision: async () => {}, installAgents: async () => {} })
  const name = `${qemuPrefix()}build-${randomBytes(2).toString('hex')}`
  const script = await Bun.file(`${import.meta.dir}/../../vmagent/image/provision-guest.sh`).text()
  let out = ''
  try {
    log(`booting ${name} from ${UBUNTU.file}`)
    if (process.env.CUBICLE_QEMU_NET === 'open') throw new Error('image builds require restricted networking')
    await backend.create(name, { base: { path: dl.img, sha256: dl.sha, size: statSync(dl.img).size }, diskGb: 10, desktop: false, provision: false, network: 'restricted' })
    const t = await backend.connect(name).catch(async () => {
      const { QemuTransport } = await import('./qemu')
      return new QemuTransport(name)
    })
    await t.sh('cloud-init status --wait', 300_000)
    await installNetworkPolicy(t)
    await t.writeFile('/tmp/provision-guest.sh', script)
    log('running provision-guest.sh in the guest (apt over the NAT)')
    const p = t.spawn(`sudo env ALL_PROXY=${GUEST_PROXY_URL} NO_PROXY=localhost,127.0.0.1,::1 bash /tmp/provision-guest.sh 2>&1`)
    const dec = new TextDecoder()
    for await (const chunk of p.stdout as any as AsyncIterable<Uint8Array>) {
      const s = dec.decode(chunk)
      out += s
      process.stderr.write(s)
    }
    if ((await p.exited) !== 0 || !out.includes('PROVISIONED')) throw new Error('provision-guest.sh failed')
    const m = async (f: string) => (await read(t, `/tmp/manifest/${f}`)).trim()
    const pk = (await m('packages.tsv')).split('\n').map((l) => l.split('\t'))
    const lic = JSON.parse(await m('licenses.json'))
    const debs = (await m('chromium-debs.txt')).split('\n').map((l) => {
      const [pkg, version, sha256, filename] = l.split(' ')
      return { pkg, version, sha256, filename }
    })
    const facts = {
      os: await m('os.txt'), kernel: await m('kernel.txt'), chromium: await m('chromium.txt'), xtigervnc: await m('xtigervnc.txt'),
      cua_scan: (await m('cua-scan.txt')).split('\n').filter(Boolean), packages: pk, licenses: lic.licenses, fsl_pattern_matches: lic.fsl_pattern_matches, chromium_debs: debs,
    }
    log('cleaning cloud-init state and powering off')
    await t.sh('sudo rm -rf /tmp/manifest /tmp/provision-guest.sh /var/lib/apt/lists/*; sudo cloud-init clean --logs; sudo truncate -s0 /etc/machine-id; sudo rm -f /etc/ssh/ssh_host_* /root/.ssh/authorized_keys; sudo fstrim -av >/dev/null 2>&1; sync', 120_000)
    await backend.stop(name)

    const dir = vmDirOf(name)
    const tmp = join(imagesRoot(), `building-${randomBytes(3).toString('hex')}.qcow2`)
    mkdirSync(imagesRoot(), { recursive: true })
    log('flattening and compressing the disk')
    const c = Bun.spawnSync([QEMU_IMG(), 'convert', '-c', '-O', 'qcow2', join(dir, 'disk.qcow2'), tmp], { stdout: 'pipe', stderr: 'pipe' })
    if (!c.success) throw new Error(`qemu-img convert: ${c.stderr.toString()}`)
    const sha = await sha256File(tmp)
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const file = `cubicle-linux-${date}-${sha.slice(0, 12)}.qcow2`
    const final = join(imagesRoot(), file)
    if (existsSync(final)) {
      rmSync(tmp)
      throw new Error(`immutable image already exists: ${final}`)
    }
    renameSync(tmp, final)
    chmodSync(final, 0o444)
    const info = JSON.parse(Bun.spawnSync([QEMU_IMG(), 'info', '--output=json', final], { stdout: 'pipe' }).stdout.toString())
    const manifest = {
      version: 1, file, sha256: sha, built_at: new Date().toISOString(), build_seconds: Math.round((Date.now() - t0) / 1000),
      virtual_size: info['virtual-size'], file_size: statSync(final).size,
      source: { name: 'Ubuntu 24.04 LTS cloud image arm64', release: UBUNTU.release, url: `${UBUNTU.base}/${UBUNTU.file}`, sha256: UBUNTU.sha256, signed_sums_key: UBUNTU.signingKey },
      provision_script_sha256: new Bun.CryptoHasher('sha256').update(script).digest('hex'),
      ...facts,
    }
    writeFileSync(`${final}.json`, JSON.stringify(manifest, null, 1) + '\n')
    log('candidate only: validate and explicitly promote with qemu-image-lifecycle.ts')
    log(`built ${final} (${(manifest.file_size / 1e9).toFixed(2)} GB, virtual ${(manifest.virtual_size / 2 ** 30).toFixed(0)} GiB)`)
    return { path: final, manifest }
  } finally {
    await backend.destroy(name).catch((e) => log(`could not remove ${name}: ${e.message}`))
    if (!o.keepDownload) rmSync(join(imagesRoot(), 'dl', UBUNTU.release), { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const cmd = process.argv[2]
  if (cmd !== 'build') {
    console.error('usage: bun src/backend/qemu-image.ts build [--keep-download] [--no-current]')
    process.exit(2)
  }
  const r = await buildImage({ keepDownload: process.argv.includes('--keep-download') })
  console.log(r.path)
}
