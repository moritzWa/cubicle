# Ownership and identity

A computer either belongs to exactly one agent, or it is shared. An agent
can own several computers. The server, not the prompt, enforces this:

- An agent lists its own computers plus the shared ones (`computer_list`),
  never another agent's own computers.
- Every tool call resolves the computer among the caller's own and the shared
  ones. Another agent's own computer gets the same "No computer ... among
  yours" answer as a name that does not exist, so agents cannot discover each
  other by probing.
- Ownership and claims are checked again after the per-computer lock is
  taken, so a change while a call waits is honored.
- An agent that needs a computer and has none makes one with
  `computer_create`. Nobody has to give it one.
- Changing ownership is manual: `cubicle reassign <computer> <agent>` in a
  terminal. There is no MCP tool for it, nor for share, restore, recreate,
  backup or erase.

## Shared computers

A shared computer (owner `shared`) is one every agent may use, one at a time,
such as an adopted VM holding the user's signed-in browser. It works like a
lease:

- Any tool call on a free shared computer claims it for the caller.
  `computer_claim` does the same explicitly, and with `wait_seconds` waits
  for the current holder.
- The claim is exclusive. Every action renews it. It ends with
  `computer_release`, after 15 minutes without actions
  (`CUBICLE_CLAIM_IDLE_MS`), or when the holding OpenCode session is
  archived.
- While another agent holds it, every call answers "<computer> is busy: held
  by <session title> (<agent>) since <time> ... ~N min". Nothing is stolen
  and nothing waits silently: the busy check runs before the call queues, so
  the holder's running action is never interrupted.
- Claims live in the ledger (`claims` table), so they survive a server
  restart and are shared between server processes.
- A subagent has its top-level session's identity, so it holds the same
  claim as its parent.
- A computer is used by name when it is shared: a call without `computer`
  only ever picks one of the caller's own computers.
- Agents can never erase a shared computer. Stop needs the claim.
- `cubicle share <computer> [--holder <agent>]` makes a computer shared;
  `--holder` keeps whoever uses it now holding it, so migrating a computer
  in use does not interrupt that agent. `cubicle release <computer>` ends any
  claim. `cubicle reassign <computer> <agent>` makes it private again.

Actions on different computers run in parallel. Actions on one computer are
serialized: an in-process queue per computer, plus a lease row in the ledger so
two server processes (or the CLI) never interleave on the same VM. A crashed
holder's lease expires after five minutes.

## Adopted computers

`cubicle adopt <cua-id> --name <name> [--profile <guest path>] [--sites a,b]`
registers a VM Cubicle did not make (for example one holding a signed-in
browser profile) exactly as it is. It reads the VM's state and identity and
never starts, stops, renames, recreates or writes to it. There is no MCP tool
for it.

- Adopted computers start out shared: every agent sees them and claims them
  when needed. `--owner <agent>` makes one private to that agent, and
  `--owner unassigned` hides it from every agent. No agent identity can be
  named `shared`, `unassigned` or `admin`.
- `erase` and `recreate` refuse an adopted computer unless the admin adds
  `--force-adopted`. Agents can never pass it.
- The Cua backend's name guard (`cubicle-*`) still applies to everything
  Cubicle creates; only adopted computers are let through it, and only for
  stop, backup and a forced erase.
- `cubicle backup-register <computer> <dir>` records a backup made outside
  Cubicle, such as the copy taken before adopting.
- macOS VMs (Cua's Lume runtime) are adopted the same way and are never
  deleted by Cubicle; see [macos.md](macos.md).

## How an agent proves who it is

MCP server processes are often shared: OpenCode runs one MCP server per
directory for all sessions there, and the lazy-mcp shim shares them further.
So the server never uses its own process identity or any session id in its own
environment.

Instead every agent carries a token:

1. The agent runs `cubicle agent token` in its own shell. The CLI reads the
   harness session id from that shell (`OPENCODE_SESSION_ID`, else
   `CLAUDE_CODE_SESSION_ID`) and returns that session's token, creating the
   identity `opencode:<session id>` on first use. Running it again in the
   same session returns the same token, so an agent gets its identity back
   after a restart or a context compaction, and keeps its computers.
   An OpenCode subagent gets its top-level session's identity: the CLI
   follows `parent_id` in OpenCode's history database (`OPENCODE_DB`, read
   only) up to the root session. A parent and its subagents therefore share
   computers, and two unrelated top-level sessions still never see each
   other's. If the database cannot be read, the subagent gets its own
   identity. A workstream that continues across top-level sessions uses a
   named identity instead: `cubicle agent token --name <workstream>`.
2. The agent passes the token as `agent_token` on every `computer_*` call.
3. For a server dedicated to one agent (one MCP process per agent), set
   `CUBICLE_AGENT_TOKEN` in that server's environment instead. A call that
   passes a different token is then refused.

Clients without a shell (for example a chat app) use a named identity:
`cubicle agent token --name chatgpt`, then the dedicated-server setup.

Tokens are 256-bit random strings. The ledger stores them in `ledger.db`
(mode 0600). They never appear in `ledger.json`.

## What this protects against, honestly

It stops mistakes and well-behaved agents from crossing over: an agent that
follows the API can only reach its own computers, a confused agent cannot pick
up another session's VM by name, and nothing gets silently shared because two
sessions use one MCP process.

It does not stop a hostile process running as the same macOS user. Every
agent on this Mac runs as the same Unix user, so any of them could read
`~/.cubicle/ledger.db`, run `cubicle agent token` with another session's id
in its environment, or call the `cua` CLI directly against any VM. Spoofing
takes a deliberate act (setting someone else's session id, or reading the
database), which is what "non-trivial" means here, not impossible. Real
isolation between agents needs separate Unix users or a separate machine per
agent, with the ledger owned by a service user.

## Reconnect, never replace

- A stopped computer is booted again, the same VM from its own disk.
- If its VM is missing or unreachable, the call fails with
  `existing computer unavailable: "<name>" (<id>, <cua ref>)`. The ledger
  marks it `unavailable`. Cubicle never makes a replacement on its own.
- If a different VM appears under the same Cua name (checked with the VM's
  creation time and image digest), the call fails the same way.
- New computers only come from an explicit `computer_create` or
  `cubicle create`.
- Stop, recreate and erase are separate: `stop` powers off and keeps the
  disk; `recreate` (CLI) backs up, deletes the VM and restores the disk onto a
  new VM under the same Cubicle id; `erase` (CLI) deletes the VM and its disk
  and needs the computer's id or name repeated with `--confirm`. Backups are
  never deleted by erase.
