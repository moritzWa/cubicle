#!/usr/bin/env bun
/**
 * Cubicle MCP server: gives any MCP client persistent, authenticated computers.
 *
 * Every tool call carries the caller's identity (agent_token, or
 * CUBICLE_AGENT_TOKEN for a server dedicated to one agent) and acts only on
 * computers that agent owns, or on shared computers it holds a claim on
 * (taken automatically on first use, or with computer_claim). There is no
 * tool to reassign, share, restore or list other agents' own computers:
 * those are CLI-only (bin/cubicle.ts).
 */
import { loadEnv } from '../src/env'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { basename } from 'node:path'
import { currentUrl, focusedElement, pageFields, waitForPage } from '../src/accessibility'
import { paste } from '../src/paste'
import { listValues } from '../src/stash'
import { makeService } from '../src/setup'
import { actorName, callerFromToken, type Caller } from '../src/identity'
import { CARD_FIELDS } from '../src/config'
import { SHARED } from '../src/ledger'
import { ensureBrowser, checkProfileName } from '../src/browser'
import type { Vm } from '../src/vm'
import type { Computer } from '../src/ledger'

await loadEnv()

const svc = makeService()
const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] })
const fail = (e: unknown) => ({ content: [{ type: 'text' as const, text: String((e as any)?.message ?? e) }], isError: true })

// E2B sandboxes silently revert to their last pause when they hit their timeout,
// so idle E2B computers are stopped (paused). Local VMs have no such timeout.
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
function touchIdle(caller: Caller, c: Computer) {
  if (c.backend !== 'e2b') return
  clearTimeout(idleTimers.get(c.id))
  const t = setTimeout(() => void svc.stop(caller, c.id).catch(() => {}), 90_000)
  ;(t as any).unref?.()
  idleTimers.set(c.id, t)
}

const identity = {
  agent_token: z
    .string()
    .optional()
    .describe('Your Cubicle identity. Get it once by running `cubicle agent token` in your shell; pass it on every call.'),
  computer: z
    .string()
    .optional()
    .describe('Which computer (name or id): one of yours, or a shared one by name. Optional when you own exactly one.'),
}
type Ids = { agent_token?: string; computer?: string }

const caller = (a: Ids) => callerFromToken(svc.ledger, a.agent_token)

/** Run fn on the caller's computer: ownership checked, serialized per computer, reconnecting if stopped. */
async function on<T>(a: Ids, fn: (vm: Vm, c: Computer) => Promise<T>): Promise<T> {
  const who = caller(a)
  return svc.use(who, a.computer, async (vm, c) => {
    touchIdle(who, c)
    return fn(vm, c)
  })
}

/** Like on(), but makes sure the computer's browser (its active named profile) is up first. */
const MAC_NO_BROWSER =
  'is a macOS computer: the browser tools (computer_browser, computer_page, computer_navigate, computer_paste) work on the Linux computers only. ' +
  'On a Mac use computer_shell (e.g. open -a Safari https://...), computer_screenshot, computer_click, computer_type and computer_key.'

const isMac = (backend: string) => backend === 'cua-lume' || backend === 'lume-direct'

const withBrowser = <T>(a: Ids, fn: (vm: Vm, c: Computer) => Promise<T>) =>
  on(a, async (vm, c) => {
    if (isMac(c.backend)) throw new Error(`${c.name} ${MAC_NO_BROWSER}`)
    const path = await ensureBrowser(vm, c)
    const profile = vm.browserProfile!
    if (!c.profiles.some((p) => p.name === profile)) svc.noteProfile(caller(a), c.id, profile, { path })
    return fn(vm, c)
  })

type Handler<A> = (a: A) => Promise<any>
const safe =
  <A>(h: Handler<A>): Handler<A> =>
  async (a) => {
    try {
      return await h(a)
    } catch (e) {
      return fail(e)
    }
  }

const server = new McpServer({ name: 'cubicle', version: '0.2.0' })

