/**
 * Encrypted, cache-free archives of the Chromium profiles on a computer.
 *
 * A profile is any Chromium user-data directory under the guest home (it has a
 * "Local State" file), plus the profiles the ledger knows about. The archive is
 * a gzipped tar of those directories, relative to the home, without caches and
 * singleton locks, encrypted with age to the recipient in
 * ~/.cubicle/archive-recipient.txt. Writing an archive needs only that public
 * key; reading one needs the private key, which lives in 1Password
 * (CUBICLE_ARCHIVE_KEY_REF), or in CUBICLE_ARCHIVE_IDENTITY (a key file) for tests.
 *
 * Profiles hold readable cookies (--password-store=basic): never write an
 * archive unencrypted, and keep work-account archives off personal cloud storage.
 */
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Transport } from './backend/types'
import { cubicleHome } from './paths'

/** Directory and file names left out of every archive: caches, rebuildable models, locks. */
export const PROFILE_EXCLUDES = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'DawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'CacheStorage',
  'ScriptCache',
  'component_crx_cache',
  'extensions_crx_cache',
  'optimization_guide_model_store',
  'OnDeviceHeadSuggestModel',
  'screen_ai',
  'Crashpad',
  'Crash Reports',
  'Safe Browsing',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'BrowserMetrics',
]

export const AGE = () => process.env.CUBICLE_AGE_BIN ?? (existsSync('/opt/homebrew/bin/age') ? '/opt/homebrew/bin/age' : 'age')
export const recipientFile = () => process.env.CUBICLE_ARCHIVE_RECIPIENT_FILE ?? `${cubicleHome()}/archive-recipient.txt`
export const KEY_REF = () => process.env.CUBICLE_ARCHIVE_KEY_REF ?? 'op://Main/Cubicle profile archive key/password'
export const archiveRoot = () => process.env.CUBICLE_ARCHIVE_DIR ?? `${cubicleHome()}/archives`

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function need(t: Transport) {
  if (!t.spawn) throw new Error('this computer cannot stream archives (no spawn on its transport)')
  return t.spawn.bind(t)
}

/** Run cmd in the guest and return stdout; throws on a non-zero exit. */
async function out(t: Transport, cmd: string): Promise<string> {
  const p = need(t)(cmd)
  const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`guest command failed (${code}): ${(e || o).trim().slice(0, 300)}`)
  return o
}

