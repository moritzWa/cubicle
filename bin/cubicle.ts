#!/usr/bin/env bun
/** cubicle CLI: computers, ownership, backups and the local value stash. Admin side: agents never get these. */
import { loadEnv } from '../src/env'
import { listValues, removeValue, setValue } from '../src/stash'
import { setupComputer } from '../src/computer'
import { checkEnv, checkEgress, checkBackends, formatChecks } from '../src/preflight'
import { egressMode, forgetEgress, runTunnel, stopTunnel, type SandboxState } from '../src/egress'
import { makeService } from '../src/setup'
import { ADMIN, issueToken, sessionFromEnv } from '../src/identity'
import { cubicleHome, ledgerJsonPath } from '../src/paths'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { Lifecycle, verifyArchive, archiveForeignSpace } from '../src/lifecycle'
import { CuaTransport } from '../src/backend/cua'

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
cubicle doctor [computer]              check the setup, and the IP each running computer's browser appears from
cubicle backend [qemu|cua-qemu|...]    which backend new computers get; with a name, set it (doctor shows what still needs Cua)
cubicle images validate|promote <filename> | rollback | gc [--apply]
                                       QEMU image lifecycle; gc previews unless --apply; validate boots disposable VMs
cubicle skill install [--dir <path>]   install the cubicle-accounts skill for Claude Code, OpenCode and Codex
cubicle inventory [--json|--md] [--no-write]      read-only: is each Cua VM and ledger row safe to migrate, and who
                                       uses it? Verdicts protected/busy/migratable/unresolved; writes only the
                                       hold list ~/.cubicle/migration-holds.json (--no-write: not even that)

Agents (run by an agent in its own shell):
cubicle agent token [--name <agent>]   this session's identity token (same one every time)
cubicle agent list                     known agents

Computers (you, the owner of this machine):
cubicle computers                      every computer, with owner, state and disk
cubicle create <name> --owner <agent> [--backend e2b] [--egress mac|direct]
                                       a new computer for an agent (local VM by default)
cubicle egress <computer> [mac|direct|default]    where its browser traffic leaves: through your Mac
                                       (default for cloud computers) or direct (docs/egress.md)
cubicle start <computer>               boot a stopped computer (same VM)
cubicle stop <computer>                shut down, keeping the disk
cubicle reassign <computer> <agent>    give a computer to another agent (or "shared")
cubicle share <computer> [--holder <agent>]       every agent can see and claim it; --holder keeps a
                                       current user holding it
cubicle release <computer>             end whoever's claim on a shared computer
cubicle erase <computer> --confirm <computer>     delete the VM and its disk (backups stay)
cubicle recreate <computer> --confirm <computer>  new VM, same disk (backup, erase, restore)
cubicle adopt <cua-id> --name <name> [--profile <guest path>] [--profile-name <n>] [--sites a,b] [--owner <agent>] [--backend cua-qemu|cua-lume|lume-direct]
                                       register an existing VM as it is (a Lume macOS VM is detected
                                       and never deleted by Cubicle); shared (agents claim it
                                       one at a time) unless --owner; erase/recreate then need
                                       --force-adopted
cubicle backup-register <computer> <dir>          record a backup made outside Cubicle
cubicle backup <computer> [--leave-stopped]       full-disk backup (stops it for consistency)
cubicle backups [computer]             list backups
cubicle restore <backup> [--as <name>] [--owner <agent>]
cubicle events [computer]              audit log

Lifecycle (run by the launchd sweep; see docs/lifecycle.md):
cubicle sweep [--dry-run] [--only <regex>]        sleep idle computers, archive unused ones, nightly backups
cubicle finish <computer> [--identity <name>] [--project <name>] [--discard]
                                       save its identity and ~/work, then delete its VM (docs/lifecycle.md)
cubicle identity list|create|grant|revoke|versions|prune   saved browser identities and project workspaces
cubicle archive <computer>             save its browser profiles (encrypted), then delete its VM;
                                       using its name later restores it
cubicle archives [computer]            saved profile archives
cubicle nightly <computer> [--force]   take tonight's off-machine profile archive now
cubicle archive-verify <backup>        restore an archive into a disposable VM and compare cookie rows
cubicle archive-space <cua-id>         save a non-Cubicle Space's browser profiles as an archived entry
cubicle sweep-install                  install the launchd agent that runs the sweep every 15 min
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
const VALUE_FLAGS = new Set(['--egress', '--backend', '--name', '--owner', '--holder', '--confirm', '--as', '--file', '--value', '--note', '--rm', '--profile', '--profile-name', '--sites', '--accounts', '--identity', '--project'])
const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(rest[i - 1]!)))
const die = (msg: string): never => {
  console.error(msg)
  process.exit(1)
}