server.registerTool(
  'computer_list',
  {
    title: 'List my computers',
    description:
      'Your own computers, plus shared computers: name, id, state, saved browser profiles with site/account labels, and who holds shared computers. Before logging in, find and reuse the existing site/account profile with computer_browser; labels are hints, not verified live login status. Other agents\' own computers are never shown.',
    inputSchema: { agent_token: identity.agent_token },
  },
  safe(async (a) => {
    const who = caller(a)
    const me = who.kind === 'agent' ? who.agentId : 'admin'
    return text(
      JSON.stringify(
        svc.list(who).map((c) => {
          const row: Record<string, unknown> = { id: c.id, name: c.name, state: c.state, last_used_at: c.last_used_at, profiles: c.profiles }
          if (c.identity_id) row.identity = svc.ledger.identity(c.identity_id)?.label
          if (c.project_id) row.project = svc.ledger.project(c.project_id)?.label
          if (c.retire_state && c.retire_state !== 'active') row.retire = { state: c.retire_state, reason: c.retire_reason }
          if (c.owner !== SHARED) return row
          const cl = svc.claimOf(c)
          row.shared = true
          row.claim = !cl
            ? 'free: any tool call on it claims it for you'
            : cl.holder === me
              ? `held by you until computer_release or ${Math.round(svc.claimIdleMs / 60_000)} min idle`
              : `busy: held by ${svc.holderName(cl.holder)} since ${new Date(cl.since).toISOString()}`
          return row
        }),
        null,
        1,
      ),
    )
  }),
)

server.registerTool(
  'computer_claim',
  {
    title: 'Claim a shared computer',
    description:
      'Take a shared computer (see computer_list) for yourself. Any tool call on a free shared computer also claims it, so this is mainly for waiting: with wait_seconds it waits for the current holder to release it or go idle. Your claim is exclusive, renews with every action, and ends with computer_release or after idle minutes. It never takes a computer from another agent. Nobody has to hand a computer to you.',
    inputSchema: {
      agent_token: identity.agent_token,
      computer: z.string().describe('Name or id of the shared computer'),
      wait_seconds: z.number().min(0).max(600).optional().describe('How long to wait if another agent holds it (default 0: answer at once)'),
    },
  },
  safe(async (a) => {
    const r = await svc.claim(caller(a), a.computer, { waitMs: (a.wait_seconds ?? 0) * 1000 })
    if (!r.claim) return text(`${r.computer.name} is your own computer; no claim needed`)
    const until = Math.round(svc.claimIdleMs / 60_000)
    return text(
      `${r.renewed ? 'still holding' : 'claimed'} ${r.computer.name}${r.waitedMs > 1000 ? ` after waiting ${Math.round(r.waitedMs / 1000)}s` : ''}. ` +
        `It is yours until you call computer_release, or after ${until} min without actions. Release it when you are done.`,
    )
  }),
)

server.registerTool(
  'computer_release',
  {
    title: 'Release a shared computer',
    description: 'Give back a shared computer you claimed, so other agents can use it. Call it as soon as you are done.',
    inputSchema: { agent_token: identity.agent_token, computer: z.string().describe('Name or id of the shared computer') },
  },
  safe(async (a) => text(svc.release(caller(a), a.computer) ? `released ${a.computer}` : `you were not holding ${a.computer}`)),
)

server.registerTool(
  'computer_create',
  {
    title: 'Create a computer',
    description:
      'Create a NEW computer (a local Linux VM with Chromium) owned by you; you need nobody\'s permission. Takes a few minutes. Only call this when you really want another computer: an existing one that is stopped is started automatically by any other tool, and one that is unavailable is reported, not replaced.',
    inputSchema: {
      agent_token: identity.agent_token,
      name: z.string().describe('A short name, unique among your computers'),
      identity: z
        .string()
        .optional()
        .describe('Start from a saved browser identity (see identity_list): the computer gets a private copy of its newest saved logins. Parallel computers each get their own copy. Never opens an empty profile in its place.'),
      project: z
        .string()
        .optional()
        .describe('Project name: its saved files are restored into ~/work, and ~/work is saved with the project when you finish. Made on first use.'),
    },
  },
  safe(async (a) => {
    const c = await svc.create(caller(a), a.name, { identity: a.identity, project: a.project })
    const from = [a.identity ? `identity ${a.identity}` : '', a.project ? `project ${a.project}` : ''].filter(Boolean).join(', ')
    return text(`created ${c.name} (${c.id}) on ${c.cua_id}${from ? `, started from ${from}` : ''}. Files that must outlive it go in ~/work. When the task is done call computer_finish.`)
  }),
)

