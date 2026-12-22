<div align="center">

<img src="docs/logo.svg" alt="cubicle" width="420">

**A computer for your coding agent. Already logged in as you.**

An MCP server that gives every Claude Code, Codex, Cursor or OpenCode agent its own
computer. It signs in from your 1Password without seeing the passwords, browses from your
home IP, and card details need your Touch ID.

[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![evals](https://img.shields.io/badge/evals-38%2F41-brightgreen)](docs/evals.md)
[![status](https://img.shields.io/badge/status-early-orange)](DESIGN.md)
[![runtime](https://img.shields.io/badge/runtime-bun-black)](https://bun.sh)

**[Website](https://moritzwa.github.io/cubicle/)** · [Quickstart](#quickstart) · [1Password setup](#recommended-setup-1password-and-you-approve-payments) · [Local or cloud](#local-or-cloud) · [Compared](#how-it-compares)

| benchmark | score | what it covers |
|---|---|---|
| [MiniWoB++](docs/evals.md) | **22/24** | browser widgets, scored rewards |
| [WebVoyager](docs/evals.md) | **9/10** | live websites, judged on the final screenshot |
| [desktop](docs/evals.md) | **7/7** | files, editor, terminal, archives, LibreOffice |
| [vs raw Cua Spaces](#against-raw-cua-spaces) | **3/3** vs 1/3 | same agent, same tasks: web, stay logged in, isolation |

<img src="docs/demo.gif" width="800" alt="Grok Bot compared with Cubicle, then an OpenCode agent signs in from 1Password on the computer it drives, the model seeing only pasted">

</div>

## Why Cubicle

- **Its own computer.** Every agent gets its own VM. Other agents can't see it or touch it.
- **Log in once.** Browser profiles survive sleep, restarts and archive. The next session starts signed in.
- **Disposable computers, durable logins.** `computer_create(identity, project)` starts a computer from a saved, encrypted copy of a browser identity and a project folder; `computer_finish` saves them and deletes the VM. Parallel computers each get their own copy.
- **Reconnect, never replace.** A new session gets the same computer back. If that VM is broken, Cubicle says so instead of handing over a fresh, empty one.
- **Share on purpose.** A shared computer, such as one with your own signed-in browser, is claimed by one agent at a time.

When a page needs a human, like a Cloudflare check or a CAPTCHA, `computer_takeover` opens the
same desktop in the Cua viewer. You clear it, the agent carries on. Works with any MCP client: Claude Code,
Codex, Cursor, OpenCode.

## Recommended setup: 1Password, and you approve payments

This is how we run our own agents.

1. **Put the logins agents may use in their own vault**, say "Agents", with the TOTP secret
   on each item. Give a [1Password service account](https://developer.1password.com/docs/service-accounts/)
   read access to that vault only, and start the MCP server with its token
   (`OP_SERVICE_ACCOUNT_TOKEN`). Routine sign-ins then need no Touch ID.
2. **The agent never sees a secret.** It clicks the field and calls
   `computer_paste({ from: "1password", field: "password" })`, then `field: "otp"`.
   Cubicle picks the item whose URL matches the page's domain, types the value, and the
   model gets back only `{ status: "pasted", label, chars }`. A password only goes into a
   password field. No item for the domain means refused, which also stops phishing pages.
3. **Card details need your Touch ID.** Keep cards and bank logins in a vault the service
   account cannot read, say "Finance". At checkout the agent calls
   `computer_paste({ from: "1password", field: "card_number" })`, then `card_expiry` and
   `card_cvc`. The first reads the card through the 1Password app, never the service
   account, so your Mac asks for Touch ID once for that checkout, naming the card and the
   site. The rest reuse that approval for 2 minutes on the same site. Say no
   and the agent gets `{ status: "denied" }` with nothing typed. Approve and it gets
   `{ status: "pasted", label, chars, approved: "touch_id" }`; the number never reaches the
   model. Every ask, approval and denial is in `cubicle events`.

Without a service account, `op` asks for Touch ID through the 1Password app instead; a
locked vault comes back as `needs_human` rather than hanging. Details: [secrets](docs/secrets.md).

## Local or cloud

- **On your Mac (default).** Each computer is a QEMU VM. Its traffic leaves through your
  Mac, so sites see your normal home IP instead of a datacenter one. No account, no bill.
  Two ways to run that VM, chosen with `cubicle backend` (or `CUBICLE_BACKEND`):
  `cua-qemu` (default today) uses the Cua CLI and Cua Spaces; `qemu` runs QEMU/HVF directly with
  no Cua software at all, an image Cubicle builds, SSH and a noVNC viewer, and a guest that cannot
  reach your Mac or LAN ([how](docs/backend-qemu.md)). `cubicle doctor` shows which backend each
  computer uses and what still needs Cua. New computers stay on `cua-qemu` until you switch.
- **In the cloud (optional).** `CUBICLE_BACKEND=e2b` runs the same tools on an
  [E2B](docs/e2b.md) desktop sandbox, so their work doesn't run on your Mac. Their browser
  traffic goes out through your Mac by default (an outbound tunnel the Mac opens), so
  sites see your home IP, and browsing pauses while the Mac sleeps. It never falls back to
  the datacenter IP. `cubicle egress <computer> direct` opts a computer out.
  [How it works](docs/egress.md).

A home IP is not a guarantee against bot checks. It just means sites see the same address
you browse from.

## Quickstart

You need macOS on Apple Silicon (the only setup tested), [Bun](https://bun.sh), the
[cua](https://cua.ai) CLI and QEMU (`brew install qemu`). Each computer takes about
1 GB of disk and 3 GB of RAM while it runs.

```bash
git clone https://github.com/moritzWa/cubicle && cd cubicle
bun install
bun bin/cubicle.ts doctor                  # checks cua and qemu

claude mcp add cubicle -- bun $PWD/bin/mcp.ts
```

Agents do the rest themselves: each runs `cubicle agent token` once and passes the token on
every call. Then ask for something behind a login. The first time, the agent hands you a
takeover link. After that it starts signed in.

## Skill for your agent

[skills/cubicle-accounts](skills/cubicle-accounts/SKILL.md) teaches an agent how to work in
your accounts: reuse named browser profiles, wait for shared computers, paste passwords,
codes and cards through `computer_paste`, hand CAPTCHAs to you with `computer_takeover`
and check back by itself, and verify results on the page. Install it for Claude Code,
OpenCode and Codex:

```bash
bun bin/cubicle.ts skill install          # or copy skills/cubicle-accounts into your skills folder
```

## How it works

```text
  your Mac
  ------------------------------------------------------------------------

  Claude Code / Codex / Cursor / OpenCode
        |
        |  MCP over stdio: computer_page, computer_click, computer_paste, ...
        v
  cubicle MCP server ---- ledger: who owns which computer, who holds a claim
        |
        |  cua CLI
        v
  +--------------------+  +--------------------+  +-----------------------+
  | agent A's computer |  | agent B's computer |  | shared computer       |
  | Linux VM (QEMU)    |  | Linux VM (QEMU)    |  | Linux or macOS (Lume) |
  | Chromium profiles  |  | Chromium profiles  |  | claimed one at a time |
  +--------------------+  +--------------------+  +-----------------------+
        ^
        |  computer_takeover: the same desktop (noVNC on 127.0.0.1 for the qemu backend, the Cua viewer for cua-qemu)
  your browser
```

Everything runs on your Mac. The server checks ownership on every call, so an agent asking
for someone else's computer gets the same "No computer among yours" as for one that does
not exist. Forms are read from the accessibility tree, and input goes through `xdotool`,
so sites see a real user. `computer_paste` types a 1Password item into a field without
the model seeing it ([secrets](docs/secrets.md)).

A computer sleeps after 1 hour without a tool call and boots on the next one. After 14
days unused it is archived: its browser profiles are saved encrypted and the VM is
deleted. Using its name restores it. Profiles also get a nightly encrypted backup.
A computer made from an identity or project is saved and deleted by `computer_finish` when its
task is done (see [lifecycle](docs/lifecycle.md)); idle alone never deletes one.
Details: [lifecycle](docs/lifecycle.md), [ownership](docs/ownership.md),
[browser profiles](docs/browser-profiles.md), [backups](docs/recovery.md),
[macOS computers](docs/macos.md). [E2B](docs/e2b.md) cloud sandboxes still work as an
optional backend (`CUBICLE_BACKEND=e2b`).

## How it compares

Checked against each product's docs on 2026-12-15.

| | Cubicle | [Grok Bot](https://docs.grok.com/grok-bot) | [Cua Spaces](https://spaces.cua.ai) | [Browserbase](https://www.browserbase.com) |
|---|---|---|---|---|
| who drives it | your coding agent over MCP, any model | Grok Bot's own agent, no model picker | your agents through Cua's tools, and you | your code (Playwright, Stagehand) |
| price | free, Apache-2.0 | X Subscription Premium or higher | free plan, Pro from $15/mo | free tier, then $20 or $99/mo plus usage |
| runs on | a VM on your Mac, or E2B | xAI's cloud | your Mac, your machines, your cloud | Browserbase's cloud, browser only |
| IP that sites see | your home IP (local, and E2B through your Mac) | shared datacenter IPs, or routed through your desktop | the machine it runs on | datacenter, or residential proxies at $12/GB |
| 1Password | your `op` CLI, any account type, model sees only `pasted` | personal and Family accounts, you approve each login | Teleport signed-in apps with Touch ID | Agentic Autofill |
| payments | card details need your Touch ID, once per checkout | a saved card pays without asking; don't save it to approve each one | not covered | not covered |
| one agent per computer | yes, others get "not found" | one computer shared by all your Bots | every agent on your account sees every Space | one browser per session |
| reach it from your phone, Slack, X | no | yes | no | no |

Grok Bot is the better pick if you want an assistant you message from your phone, or a
cloud computer on your own IP today. Cubicle is for agents you already run in a terminal.

## Against raw Cua Spaces

Cubicle runs on Cua VMs, so could an agent just use the raw Cua Spaces MCP tools? We gave
a real OpenCode agent (`gpt-6.1-sol`) the same tasks both ways and checked every result
from inside the VM.

| task | Cubicle | raw Cua Spaces MCP tools |
|---|---|---|
| save the top 5 Hacker News titles, 3 runs | 3/3, 31-44 s, 6 tool calls, ~160k input tokens | 3/3, 50-65 s, 12-17 tool calls, 385-595k tokens |
| log in, stop the computer, check from a new session | passed | 0/2: the home directory was gone after the stop |
| a second agent tries to read the first agent's file | refused | allowed: it listed all ~38 Spaces and read the file |
| host disk per computer | ~0.8 GB | ~0.03 GB |

The samples are small: 3 runs, 2 or 3 login pairs, 1 isolation run, one machine and one
model. Persistence costs disk. Method, prompts and harness:
[evals/agent-comparison](evals/agent-comparison/README.md).

## Tools

| tool | what it does |
|---|---|
| `computer_list`, `computer_create` | your own computers plus shared ones; making a new one is always explicit |
| `computer_claim`, `computer_release` | take or hand back a shared computer |
| `computer_page` | the URL plus every interactive element with its screen coordinates, read from the accessibility tree |
| `computer_screenshot` | a PNG of the screen |
| `computer_click`, `computer_type`, `computer_key` | OS-level input, so pages see a real user |
| `computer_drag` | press, move, release: drag-and-drop, sliders, selecting text |
| `computer_navigate` | open a URL |
| `computer_shell` | run a command in the computer |
| `computer_browser`, `computer_profile_note` | pick a named persistent Chromium profile; record what it is signed into |
| `computer_paste` | type a secret into the focused field without the model seeing it; cards need your Touch ID |
| `computer_stash_list` | names of locally stashed values, never the values |
| `computer_upload_file`, `computer_download_file` | move files between your Mac and the computer |
| `computer_takeover`, `computer_takeover_end` | a short-lived URL (30 minutes by default) where you drive the same desktop yourself; it is revocable, ends with the computer, and keeps the computer from being retired while open |
| `computer_stop` | shut down, keeping disk and logins; the next call boots the same VM |
| `identity_list`, `identity_create`, `identity_grant` | saved browser identities and project workspaces you may use; make one; let another agent use it |
| `computer_checkpoint` | save this computer's identity and `~/work` as a new generation, keep the computer |
| `computer_finish` | task done: save identity and `~/work`, verify, delete the computer. Idempotent |
| `computer_lease` | hold or drop an execution lease so a running computation is not retired |

You manage computers from the CLI: `cubicle computers`, `share`, `release`, `reassign`,
`backup`, `restore`, `erase`. Run `bun bin/cubicle.ts` for the full list.

## What this is not

There is no agent loop here. Cubicle is the computer; your MCP client does the thinking.
There is no hosted service and no account. [DESIGN.md](DESIGN.md) has the decisions and
the designed-but-unbuilt parts.

## Layout

```text
bin/mcp.ts                the MCP server
bin/cubicle.ts            computers, ownership, backups, lifecycle, doctor, stash
src/service.ts            ownership, per-computer locks, reconnect-never-replace
src/backend/              local Cua QEMU (default), direct QEMU (qemu, no Cua), Lume macOS, E2B, and a fake for tests
src/lifecycle.ts          sleep, archive, nightly backups
vmagent/                  runs inside the computer: accessibility reader, cubicle-browser
evals/                    benchmarks and the comparison against raw Cua Spaces
evalsite/                 a login site with TOTP, for deterministic tests
site/                     the website (GitHub Pages)
```

Apache-2.0.
