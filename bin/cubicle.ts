#!/usr/bin/env bun
/** cubicle CLI: computers, ownership, backups and the local value stash. Admin side: agents never get these. */
import { loadEnv } from '../src/env'
import { listValues, removeValue, setValue } from '../src/stash'
import { setupComputer } from '../src/computer'
import { checkEnv, formatChecks } from '../src/preflight'
import { makeService } from '../src/setup'
import { ADMIN, issueToken, sessionFromEnv } from '../src/identity'
import { ledgerJsonPath } from '../src/paths'

await loadEnv()

const [cmd, ...rest] = Bun.argv.slice(2)

const LOGO = String.raw`
 .-------------------------------.
 |  > computer_page              |
 |  > computer_paste             |
 |  > ok, key is evs_live_7Q2... |
 '--------------. .--------------'
________________|_|________________

           c u b i c l e
`

const usage = `${LOGO}
cubicle doctor                         check the setup

Agents (run by an agent in its own shell):
cubicle agent token [--name <agent>]   this session's identity token (same one every time)
cubicle agent list                     known agents

Computers (you, the owner of this machine):
cubicle computers                      every computer, with owner, state and disk
cubicle create <name> --owner <agent>  a new local VM for an agent
cubicle start <computer>               boot a stopped computer (same VM)
cubicle stop <computer>                shut down, keeping the disk
cubicle reassign <computer> <agent>    give a computer to another agent (or "shared")
cubicle share <computer> [--holder <agent>]       every agent can see and claim it; --holder keeps a
                                       current user holding it
cubicle release <computer>             end whoever's claim on a shared computer
cubicle erase <computer> --confirm <computer>     delete the VM and its disk (backups stay)
cubicle recreate <computer> --confirm <computer>  new VM, same disk (backup, erase, restore)
cubicle adopt <cua-id> --name <name> [--profile <guest path>] [--profile-name <n>] [--sites a,b] [--owner <agent>]
                                       register an existing VM as it is; shared (agents claim it
                                       one at a time) unless --owner; erase/recreate then need
                                       --force-adopted
cubicle backup-register <computer> <dir>          record a backup made outside Cubicle
cubicle backup <computer> [--leave-stopped]       full-disk backup (stops it for consistency)
cubicle backups [computer]             list backups
cubicle restore <backup> [--as <name>] [--owner <agent>]
cubicle events [computer]              audit log
cubicle ledger                         where the ledger export lives

Stash:
cubicle stash <name> --file <path>     stash a file's contents
cubicle stash <name> --stdin           stash piped input
cubicle stash <name> --value <string>  stash a literal (careful: shell history)
cubicle stash --list                   names and sizes only
cubicle stash --rm <name>              forget one

Stashed values can be typed into the computer with the computer_paste tool
without ever entering a model's context.`

const flag = (f: string) => {
  const i = rest.indexOf(f)
  return i === -1 ? null : (rest[i + 1] ?? '')
}
const VALUE_FLAGS = new Set(['--name', '--owner', '--holder', '--confirm', '--as', '--file', '--value', '--note', '--rm', '--profile', '--profile-name', '--sites', '--accounts'])
const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(rest[i - 1]!)))
const die = (msg: string): never => {
  console.error(msg)
  process.exit(1)
}

if (cmd === 'doctor') {
  const checks = await checkEnv()
  console.log(formatChecks(checks))
  process.exit(checks.some((c) => !c.ok && !c.optional) ? 1 : 0)
}

if (cmd === 'setup') {
  if (process.env.CUBICLE_BACKEND !== 'e2b') die('Local computers are made per agent now: cubicle create <name> --owner <agent>. (CUBICLE_BACKEND=e2b cubicle setup for the old E2B path.)')
  await setupComputer()
  process.exit(0)
}