server.registerTool(
  'identity_list',
  {
    title: 'List my identities and projects',
    description:
      'Saved browser identities (logins and site state) and project workspaces you may use: label, newest generation, the sites/accounts labelled on their profiles. Use one with computer_create (identity, project). Others\' identities are never shown.',
    inputSchema: { agent_token: identity.agent_token },
  },
  safe(async (a) => text(JSON.stringify({ identities: svc.listIdentities(caller(a)), projects: svc.listProjects(caller(a)) }, null, 1))),
)

server.registerTool(
  'identity_create',
  {
    title: 'Create an identity',
    description:
      'Make a new, empty saved identity you own, to log into sites from a computer and then keep with computer_finish or computer_checkpoint (identity: <name>). Use identity_list first: reuse an existing one for the same account.',
    inputSchema: { agent_token: identity.agent_token, name: z.string() },
  },
  safe(async (a) => {
    const i = svc.createIdentity(caller(a), a.name)
    return text(`created identity ${i.label} (${i.id}); it has no saved state yet`)
  }),
)

server.registerTool(
  'identity_grant',
  {
    title: 'Let another agent use an identity or project',
    description: 'As its owner, let another agent (its id from the user or from a handoff) use your identity or project. Routine access never needs the user to step in.',
    inputSchema: { agent_token: identity.agent_token, kind: z.enum(['identity', 'project']), name: z.string(), to_agent: z.string() },
  },
  safe(async (a) => {
    const s = svc.grantAccess(caller(a), a.kind === 'project' ? 'workspace' : 'identity', a.name, a.to_agent)
    return text(`${a.to_agent} may now use ${a.kind} ${s.label}`)
  }),
)

server.registerTool(
  'computer_checkpoint',
  {
    title: 'Save the identity and project files now',
    description:
      'Save this computer\'s browser logins/site state (its identity) and ~/work (its project) as a new generation, without ending the computer. Closes the browser first and checks it exited; the next browser tool opens it again. Pass identity and/or project the first time on a computer made without them.',
    inputSchema: { ...identity, identity: z.string().optional(), project: z.string().optional() },
  },
  safe(async (a) => text(JSON.stringify(await svc.checkpoint(caller(a), a.computer, { identity: a.identity, project: a.project }), null, 1))),
)

server.registerTool(
  'computer_finish',
  {
    title: 'Finish: save and retire the computer',
    description:
      'Call this when the task is done. Saves the browser identity and ~/work, checks the save, then deletes the computer (its disk is freed). Safe to repeat. Refuses, and keeps everything, if a person is at the viewer, an execution lease is held, files sit outside ~/work (Downloads, Desktop), the browser will not close, or the computer is shared, adopted or held. A computer made with computer_create(identity/project) knows where its state goes; for a plain one pass identity (where its logins go) and/or project (where ~/work goes), or discard:true when nothing signed in and nothing matters. computer_stop is different: it only powers off and keeps the computer.',
    inputSchema: { ...identity, identity: z.string().optional(), project: z.string().optional(), discard: z.boolean().optional() },
  },
  safe(async (a) => {
    const r = await svc.finish(caller(a), a.computer ?? '', { identity: a.identity, project: a.project, discard: a.discard })
    return text(JSON.stringify(r, null, 1))
  }),
)

