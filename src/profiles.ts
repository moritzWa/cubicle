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
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, statSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Transport } from './backend/types'
import { cubicleHome } from './paths'

/**
 * Directory and file names left out of every archive: only caches the browser
 * rebuilds on its own, downloadable models, crash data and locks.
 *
 * Deliberately NOT excluded (site state a login can depend on): 'CacheStorage'
 * and 'ScriptCache' (they sit under 'Service Worker' and hold what a service
 * worker needs to start; losing them makes Chromium drop the registration),
 * IndexedDB, Local Storage, Session Storage, File System, Cookies, Local State.
 * The HTTP caches below ('Cache', 'Code Cache', the GPU/shader caches) hold only
 * copies of network responses and compiled code.
 */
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
/** Saved identity generations and project workspaces: encrypted bundles, one file per checkpoint. */
export const identityRoot = () => process.env.CUBICLE_IDENTITY_DIR ?? `${cubicleHome()}/identities`
export const workspaceRoot = () => process.env.CUBICLE_WORKSPACE_DIR ?? `${cubicleHome()}/workspaces`
/** The project workspace inside a computer, relative to its home. Downloads and outputs go here by default. */
export const WORK_DIR = 'work'

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function need(t: Transport) {
  if (!t.spawn) throw new Error('this computer cannot stream archives (no spawn on its transport)')
  return t.spawn.bind(t)
}

/** Run cmd in the guest and return stdout; throws on a non-zero exit. */
export async function out(t: Transport, cmd: string): Promise<string> {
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

export class BrowserWontClose extends Error {}

/**
 * Close every browser cleanly so its cookies and storage reach the disk, and
 * VERIFY that none is left. Throws when one survives: callers must not copy a
 * profile a live Chromium may still be writing.
 */
export async function closeBrowsers(t: Transport) {
  await out(t, `cubicle-browser stop-all >/dev/null 2>&1; pkill -TERM -x 'chromium|chrome' 2>/dev/null; for i in $(seq 1 20); do pgrep -x 'chromium|chrome' >/dev/null || break; sleep 0.5; done; sync; true`)
  if (await browserRunning(t)) throw new BrowserWontClose('a browser is still running after it was asked to close; nothing was copied')
}

/**
 * Close the browsers of these named profiles (the launcher's windows-first
 * shutdown, which lets Chromium flush), then verify no Chromium is left and
 * that none had to be terminated or killed. Fails closed on either.
 */
export async function closeProfileBrowsers(t: Transport, names: string[]) {
  for (const n of names) {
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(n)) continue
    const o = await out(t, `if command -v cubicle-browser >/dev/null 2>&1; then cubicle-browser stop ${n} 2>&1; fi; true`)
    if (/^(terminated|killed) /m.test(o)) throw new BrowserWontClose(`the browser of profile ${n} did not close cleanly (${o.trim().slice(0, 120)}); recent cookies may be lost`)
  }
  await out(t, `if command -v cubicle-browser >/dev/null 2>&1; then cubicle-browser stop-all >/dev/null 2>&1; fi; true`)
  if (await browserRunning(t)) throw new BrowserWontClose('a browser is still running after it was asked to close; nothing was copied')
}

/** Every SQLite file Chromium keeps logins in reads back consistent. Throws with the file name on the first bad one. */
export async function checkProfileDbs(t: Transport, dirs: string[]) {
  if (!dirs.length) return
  const py = [
    'import sqlite3,glob,os,sys',
    'bad=[]',
    'for d in sys.argv[1:]:',
    '  fs=glob.glob(os.path.join(d,"*","Cookies"))+glob.glob(os.path.join(d,"*","Network","Cookies"))+glob.glob(os.path.join(d,"*","Web Data"))+glob.glob(os.path.join(d,"*","Login Data"))',
    '  for f in fs:',
    '    try:',
    '      c=sqlite3.connect("file:"+f+"?mode=ro",uri=True); r=c.execute("pragma quick_check").fetchone()[0]; c.close()',
    '      if r!="ok": bad.append(f)',
    '    except Exception as e: bad.append(f)',
    'print("BAD "+" ".join(bad) if bad else "OK")',
  ].join('\n')
  const r = (await out(t, `cd ${q(t.home)} && python3 -c ${q(py)} ${dirs.map(q).join(' ')}`)).trim()
  if (r !== 'OK') throw new Error(`a browser database is not readable or consistent (${r.slice(0, 200)}); nothing was copied`)
}

/** Does this directory (relative to the home) hold at least one file? Never lists names or contents. */
export async function guestHasFiles(t: Transport, rel: string): Promise<boolean> {
  return (await out(t, `cd ${q(t.home)} && [ -d ${q(rel)} ] && [ -n "$(find ${q(rel)} -type f -print -quit 2>/dev/null)" ] && echo yes || true`)).trim() === 'yes'
}

/** Create the project workspace in the guest and point the browser's default download folder at it. */
export async function prepareWorkspace(t: Transport) {
  const w = `${t.home}/${WORK_DIR}`
  const f = `${t.home}/.config/user-dirs.dirs`
  await out(
    t,
    [
      `mkdir -p ${q(w + '/downloads')} ${q(w + '/output')} ${q(w + '/scripts')} ${q(t.home + '/.config')}`,
      `{ [ -f ${q(f)} ] && grep -v '^XDG_DOWNLOAD_DIR=' ${q(f)}; echo 'XDG_DOWNLOAD_DIR="${w}/downloads"'; } > ${q(f + '.new')}`,
      `mv ${q(f + '.new')} ${q(f)}`,
    ].join('; '),
  )
}