if (cmd === 'doctor') {
  const checks = await checkEnv()
  console.log(formatChecks(checks))
  console.log(formatChecks(checkBackends(makeService())))
  if (!rest.includes('--no-egress')) {
    const eg = await checkEgress(makeService(), rest.find((a) => !a.startsWith('--')))
    console.log(formatChecks(eg))
    checks.push(...eg)
  }
  process.exit(checks.some((c) => !c.ok && !c.optional) ? 1 : 0)
}

if (cmd === 'backend') {
  // cubicle backend           which backend new computers get, and where that was set
  // cubicle backend <name>    set it in config.json (CUBICLE_BACKEND still wins); existing computers are not touched
  const { defaultBackend, setDefaultBackend, configPath, BACKENDS } = await import('../src/config')
  try {
    if (positional[0]) setDefaultBackend(positional[0])
    const b = defaultBackend()
    console.log(`new computers get backend ${b.name} (${b.source === 'env' ? 'CUBICLE_BACKEND' : b.source === 'config' ? configPath() : 'built-in default'})${process.env.CUBICLE_BACKEND && positional[0] ? '; CUBICLE_BACKEND overrides what was just written' : ''}`)
    console.log(`choices: ${BACKENDS.filter((x) => x !== 'fake').join(', ')}. Existing computers keep their own backend. See: cubicle doctor`)
  } catch (e: any) {
    die(e.message)
  }
  process.exit(0)
}

if (cmd === 'images') {
  // Admin CLI only. Do not construct the service or write the ledger.
  try {
    const { imageCommand } = await import('../src/backend/qemu-image-lifecycle')
    console.log(JSON.stringify(await imageCommand(rest), null, 2))
  } catch (e: any) { die(e.message) }
  process.exit(0)
}

if (cmd === 'inventory') {
  // Read-only: never builds the service (which opens the ledger for writing). Writes only the hold list.
  const { buildInventory, liveSources, formatText, formatMarkdown, writeHoldFile } = await import('../src/inventory')
  const inv = await buildInventory(liveSources())
  const file = rest.includes('--no-write') ? null : writeHoldFile(inv)
  console.log(rest.includes('--json') ? JSON.stringify(inv, null, 2) : rest.includes('--md') ? formatMarkdown(inv) : formatText(inv))
  if (file) console.error(`hold list written to ${file}`)
  process.exit(0)
}

if (cmd === 'egress-tunnel') {
  // Internal: the detached tunnel process a cloud computer's browser egresses through (src/egress.ts).
  const [id, sandboxId, host, user] = rest
  if (!id || !sandboxId || !host || !user) die('cubicle egress-tunnel <computer-id> <sandbox-id> <host> <user>')
  const { Sandbox } = await import('@e2b/desktop')
  const state = async (sid: string): Promise<SandboxState> => {
    try {
      return (await Sandbox.getInfo(sid) as any).state === 'paused' ? 'paused' : 'running'
    } catch (e: any) {
      return /not found/i.test(String(e?.message)) ? 'missing' : 'unknown'
    }
  }
  await runTunnel(id!, sandboxId!, host!, user!, state)
  process.exit(0)
}

if (cmd === 'skill') {
  if (rest[0] !== 'install') die('cubicle skill install [--dir <skills folder>]')
  const { homedir } = await import('node:os')
  const { existsSync, mkdirSync } = await import('node:fs')
  const home = homedir()
  const src = Bun.file(new URL('../skills/cubicle-accounts/SKILL.md', import.meta.url))
  const custom = flag('--dir')
  const roots = custom ? [custom] : [`${home}/.claude`, `${home}/.config/opencode`, `${home}/.codex`].filter(existsSync).map((r) => `${r}/skills`)
  if (!roots.length) die('No ~/.claude, ~/.config/opencode or ~/.codex folder found. Pass --dir <skills folder>.')
  for (const root of roots) {
    const dir = `${root}/cubicle-accounts`
    mkdirSync(dir, { recursive: true })
    await Bun.write(`${dir}/SKILL.md`, src)
    console.log(`installed ${dir}/SKILL.md`)
  }
  process.exit(0)
}

if (cmd === 'setup') {
  if (process.env.CUBICLE_BACKEND !== 'e2b') die('Local computers are made per agent now: cubicle create <name> --owner <agent>. (CUBICLE_BACKEND=e2b cubicle setup for the old E2B path.)')
  await setupComputer()
  process.exit(0)
}

