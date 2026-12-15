/**
 * Who is calling. See docs/ownership.md for the trust model.
 *
 * An agent proves its identity with a token. Tokens are issued by the CLI
 * (`cubicle agent token`), run by the agent in its own shell: the identity is
 * keyed to the harness session id found there (OPENCODE_SESSION_ID or
 * CLAUDE_CODE_SESSION_ID), so the same session always gets the same identity
 * back, including after a restart or a context compaction.
 *
 * The MCP server never trusts its own process identity or environment session
 * ids, because one server process can serve several sessions (OpenCode shares
 * MCP servers per directory, and lazy-mcp shims share them further). The token
 * comes from the tool call (agent_token) or, for a server dedicated to one
 * agent, from CUBICLE_AGENT_TOKEN in that server's environment.
 */
import { UNASSIGNED, type Ledger } from './ledger'

export type Caller = { kind: 'agent'; agentId: string } | { kind: 'admin' }

export const ADMIN: Caller = { kind: 'admin' }

export class IdentityError extends Error {}

/** The session this shell belongs to, from the harness's environment. */
export function sessionFromEnv(env = process.env): { id: string; key: string } | null {
  if (env.OPENCODE_SESSION_ID) return { id: `opencode:${env.OPENCODE_SESSION_ID}`, key: `opencode:${env.OPENCODE_SESSION_ID}` }
  if (env.CLAUDE_CODE_SESSION_ID) return { id: `claude:${env.CLAUDE_CODE_SESSION_ID}`, key: `claude:${env.CLAUDE_CODE_SESSION_ID}` }
  return null
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/
const RESERVED = new RegExp(`^(${UNASSIGNED}|admin)(:|$)`, 'i')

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