server.registerTool(
  'computer_lease',
  {
    title: 'Keep a computer from being retired',
    description:
      'Hold (action hold) or give back (drop) an execution lease on this computer while a computation must keep running in it (a long job, a download). computer_finish and the expiry sweep refuse to retire it until the lease is dropped or ends. Default 1 hour, renew by calling again.',
    inputSchema: { ...identity, action: z.enum(['hold', 'drop']), seconds: z.number().min(60).max(86_400).optional(), note: z.string().optional() },
  },
  safe(async (a) => {
    if (a.action === 'drop') {
      svc.dropActivity(caller(a), a.computer, 'execution')
      return text('execution lease dropped')
    }
    const l = svc.holdActivity(caller(a), a.computer, 'execution', a.seconds ?? 3600, a.note)
    return text(`execution lease until ${new Date(l.expires_at).toISOString()}`)
  }),
)

server.registerTool(
  'computer_stop',
  {
    title: 'Stop',
    description: 'Shut the computer down, keeping its disk, logins and files. The next tool call starts the same computer again. Do not stop before computer_finish: finish a running computer directly.',
    inputSchema: identity,
  },
  safe(async (a) => {
    const c = await svc.stop(caller(a), a.computer)
    const unsaved = c.disposable && !c.identity_id && !c.project_id ? ': nothing was saved to an identity or project, so its logins exist only on this disk' : ''
    return text(`stopped ${c.name}${unsaved}`)
  }),
)

server.registerTool(
  'computer_browser',
  {
    title: 'Browser profile',
    description:
      'Reuse a named persistent Chromium profile and optionally open a URL. Check computer_list for saved sites/accounts first; select their existing profile, not a new name. The selection survives MCP and VM restarts. A fresh computer uses default; ambiguous saved profiles require an explicit choice.',
    inputSchema: { ...identity, profile: z.string(), url: z.string().optional() },
  },
  safe(async (a) =>
    on(a, async (vm, c) => {
      if (isMac(c.backend)) throw new Error(`${c.name} ${MAC_NO_BROWSER}`)
      checkProfileName(a.profile)
      const path = await ensureBrowser(vm, c, a.profile, a.url)
      svc.noteProfile(caller(a), c.id, a.profile, { path })
      return text(`browser tools now use profile ${a.profile} (${path})`)
    }),
  ),
)

server.registerTool(
  'computer_profile_note',
  {
    title: 'Note what a profile is signed into',
    description:
      'Record in the ledger which sites/accounts a browser profile is signed into, and that a login was just verified. Labels only: never pass passwords or cookies.',
    inputSchema: {
      ...identity,
      profile: z.string(),
      sites: z.array(z.string()).optional(),
      accounts: z.array(z.string()).optional(),
      verified_login_now: z.boolean().optional(),
    },
  },
  safe(async (a) => {
    checkProfileName(a.profile)
    const p = svc.noteProfile(caller(a), a.computer, a.profile, {
      sites: a.sites,
      accounts: a.accounts,
      ...(a.verified_login_now ? { last_verified_login: new Date().toISOString() } : {}),
    })
    return text(JSON.stringify(p))
  }),
)

server.registerTool(
  'computer_screenshot',
  {
    title: 'Screenshot',
    description: 'Screenshot the computer screen. Use after any action that changes the screen.',
    inputSchema: identity,
  },
  safe(async (a) =>
    on(a, async (vm) => {
      const png = await vm.screenshot()
      return { content: [{ type: 'image' as const, data: Buffer.from(png).toString('base64'), mimeType: 'image/png' }] }
    }),
  ),
)

server.registerTool(
  'computer_page',
  {
    title: 'Page',
    description:
      'Read the current page WITHOUT a screenshot: URL plus every interactive element with its screen coordinates, from the accessibility tree. Prefer this over screenshots - cheaper, and it gives exact click targets.',
    inputSchema: identity,
  },
  safe(async (a) =>
    withBrowser(a, async (vm) => {
      const [url, fields, focus] = await Promise.all([currentUrl(vm), pageFields(vm), focusedElement(vm)])
      return text(JSON.stringify({ url, focus, fields }, null, 1))
    }),
  ),
)