/** Turn a guest path into one relative to the home, or null if it is outside it. */
export function relToHome(home: string, p: string): string | null {
  const h = home.replace(/\/+$/, '')
  if (p === h) return null
  if (p.startsWith(h + '/')) return p.slice(h.length + 1)
  if (!p.startsWith('/')) return p.replace(/^~\//, '')
  return null
}

/**
 * Chromium user-data directories under the home (relative paths), found by
 * their "Local State" file at most 4 levels down, plus known profile paths
 * that exist. Runs in the guest; never walks the host.
 */
export async function findProfiles(t: Transport, known: string[] = []): Promise<string[]> {
  const found = await out(
    t,
    `cd ${q(t.home)} && find . -maxdepth 4 \\( -name .cache -o -name node_modules -o -name snap \\) -prune -o -name 'Local State' -type f -print 2>/dev/null; true`,
  )
  const dirs = new Set<string>()
  for (const line of found.split('\n')) {
    const f = line.trim()
    if (!f) continue
    const d = dirname(f).replace(/^\.\//, '')
    if (d && d !== '.') dirs.add(d)
  }
  for (const k of known) {
    const r = relToHome(t.home, k)
    if (!r) continue
    const exists = (await out(t, `cd ${q(t.home)} && [ -d ${q(r)} ] && echo yes || true`)).trim() === 'yes'
    if (exists) dirs.add(r)
  }
  // Nested matches (a profile inside another) are covered by the outer one.
  const sorted = [...dirs].sort()
  return sorted.filter((d) => !sorted.some((o) => o !== d && d.startsWith(o + '/')))
}

/** Total rows in every Cookies database of these profiles (read-only, works while nothing holds them). */
export async function cookieRows(t: Transport, dirs: string[]): Promise<number> {
  if (!dirs.length) return 0
  const py = [
    'import sqlite3,glob,os,sys',
    'n=0',
    'for d in sys.argv[1:]:',
    '  for f in glob.glob(os.path.join(d,"*","Cookies"))+glob.glob(os.path.join(d,"*","Network","Cookies")):',
    '    try:',
    '      c=sqlite3.connect("file:"+f+"?immutable=1",uri=True); n+=c.execute("select count(*) from cookies").fetchone()[0]; c.close()',
    '    except Exception as e: pass',
    'print(n)',
  ].join('\n')
  const r = await out(t, `cd ${q(t.home)} && python3 -c ${q(py)} ${dirs.map(q).join(' ')}`)
  return Number(r.trim()) || 0
}

/** Is a Chromium of any of these profiles running? */
export async function browserRunning(t: Transport): Promise<boolean> {
  return (await out(t, `pgrep -x 'chromium|chrome' >/dev/null && echo yes || true`)).trim() === 'yes'
}

/** Close every browser cleanly so its cookies and storage reach the disk. */
export async function closeBrowsers(t: Transport) {
  await out(t, `cubicle-browser stop-all >/dev/null 2>&1; pkill -TERM -x 'chromium|chrome' 2>/dev/null; for i in $(seq 1 20); do pgrep -x 'chromium|chrome' >/dev/null || break; sleep 0.5; done; sync; true`)
}

export type ArchiveResult = { path: string; bytes: number; profiles: string[]; cookie_rows: number }

/**
 * Archive these profiles (relative to the home) into an age-encrypted file on
 * the host. The browser must be closed first. Written to a temp name and
 * renamed, so a half-written archive never looks complete.
 */
export async function exportProfiles(t: Transport, dirs: string[], dest: string): Promise<ArchiveResult> {
  if (!dirs.length) throw new Error('no profiles to archive')
  const rcpt = recipientFile()
  if (!existsSync(rcpt)) throw new Error(`no archive recipient at ${rcpt}`)
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  const rows = await cookieRows(t, dirs)
  const excludes = PROFILE_EXCLUDES.map((e) => `--exclude=${q(e)}`).join(' ')
  // GNU tar exits 1 when a file changed while read; that is a warning, 2 is fatal.
  const guest = need(t)(`cd ${q(t.home)} && tar -czf - ${excludes} -- ${dirs.map(q).join(' ')}; c=$?; [ $c -le 1 ] || exit $c`)
  const tmp = `${dest}.partial`
  const enc = Bun.spawn([AGE(), '-R', rcpt, '-o', tmp], { stdin: guest.stdout, stdout: 'pipe', stderr: 'pipe' })
  const [gerr, gcode, eerr, ecode] = await Promise.all([new Response(guest.stderr).text(), guest.exited, new Response(enc.stderr).text(), enc.exited])
  if (gcode !== 0 || ecode !== 0) {
    await Bun.file(tmp).delete().catch(() => {})
    throw new Error(`archive failed: tar ${gcode} ${gerr.trim().slice(0, 200)}; age ${ecode} ${eerr.trim().slice(0, 200)}`)
  }
  const { renameSync, chmodSync } = await import('node:fs')
  chmodSync(tmp, 0o600)
  renameSync(tmp, dest)
  return { path: dest, bytes: statSync(dest).size, profiles: dirs, cookie_rows: rows }
}

/** The private key, from CUBICLE_ARCHIVE_IDENTITY (a file) or 1Password. */
export async function identity(): Promise<string> {
  const f = process.env.CUBICLE_ARCHIVE_IDENTITY
  if (f) return Bun.file(f).text()
  const p = Bun.spawn(['op', 'read', KEY_REF()], { stdout: 'pipe', stderr: 'pipe' })
  const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0 || !o.includes('AGE-SECRET-KEY')) throw new Error(`cannot read the archive key from 1Password (${KEY_REF()}): ${e.trim().slice(0, 200)}`)
  return o
}

/** A decrypting age process over an archive; the key goes through its stdin, never a file. */
async function decrypt(file: string) {
  return Bun.spawn([AGE(), '-d', '-i', '-', file], { stdin: new Blob([await identity()]), stdout: 'pipe', stderr: 'pipe' })
}

/** The member names in an archive (decrypts on the host, extracts nothing). */
export async function listArchive(file: string): Promise<string[]> {
  const dec = await decrypt(file)
  const tar = Bun.spawn(['tar', '-tzf', '-'], { stdin: dec.stdout, stdout: 'pipe', stderr: 'pipe' })
  const [names, derr, dcode, tcode] = await Promise.all([new Response(tar.stdout).text(), new Response(dec.stderr).text(), dec.exited, tar.exited])
  if (dcode !== 0 || tcode !== 0) throw new Error(`cannot read ${file}: ${derr.trim().slice(0, 200)}`)
  return names.split('\n').filter(Boolean)
}

/** Decrypt an archive into the guest home. The browser must be closed. */
export async function importProfiles(t: Transport, file: string) {
  const dec = await decrypt(file)
  const guest = need(t)(`mkdir -p ${q(t.home)} && cd ${q(t.home)} && tar -xzf -`, dec.stdout)
  const [derr, dcode, gerr, gcode] = await Promise.all([new Response(dec.stderr).text(), dec.exited, new Response(guest.stderr).text(), guest.exited])
  if (dcode !== 0 || gcode !== 0) throw new Error(`restore failed: age ${dcode} ${derr.trim().slice(0, 200)}; tar ${gcode} ${gerr.trim().slice(0, 200)}`)
}

/** Work-account computers (Arca) keep their archives on this Mac only, never in personal cloud storage. */
export function isWorkAccount(name: string, accounts: string[] = [], dirs: string[] = []): boolean {
  if (/^(arca|archie|company-tools)/i.test(name)) return true
  if (accounts.some((a) => /@arca\.inc$/i.test(a))) return true
  return dirs.some((d) => /(^|\/)(arca|archie|company-tools)[^/]*$/i.test(d))
}