const ADMIN_CMDS = ['agent', 'computers', 'create', 'egress', 'adopt', 'start', 'stop', 'reassign', 'share', 'release', 'erase', 'recreate', 'backup', 'backup-register', 'backups', 'restore', 'events', 'ledger', 'sweep', 'archive', 'archives', 'nightly', 'archive-verify', 'archive-space', 'sweep-install', 'finish', 'identity']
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
        const egress = flag('--egress')
        if (egress && egress !== 'mac' && egress !== 'direct') die('--egress mac|direct')
        const c = await svc.create(ADMIN, a1!, { owner, backend: flag('--backend') ?? undefined })
        if (egress) svc.ledger.updateComputer(c.id, { egress: egress as 'mac' | 'direct' })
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
          backend: flag('--backend') ?? undefined,
          profile: profilePath
            ? { name: flag('--profile-name') ?? undefined, path: profilePath, sites: list(flag('--sites')), accounts: list(flag('--accounts')) }
            : undefined,
        })
        console.log(`adopted ${c.cua_id} as ${c.name} (${c.id}), ${c.state}, owner ${c.owner}${c.owner === 'shared' ? ' (every agent sees it and claims it when needed)' : c.owner === 'unassigned' ? ' (no agent can see it)' : ''}`)
        break
      }
      case 'egress': {
        if (!a1) die('cubicle egress <computer> [mac|direct|default]')
        const c = svc.resolve(ADMIN, a1!)
        if (a2) {
          if (!['mac', 'direct', 'default'].includes(a2)) die('cubicle egress <computer> mac|direct|default')
          svc.ledger.updateComputer(c.id, { egress: a2 === 'default' ? null : (a2 as 'mac' | 'direct') })
          svc.ledger.log('admin', c.id, 'egress', a2)
          if (egressMode({ ...c, egress: a2 === 'default' ? null : a2 }) === 'direct') stopTunnel(c.id)
        }
        const now = svc.ledger.computer(c.id)!
        console.log(`${now.name}: browser egress ${egressMode(now)}${now.egress ? '' : ' (default for ' + now.backend + ')'}${egressMode(now) === 'mac' ? ': sites see your Mac\'s IP' : ''}. Takes effect on the next browser call.`)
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
        const gone = svc.resolve(ADMIN, a1!)
        await svc.erase(ADMIN, a1!, flag('--confirm') ?? '', { forceAdopted: rest.includes('--force-adopted') })
        forgetEgress(gone.id)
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
      case 'sweep': {
        const lockDir = `${cubicleHome()}/sweep.lock`
        // One sweep at a time: an archive or nightly backup can outlast the 15 min interval.
        try {
          mkdirSync(lockDir)
        } catch {
          const age = Date.now() - statSync(lockDir).mtimeMs
          if (age < 2 * 3600_000) {
            console.log('another sweep is running')
            break
          }
        }
        try {
          const only = flag('--only')
          const lc = new Lifecycle(svc, { dryRun: rest.includes('--dry-run'), only: only ? new RegExp(only) : undefined })
          const out = await lc.sweep()
          for (const d of out) console.log(`${new Date().toISOString()}  ${d.computer}  ${d.action}  ${d.why}`)
        } finally {
          rmSync(lockDir, { recursive: true, force: true })
        }
        break
      }
      case 'archive': {
        const c = await svc.archive(ADMIN, a1 ?? die('cubicle archive <computer>'), { reason: 'manual' })
        const b = svc.latestProfileArchive(c.id)
        console.log(`archived ${c.name} (${c.id})${b ? `; profiles in ${b.path}` : '; no profiles found'}`)
        break
      }
      case 'finish': {
        const r = await svc.finish(ADMIN, a1 ?? die('cubicle finish <computer> [--identity <name>] [--project <name>] [--discard]'), {
          identity: flag('--identity') ?? undefined, project: flag('--project') ?? undefined, discard: rest.includes('--discard'), actor: 'admin',
        })
        console.log(JSON.stringify(r, null, 1))
        break
      }
      case 'identity': {
        const sub = a1
        if (sub === 'list') {
          console.log(JSON.stringify({ identities: svc.listIdentities(ADMIN), projects: svc.listProjects(ADMIN) }, null, 1))
        } else if (sub === 'create') {
          const name = positional[1] ?? die('cubicle identity create <name> --owner <agent> [--project]')
          const owner = flag('--owner') ?? die('--owner <agent> is required')
          const s = rest.includes('--project') ? svc.createProject(ADMIN, name, { owner }) : svc.createIdentity(ADMIN, name, { owner })
          console.log(`created ${s.label} (${s.id}), owner ${owner}`)
        } else if (sub === 'grant' || sub === 'revoke') {
          const name = positional[1] ?? die(`cubicle identity ${sub} <name> <agent|*> [--project]`)
          const agent = positional[2] ?? die('which agent? (an agent id, or * for every agent)')
          const s = sub === 'grant' ? svc.grantAccess(ADMIN, rest.includes('--project') ? 'workspace' : 'identity', name, agent) : svc.revokeAccess(ADMIN, rest.includes('--project') ? 'workspace' : 'identity', name, agent)
          console.log(`${sub === 'grant' ? 'granted' : 'revoked'} ${s.label} ${agent}`)
        } else if (sub === 'versions') {
          const name = positional[1] ?? die('cubicle identity versions <name> [--project]')
          console.log(JSON.stringify(svc.versionsOf(ADMIN, rest.includes('--project') ? 'workspace' : 'identity', name), null, 1))
        } else if (sub === 'prune') {
          console.log(JSON.stringify(await svc.pruneStores()))
        } else {
          die('cubicle identity list | create <name> --owner <agent> | grant <name> <agent|*> | revoke <name> <agent> | versions <name> | prune   (add --project for project workspaces)')
        }
        break
      }
      case 'archives': {
        const cid = a1 ? svc.resolve(ADMIN, a1).id : undefined
        for (const b of svc.ledger.backups(cid).filter((x) => (x.manifest as any).kind === 'profiles')) {
          const m = b.manifest as any
          console.log(`${b.id}  ${svc.ledger.computer(b.computer_id)?.name ?? b.computer_id}  ${b.created_at}  ${m.schedule ?? m.reason}  ${b.bytes} bytes  ${m.cookie_rows} cookie rows  ${b.path}`)
        }
        break
      }
      case 'nightly': {
        const c = svc.resolve(ADMIN, a1 ?? die('cubicle nightly <computer>'))
        const out: { computer: string; action: string; why: string }[] = []
        const lc = new Lifecycle(svc)
        await lc.nightly(c, (cc, a, w) => { out.push({ computer: cc.name, action: a, why: w }); svc.ledger.log('admin', cc.id, a, w) }, out, { force: rest.includes('--force') })
        for (const d of out) console.log(`${d.computer}  ${d.action}  ${d.why}`)
        if (!out.length) console.log('already saved tonight (--force to take another)')
        break
      }
      case 'archive-verify': {
        const r = await verifyArchive(svc, a1 ?? die('cubicle archive-verify <backup>'), { log: (s) => console.error(s) })
        console.log(`${r.ok ? 'OK' : 'MISMATCH'}: ${r.rows} cookie rows restored, ${r.expected} when saved (${r.vm}, deleted)`)
        if (!r.ok) process.exit(1)
        break
      }
      case 'archive-space': {
        if (!a1) die('cubicle archive-space <cua-id>')
        const t = new CuaTransport(a1!)
        const name = flag('--name') ?? a1!.replace(/^local:/, '')
        const r = await archiveForeignSpace(svc, t, name)
        console.log(`${name}: ${r.dirs.length} profiles${r.archive ? ` -> ${r.archive.path} (${r.archive.bytes} bytes, ${r.archive.cookie_rows} cookie rows)` : ''}; ledger entry ${r.id} (archived)`)
        break
      }
      case 'sweep-install': {
        const plist = `${process.env.HOME}/Library/LaunchAgents/com.cubicle.sweep.plist`
        const bun = process.execPath
        const script = new URL('./cubicle.ts', import.meta.url).pathname
        const logf = `${cubicleHome()}/sweep.log`
        const path = ['/opt/homebrew/bin', `${process.env.HOME}/.local/bin`, `${process.env.HOME}/.bun/bin`, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.cubicle.sweep</string>
  <key>ProgramArguments</key><array><string>${bun}</string><string>${script}</string><string>sweep</string></array>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string><key>HOME</key><string>${process.env.HOME}</string></dict>
  <key>StandardOutPath</key><string>${logf}</string>
  <key>StandardErrorPath</key><string>${logf}</string>
</dict>
</plist>
`
        await Bun.write(plist, xml)
        Bun.spawnSync(['launchctl', 'bootout', `gui/${process.getuid!()}/com.cubicle.sweep`])
        const r = Bun.spawnSync(['launchctl', 'bootstrap', `gui/${process.getuid!()}`, plist])
        if (r.exitCode !== 0) die(`launchctl bootstrap failed: ${r.stderr.toString()}`)
        console.log(`installed ${plist}; sweeps every 15 min, log ${logf}`)
        break
      }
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