/** Files left where agents and browsers drop them by habit, outside the workspace: they would be lost with the computer. Counts only. */
export async function strayFiles(t: Transport): Promise<Record<string, number>> {
  const o = await out(t, `cd ${q(t.home)} && for d in Downloads Desktop; do [ -d "$d" ] && echo "$d $(find "$d" -type f 2>/dev/null | wc -l)"; done; true`)
  const res: Record<string, number> = {}
  for (const line of o.split('\n')) {
    const [d, n] = line.trim().split(/\s+/)
    if (d && Number(n) > 0) res[d] = Number(n)
  }
  return res
}

export async function sha256File(path: string): Promise<string> {
  const h = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(path).stream()) h.update(chunk)
  return h.digest('hex')
}

/** Flush a file or directory to disk, so a rename cannot be lost to a crash. */
export function fsyncPath(path: string) {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Rename tmp over dest and make both the file and the rename itself durable. */
export function durableRename(tmp: string, dest: string) {
  chmodSync(tmp, 0o600)
  fsyncPath(tmp)
  renameSync(tmp, dest)
  fsyncPath(dirname(dest))
}

export type ArchiveResult = { path: string; bytes: number; profiles: string[]; cookie_rows: number; sha256: string }

export type ExportOpts = {
  /**
   * Publication mode: tar must exit 0. GNU tar's exit 1 ("file changed as we
   * read it") means the copy may mix two moments, so a published checkpoint
   * fails closed on it. The default (archives) tolerates it, as before.
   */
  strict?: boolean
  /** Names to leave out. Default PROFILE_EXCLUDES; a project workspace excludes nothing. */
  excludes?: string[]
  /** Count Cookies rows (profiles only). */
  cookies?: boolean
}

/**
 * Archive these directories (relative to the home) into an age-encrypted file
 * on the host. The browser must be closed first. Written to a temp name,
 * flushed, renamed over the final name and the directory flushed, so a
 * half-written archive never looks complete and a finished one survives a crash.
 */
export async function exportProfiles(t: Transport, dirs: string[], dest: string, opts: ExportOpts = {}): Promise<ArchiveResult> {
  if (!dirs.length) throw new Error('no profiles to archive')
  const rcpt = recipientFile()
  if (!existsSync(rcpt)) throw new Error(`no archive recipient at ${rcpt}`)
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  const rows = opts.cookies === false ? 0 : await cookieRows(t, dirs)
  const excludes = (opts.excludes ?? PROFILE_EXCLUDES).map((e) => `--exclude=${q(e)}`).join(' ')
  // GNU tar exits 1 when a file changed while read; that is a warning, 2 is fatal.
  const tolerate = opts.strict ? '[ $c -eq 0 ]' : '[ $c -le 1 ]'
  const guest = need(t)(`cd ${q(t.home)} && tar -czf - ${excludes} -- ${dirs.map(q).join(' ')}; c=$?; ${tolerate} || exit $c`)
  const tmp = `${dest}.partial`
  const enc = Bun.spawn([AGE(), '-R', rcpt, '-o', tmp], { stdin: guest.stdout, stdout: 'pipe', stderr: 'pipe' })
  const [gerr, gcode, eerr, ecode] = await Promise.all([new Response(guest.stderr).text(), guest.exited, new Response(enc.stderr).text(), enc.exited])
  if (gcode !== 0 || ecode !== 0) {
    await Bun.file(tmp).delete().catch(() => {})
    throw new Error(`archive failed: tar ${gcode} ${gerr.trim().slice(0, 200)}; age ${ecode} ${eerr.trim().slice(0, 200)}`)
  }
  durableRename(tmp, dest)
  return { path: dest, bytes: statSync(dest).size, profiles: dirs, cookie_rows: rows, sha256: await sha256File(dest) }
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

/**
 * A saved bundle is what the ledger says it is: its checksum matches, it
 * decrypts and lists, and every expected directory is in it. Returns the member count.
 */
export async function checkBundle(file: string, dirs: string[], sha256: string): Promise<number> {
  if (!existsSync(file)) throw new Error(`the saved bundle ${file} is missing`)
  if ((await sha256File(file)) !== sha256) throw new Error(`the saved bundle ${file} does not match its recorded checksum (corrupt or replaced)`)
  const names = await listArchive(file)
  for (const d of dirs) if (!names.some((n) => n.replace(/\/$/, '') === d || n.startsWith(d + '/'))) throw new Error(`the saved bundle is missing ${d}`)
  return names.length
}

/** Restore a verified bundle into the guest home, then confirm every directory arrived. Nothing is opened. */
export async function restoreBundle(t: Transport, file: string, dirs: string[], sha256: string) {
  await checkBundle(file, dirs, sha256)
  await importProfiles(t, file)
  for (const d of dirs) {
    const ok = (await out(t, `cd ${q(t.home)} && [ -d ${q(d)} ] && echo yes || true`)).trim() === 'yes'
    if (!ok) throw new Error(`restoring left no ${d} in the computer`)
  }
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