const ADMIN_CMDS = ['agent', 'computers', 'create', 'adopt', 'start', 'stop', 'reassign', 'share', 'release', 'erase', 'recreate', 'backup', 'backup-register', 'backups', 'restore', 'events', 'ledger']
const list = (s: string | null) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : [])
if (cmd && ADMIN_CMDS.includes(cmd)) {
  const svc = makeService()
  const [a1, a2] = positional
  try {
    switch (cmd) {
      case 'agent': {
        if (a1 === 'token') {
          const { agent, token } = issueToken(svc.ledger, { name: flag('--name') ?? undefined })
          const s = flag('--name') ? null : sessionFromEnv()
          const how = s ? (s.via ? ` (shared with your parent session; you are subagent ${s.via})` : ' (this session)') : ''
          console.error(`identity ${agent.id}${how}. Pass this as agent_token on every computer_* call:`)
          console.log(token)
        } else if (a1 === 'list') {
          for (const a of svc.ledger.agents()) console.log(`${a.id}  ${a.label}  ${a.created_at}`)
        } else die('cubicle agent token | cubicle agent list')
        break
      }
      case 'computers': {
        const rows = svc.list(ADMIN)
        if (!rows.length) console.log('no computers')
        for (const c of rows) {
          const cl = svc.claimOf(c)
          const held = c.owner === 'shared' ? (cl ? `  held by ${svc.holderName(cl.holder)} until ${new Date(cl.expires_at).toISOString()} if idle` : '  free') : ''
          console.log(`${c.id}  ${c.name.padEnd(16)} ${c.state.padEnd(11)} owner=${c.owner}  ${c.cua_id ?? '-'}  profiles=${c.profiles.map((p) => p.name).join(',') || '-'}${c.adopted ? '  adopted (protected)' : ''}${held}`)
        }
        break
      }
      case 'create': {
        if (!a1) die('cubicle create <name> --owner <agent>')
        const owner = flag('--owner') ?? die('--owner <agent> is required: computers always belong to an agent')
        if (!svc.ledger.agent(owner)) die(`no agent ${owner}; the agent runs \`cubicle agent token\` first`)
        const c = await svc.create(ADMIN, a1!, { owner })
        console.log(`created ${c.name} (${c.id}) on ${c.cua_id} for ${owner}`)
        break
      }
      case 'adopt': {
        if (!a1) die('cubicle adopt <cua-id> --name <name> [--profile <guest path>] [--sites a,b]')
        const name = flag('--name') ?? die('--name <name> is required')
        const profilePath = flag('--profile')
        const c = await svc.adopt(ADMIN, a1!, {
          name: name!,
          owner: flag('--owner') ?? undefined,
          profile: profilePath
            ? { name: flag('--profile-name') ?? undefined, path: profilePath, sites: list(flag('--sites')), accounts: list(flag('--accounts')) }
            : undefined,
        })
        console.log(`adopted ${c.cua_id} as ${c.name} (${c.id}), ${c.state}, owner ${c.owner}${c.owner === 'shared' ? ' (every agent sees it and claims it when needed)' : c.owner === 'unassigned' ? ' (no agent can see it)' : ''}`)
        break
      }
      case 'backup-register': {
        if (!a1 || !a2) die('cubicle backup-register <computer> <dir>')
        const b = svc.registerBackup(ADMIN, a1!, a2!, rest.includes('--clone') ? { clone: true } : {})
        console.log(`${b.id}  ${b.path}  ${(b.bytes / 1024 ** 3).toFixed(2)} GiB logical`)
        break
      }
      case 'start':
        console.log(`running ${(await svc.start(ADMIN, a1 ?? die('cubicle start <computer>'))).name}`)
        break
      case 'stop':
        console.log(`stopped ${(await svc.stop(ADMIN, a1 ?? die('cubicle stop <computer>'))).name}`)
        break
      case 'reassign': {
        if (!a1 || !a2) die('cubicle reassign <computer> <agent>')
        const c = svc.reassign(ADMIN, a1!, a2!)
        console.log(`${c.name} now belongs to ${c.owner}`)
        break
      }
      case 'share': {
        if (!a1) die('cubicle share <computer> [--holder <agent>]')
        const c = svc.share(ADMIN, a1!, { holder: flag('--holder') ?? undefined })
        const cl = svc.claimOf(c)
        console.log(`${c.name} is shared${cl ? `, held by ${cl.holder} until it has been idle ${Math.round(svc.claimIdleMs / 60_000)} min` : ''}`)
        break
      }
      case 'release': {
        if (!a1) die('cubicle release <computer>')
        console.log(svc.release(ADMIN, a1!) ? `released ${a1}` : `${a1} was not claimed`)
        break
      }
      case 'erase': {
        if (!a1) die('cubicle erase <computer> --confirm <computer>')
        await svc.erase(ADMIN, a1!, flag('--confirm') ?? '', { forceAdopted: rest.includes('--force-adopted') })
        console.log(`erased ${a1}; its backups are kept (cubicle backups)`)
        break
      }
      case 'recreate': {
        if (!a1) die('cubicle recreate <computer> --confirm <computer>')
        const c = await svc.recreate(ADMIN, a1!, flag('--confirm') ?? '', { forceAdopted: rest.includes('--force-adopted') })
        console.log(`recreated ${c.name} on ${c.cua_id}`)
        break
      }
      case 'backup': {
        const b = await svc.backup(ADMIN, a1 ?? die('cubicle backup <computer>'), { leaveStopped: rest.includes('--leave-stopped') })
        console.log(`${b.id}  ${b.path}  ${(b.bytes / 1024 ** 3).toFixed(2)} GiB logical${b.clone ? ' (APFS clone: same disk, not off-machine)' : ''}`)
        break
      }
      case 'backups': {
        const cid = a1 ? svc.resolve(ADMIN, a1).id : undefined
        for (const b of svc.ledger.backups(cid)) console.log(`${b.id}  ${b.computer_id}  ${b.created_at}  ${b.path}`)
        break
      }
      case 'restore': {
        const c = await svc.restore(ADMIN, a1 ?? die('cubicle restore <backup>'), { asName: flag('--as') ?? undefined, owner: flag('--owner') ?? undefined })
        console.log(`restored ${c.name} (${c.id}) on ${c.cua_id}, owner ${c.owner}`)
        break
      }
      case 'events': {
        const cid = a1 ? svc.resolve(ADMIN, a1).id : undefined
        for (const e of svc.ledger.events(cid)) console.log(`${e.at}  ${e.actor}  ${e.computer_id ?? '-'}  ${e.action}  ${e.detail}`)
        break
      }
      case 'ledger':
        console.log(ledgerJsonPath())
        break
    }
  } catch (e: any) {
    die(String(e?.message ?? e))
  }
  process.exit(0)
}

if (cmd !== 'stash') {
  console.log(usage)
  process.exit(rest.length ? 1 : 0)
}

if (rest.includes('--list')) {
  const items = await listValues()
  console.log(items.length ? items.map((i) => `${i.name}  ${i.chars} chars  ${i.addedAt}`).join('\n') : 'stash is empty')
  process.exit(0)
}

const rm = flag('--rm')
if (rm) {
  await removeValue(rm)
  console.log(`removed ${rm}`)
  process.exit(0)
}

const name = rest[0]
if (!name || name.startsWith('--')) {
  console.log(usage)
  process.exit(1)
}

const file = flag('--file')
const literal = flag('--value')
const value = file
  ? await Bun.file(file).text()
  : rest.includes('--stdin')
    ? await new Response(Bun.stdin.stream()).text()
    : literal

if (!value) {
  console.error('nothing to stash: pass --file, --stdin or --value')
  process.exit(1)
}

await setValue(name, value.replace(/\n$/, ''), flag('--note') ?? undefined)
console.log(`stashed ${name} (${value.trim().length} chars)`)