server.registerTool(
  'computer_click',
  {
    title: 'Click',
    description: 'Click at screen coordinates. Get them from computer_page (box = [x, y, width, height]; click the centre).',
    inputSchema: { ...identity, x: z.number(), y: z.number() },
  },
  safe(async (a) => on(a, async (vm) => (await vm.click(a.x, a.y), text(`clicked ${a.x},${a.y}`)))),
)

server.registerTool(
  'computer_drag',
  {
    title: 'Drag',
    description: 'Press the mouse at one point, move to another, release. Use for drag-and-drop, sliders, resize handles, and selecting text.',
    inputSchema: { ...identity, fromX: z.number(), fromY: z.number(), toX: z.number(), toY: z.number() },
  },
  safe(async (a) =>
    on(a, async (vm) => {
      await vm.drag(a.fromX, a.fromY, a.toX, a.toY)
      return text(`dragged ${a.fromX},${a.fromY} -> ${a.toX},${a.toY}`)
    }),
  ),
)

server.registerTool(
  'computer_type',
  {
    title: 'Type',
    description: 'Type text into the focused field. Never use this for passwords or codes - use computer_paste.',
    inputSchema: { ...identity, text: z.string() },
  },
  safe(async (a) => on(a, async (vm) => (await vm.type(a.text), text(`typed ${a.text.length} chars`)))),
)

server.registerTool(
  'computer_key',
  {
    title: 'Key',
    description: 'Press a key or chord, e.g. Return, Tab, Escape, ctrl+l.',
    inputSchema: { ...identity, key: z.string() },
  },
  safe(async (a) => on(a, async (vm) => (await vm.key(a.key), text(`pressed ${a.key}`)))),
)

server.registerTool(
  'computer_navigate',
  {
    title: 'Navigate',
    description: 'Open a URL in the browser (the active named profile of this computer).',
    inputSchema: { ...identity, url: z.string() },
  },
  safe(async (a) =>
    withBrowser(a, async (vm) => {
      await vm.key('ctrl+l')
      await vm.type(a.url)
      await vm.key('Return')
      const { url: landed, nodes } = await waitForPage(vm)
      return text(
        `navigated to ${landed || a.url} (${nodes} elements)` +
          (nodes <= 2 ? '. The page looks empty: it may still be loading, or it may be a block page - take a screenshot.' : ''),
      )
    }),
  ),
)

server.registerTool(
  'computer_shell',
  {
    title: 'Shell',
    description: 'Run a shell command inside the computer (Ubuntu, user cua, on the Linux computers; macOS, user lume, on the Mac computers).',
    inputSchema: { ...identity, command: z.string() },
  },
  safe(async (a) => on(a, async (vm) => text((await vm.sh(a.command, 60_000)).slice(0, 8000)))),
)

server.registerTool(
  'computer_paste',
  {
    title: 'Paste a value',
    description:
      'Type a value into the focused field without ever seeing it. Click the field first.\n' +
      "from='1password': takes the item matching the page's domain (field: username | password | otp).\n" +
      "Payment cards: field card_number | card_expiry (MM/YY) | card_exp_month | card_exp_year | card_cvc | card_name, on an https page; " +
      "uses the user's default card, or item (title or id). Card fields, and logins in the user's approval vaults, ask the user for Touch ID on their Mac each time: " +
      "status 'denied' means they said no or did not answer; do not retry unasked.\n" +
      "from='stash': a value the user stashed locally by name (see computer_stash_list).\n" +
      'Refuses if the focused element is not a text field, if a password would land somewhere that is not a password field, or if no 1Password item matches the domain.',
    inputSchema: {
      ...identity,
      from: z.enum(['1password', 'stash']),
      field: z.enum(['username', 'password', 'otp', ...CARD_FIELDS]).optional(),
      item: z.string().optional().describe('1Password item title or id, e.g. which card to pay with. Optional.'),
      name: z.string().optional(),
    },
  },
  safe(async (a) =>
    withBrowser(a, async (vm, c) => {
      if (a.from === 'stash') {
        if (!a.name) return text(JSON.stringify({ status: 'refused', reason: 'stash needs a name' }))
        return text(JSON.stringify(await paste(vm, { from: 'stash', name: a.name })))
      }
      if (!a.field) return text(JSON.stringify({ status: 'refused', reason: '1password needs a field' }))
      const actor = actorName(caller(a))
      const audit = (action: string, detail: string) => svc.ledger.log(actor, c.id, action, detail)
      return text(JSON.stringify(await paste(vm, { from: '1password', field: a.field, item: a.item }, { audit, agent: actor })))
    }),
  ),
)

