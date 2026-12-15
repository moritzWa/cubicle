/**
 * Who is calling. See docs/ownership.md for the trust model.
 *
 * An agent proves its identity with a token. Tokens are issued by the CLI
 * (`cubicle agent token`), run by the agent in its own shell: the identity is
 * keyed to the harness session id found there (OPENCODE_SESSION_ID or
 * CLAUDE_CODE_SESSION_ID), so the same session always gets the same identity
 * back, including after a restart or a context compaction. An OpenCode subagent
 * resolves to its top-level session, so a parent and the subagents it spawns
 * share one identity and its computers; unrelated top-level sessions do not.
 *
 * The MCP server never trusts its own process identity or environment session
 * ids, because one server process can serve several sessions (OpenCode shares
 * MCP servers per directory, and lazy-mcp shims share them further). The token
 * comes from the tool call (agent_token) or, for a server dedicated to one
 * agent, from CUBICLE_AGENT_TOKEN in that server's environment.
 */
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SHARED, UNASSIGNED, type Ledger } from './ledger'

export type Caller = { kind: 'agent'; agentId: string } | { kind: 'admin' }

export const ADMIN: Caller = { kind: 'admin' }

export class IdentityError extends Error {}

function opencodeDbs(env: NodeJS.ProcessEnv): string[] {
  if (env.CUBICLE_OPENCODE_DB) return [env.CUBICLE_OPENCODE_DB]
  const data = env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  return [env.OPENCODE_DB, join(data, 'opencode', 'opencode.db')].filter((p): p is string => !!p && existsSync(p))
}

/**
 * The top-level OpenCode session above `id`, following parent_id in OpenCode's
 * own history database (read-only). Returns `id` itself for a top-level
 * session, or when the database or the row cannot be read.
 */
export function opencodeRootSession(id: string, env = process.env): string {
  for (const path of opencodeDbs(env)) {
    let db: Database | undefined
    try {
      db = new Database(path, { readonly: true })
      const q = db.query('SELECT parent_id FROM session_v2 WHERE id = ?')
      if (!q.get(id)) continue
      let cur = id
      for (let hops = 0; hops < 64; hops++) {
        const row = q.get(cur) as { parent_id: string | null } | null
        if (!row?.parent_id || row.parent_id === id) return cur
        cur = row.parent_id
      }
      return cur
    } catch {
      continue
    } finally {
      db?.close()
    }
  }
  return id
}

/**
 * What OpenCode knows about the session behind an agent id: its title, and
 * whether it is gone (archived). A session that cannot be found (not an
 * OpenCode identity, another database, unreadable) is never reported as gone.
 */
export function opencodeSessionInfo(agentId: string, env = process.env): { title: string | null; gone: boolean } {
  const m = /^opencode:(ses_[A-Za-z0-9]+)$/.exec(agentId)
  if (!m) return { title: null, gone: false }
  for (const path of opencodeDbs(env)) {
    let db: Database | undefined
    try {
      db = new Database(path, { readonly: true })
      const cols = (db.query("SELECT name FROM pragma_table_info('session_v2')").all() as { name: string }[]).map((c) => c.name)
      const row = db.query(`SELECT title${cols.includes('time_archived') ? ', time_archived' : ''} FROM session_v2 WHERE id = ?`).get(m[1]!) as any
      if (!row) continue
      return { title: row.title ?? null, gone: !!row.time_archived }
    } catch {
      continue
    } finally {
      db?.close()
    }
  }
  return { title: null, gone: false }
}

/** The session this shell belongs to, from the harness's environment. A subagent maps to its top-level session. */
export function sessionFromEnv(env = process.env): { id: string; key: string; via?: string } | null {
  if (env.OPENCODE_SESSION_ID) {
    const root = opencodeRootSession(env.OPENCODE_SESSION_ID, env)
    const s = { id: `opencode:${root}`, key: `opencode:${root}` }
    return root === env.OPENCODE_SESSION_ID ? s : { ...s, via: env.OPENCODE_SESSION_ID }
  }
  if (env.CLAUDE_CODE_SESSION_ID) return { id: `claude:${env.CLAUDE_CODE_SESSION_ID}`, key: `claude:${env.CLAUDE_CODE_SESSION_ID}` }
  return null
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/
const RESERVED = new RegExp(`^(${UNASSIGNED}|${SHARED}|admin)(:|$)`, 'i')

/** Issue (or return the existing) token for this session, or for an explicitly named agent. */
export function issueToken(ledger: Ledger, opts: { name?: string; label?: string; env?: NodeJS.ProcessEnv } = {}) {
  if (opts.name) {
    if (!NAME.test(opts.name)) throw new IdentityError(`bad agent name "${opts.name}"`)
    if (RESERVED.test(opts.name)) throw new IdentityError(`"${opts.name}" is reserved for computers no agent owns`)
    return ledger.issueAgent(opts.name, opts.label ?? opts.name, null)
  }
  const s = sessionFromEnv(opts.env)
  if (!s)
    throw new IdentityError(
      'no session id in this shell (OPENCODE_SESSION_ID or CLAUDE_CODE_SESSION_ID). Pass --name <agent> to name the identity yourself.',
    )
  return ledger.issueAgent(s.id, opts.label ?? s.id, s.key)
}

/** Resolve a tool call's caller. Agents only; the MCP server can never produce ADMIN. */
export function callerFromToken(ledger: Ledger, perCall: string | undefined, env = process.env): Caller {
  const envToken = env.CUBICLE_AGENT_TOKEN
  if (perCall && envToken && perCall !== envToken)
    throw new IdentityError('this Cubicle server is dedicated to another agent (CUBICLE_AGENT_TOKEN); the agent_token you passed does not match it')
  const token = perCall || envToken
  if (!token)
    throw new IdentityError(
      'no agent identity. Run `cubicle agent token` in your shell once and pass the printed token as agent_token on every computer_* call.',
    )
  const agent = ledger.agentByToken(token)
  if (!agent) throw new IdentityError('unknown agent_token. Run `cubicle agent token` in your shell to get yours.')
  return { kind: 'agent', agentId: agent.id }
}

export const actorName = (c: Caller) => (c.kind === 'admin' ? 'admin' : c.agentId)
