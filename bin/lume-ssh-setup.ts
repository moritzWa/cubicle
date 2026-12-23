#!/usr/bin/env bun
/** Explicit admin setup for one already-running, exclusively claimed Mac. Never starts or stops a VM. */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { cubicleHome } from '../src/paths'
import { bareName, exec, extractJson, lumeBin, lumeDirectHome, lumeUid, managedLumeSshKey, LumeDirectTransport } from '../src/backend/lume-direct'
import { Ledger } from '../src/ledger'
import { sessionFromEnv } from '../src/identity'

const name = bareName(Bun.argv[2] ?? '')
const uid = lumeUid(join(lumeDirectHome(), name))
if (!uid) throw new Error('cannot verify this Lume VM identity')
const ledger = new Ledger()
try {
  const computer = ledger.computers().find(c => c.name === name && ['cua-lume', 'lume-direct'].includes(c.backend))
  if (!computer || !computer.adopted || computer.owner !== 'shared') throw new Error('expected an adopted shared Mac')
  const session = sessionFromEnv()
  const claim = ledger.claimOf(computer.id)
  if (!session || !claim || claim.holder !== session.id || claim.expires_at <= Date.now()) throw new Error('claim this Mac in the calling session before setup')
} finally { ledger.close() }
const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"
async function run(argv: string[]) {
  const r = await exec(argv, { timeoutMs: 60_000 })
  if (r.code !== 0) throw new Error(r.stderr || `command failed (${r.code})`)
  return new TextDecoder().decode(r.stdout).trim()
}
const result = extractJson(await run([lumeBin(), 'get', name, '--format', 'json']))
const vm = Array.isArray(result) ? result[0] : result
if (vm.status !== 'running' || !vm.ipAddress) throw new Error('VM must already be running')
const dir = join(cubicleHome(), 'ssh', name)
const key = join(dir, 'id_ed25519')
if (!existsSync(key)) {
  if (existsSync(dir)) throw new Error(`setup directory already exists; inspect it instead of overwriting: ${dir}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', `cubicle-${name}`, '-f', key])
  const pub = readFileSync(`${key}.pub`, 'utf8').trim()
  const remote = (cmd: string) => run([lumeBin(), 'ssh', name, '--', 'bash', '-c', cmd])
  const hostKey = await remote('cat /etc/ssh/ssh_host_ed25519_key.pub')
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: .*)?$/.test(hostKey)) throw new Error('unexpected guest host key')
  await remote(`umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys; grep -Fqx -- ${q(pub)} ~/.ssh/authorized_keys || printf '\\n%s\\n' ${q(pub)} >> ~/.ssh/authorized_keys`)
  writeFileSync(`${key}.known_hosts`, `cubicle-lume-${name} ${hostKey}\n`, { mode: 0o600 })
  writeFileSync(join(dir, 'binding.json'), JSON.stringify({ version: 1, name, uid, created_at: new Date().toISOString() }) + '\n', { mode: 0o600 })
}
if (lstatSync(key).isSymbolicLink()) throw new Error('managed SSH key must not be a symlink')
chmodSync(key, 0o600)
if (managedLumeSshKey(name) !== key) throw new Error('SSH identity binding failed')
const transport = new LumeDirectTransport(name, '/Users/lume', vm.ipAddress)
if (await transport.sh('printf cubicle-pinned-ssh-ready') !== 'cubicle-pinned-ssh-ready') throw new Error('pinned SSH verification failed')
console.log(`verified per-VM SSH key and pinned guest host key for ${name}; no backend changed`)