server.registerTool(
  'computer_stash_list',
  {
    title: 'List stashed values',
    description:
      'Names of values the user stashed locally, with sizes - never the values. Use a name with computer_paste. If what you need is missing, ask the user to run: cubicle stash <name> --file <path>',
    inputSchema: {},
  },
  safe(async () => text(JSON.stringify(await listValues()))),
)

server.registerTool(
  'computer_upload_file',
  {
    title: 'Upload a file',
    description: "Copy a file from the user's machine into the computer. Returns the path inside the computer.",
    inputSchema: { ...identity, localPath: z.string(), remotePath: z.string().optional() },
  },
  safe(async (a) =>
    on(a, async (vm) => {
      const dest = a.remotePath ?? `${vm.home}/${basename(a.localPath)}`
      await vm.writeFile(dest, await Bun.file(a.localPath).arrayBuffer())
      return text(`uploaded to ${dest} (${await vm.sh(`stat -c %s ${JSON.stringify(dest)}`)} bytes)`)
    }),
  ),
)

server.registerTool(
  'computer_download_file',
  {
    title: 'Download a file',
    description: "Copy a file out of the computer onto the user's machine (e.g. something the browser downloaded, in ~/Downloads inside the computer).",
    inputSchema: { ...identity, remotePath: z.string(), localPath: z.string() },
  },
  safe(async (a) =>
    on(a, async (vm) => {
      await Bun.write(a.localPath, await vm.readFile(a.remotePath))
      return text(`downloaded ${a.remotePath} -> ${a.localPath}`)
    }),
  ),
)

server.registerTool(
  'computer_takeover',
  {
    title: 'Takeover',
    description:
      'Get a URL where the user can see and control the computer themselves - for logins, MFA, CAPTCHAs, or anything you should not do unattended. Tell the user what to do there, then wait. The URL works only for this computer, expires (default 30 minutes), is the only live one for it, and stops when the computer stops or is finished. While it is open the computer will not be retired. When the user is done, call computer_takeover_end.',
    inputSchema: { ...identity, reason: z.string(), minutes: z.number().int().min(1).max(240).optional() },
  },
  safe(async (a) => {
    const t = await svc.takeover(caller(a), a.computer, a.reason, { minutes: a.minutes })
    touchIdle(caller(a), svc.resolve(caller(a), a.computer))
    return text(`Ask the user to open ${t.url}\nReason: ${a.reason}\nViewer ${t.viewer.id}, valid until ${new Date(t.viewer.expires_at!).toISOString()}${t.viewer.revocable ? '' : ' (this backend cannot cut the URL itself; the computer stays protected from retirement until then)'}`)
  }),
)

server.registerTool(
  'computer_takeover_end',
  {
    title: 'End a takeover',
    description: 'The user is done at the viewer: revoke the takeover URL now so the computer can be finished or stopped. Without a viewer id it ends this computer\'s live takeover URLs.',
    inputSchema: { ...identity, viewer: z.string().optional() },
  },
  safe(async (a) => {
    const who = caller(a)
    const c = svc.resolve(who, a.computer)
    const ids = a.viewer ? [a.viewer] : svc.listViewers(who).filter((v) => v.computer_id === c.id).map((v) => v.id)
    const ended = ids.filter((id) => svc.revokeViewer(who, id))
    svc.ledger.dropActivity(c.id, 'takeover', actorName(who))
    return text(ended.length ? `ended ${ended.join(', ')}` : 'no live takeover URL for this computer')
  }),
)

const shutdown = () => {
  for (const t of idleTimers.values()) clearTimeout(t)
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await server.connect(new StdioServerTransport())
