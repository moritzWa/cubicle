<div align="center">

<img src="docs/logo.svg" alt="cubicle" width="420">

**A computer for your coding agent. Already logged in as you.**

An MCP server that gives every agent its own cubicle: a Linux computer on your Mac whose
desk stays as the agent left it, with your logins and its files.

[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![evals](https://img.shields.io/badge/evals-38%2F41-brightgreen)](docs/evals.md)
[![status](https://img.shields.io/badge/status-early-orange)](DESIGN.md)
[![runtime](https://img.shields.io/badge/runtime-bun-black)](https://bun.sh)

**[Website](https://moritzwa.github.io/cubicle/)** · [Quickstart](#quickstart) · [How it works](#how-it-works) · [vs raw Cua Spaces](#against-raw-cua-spaces)

| benchmark | score | what it covers |
|---|---|---|
| [MiniWoB++](docs/evals.md) | **22/24** | browser widgets, scored rewards |
| [WebVoyager](docs/evals.md) | **9/10** | live websites, judged on the final screenshot |
| [desktop](docs/evals.md) | **7/7** | files, editor, terminal, archives, LibreOffice |
| [vs raw Cua Spaces](#against-raw-cua-spaces) | **3/3** vs 1/3 | same agent, same tasks: web, stay logged in, isolation |

<img src="docs/demo.gif" width="800" alt="Claude Code on the left, the computer it drives on the right">

</div>

## Why Cubicle

- **Its own computer.** Every agent gets its own VM. Other agents can't see it or touch it.
- **Log in once.** Browser profiles survive sleep, restarts and archive. The next session starts signed in.
- **Reconnect, never replace.** A new session gets the same computer back. If that VM is broken, Cubicle says so instead of handing over a fresh, empty one.
- **Share on purpose.** A shared computer, such as one with your own signed-in browser, is claimed by one agent at a time.

When a page needs a human, `computer_takeover` opens the same desktop in the Cua viewer.
You clear the CAPTCHA, the agent carries on. Works with any MCP client: Claude Code,
Codex, Cursor, OpenCode.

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
        |  computer_takeover: the same desktop in the Cua viewer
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
Details: [lifecycle](docs/lifecycle.md), [ownership](docs/ownership.md),
[browser profiles](docs/browser-profiles.md), [backups](docs/recovery.md),
[macOS computers](docs/macos.md). [E2B](docs/e2b.md) cloud sandboxes still work as an
optional backend (`CUBICLE_BACKEND=e2b`).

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
| `computer_paste` | type a secret into the focused field without the model seeing it |
| `computer_stash_list` | names of locally stashed values, never the values |
| `computer_upload_file`, `computer_download_file` | move files between your Mac and the computer |
| `computer_takeover` | a URL where you drive the same desktop yourself |
| `computer_stop` | shut down, keeping disk and logins; the next call boots the same VM |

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
src/backend/              local Cua QEMU (default), Lume macOS, E2B, and a fake for tests
src/lifecycle.ts          sleep, archive, nightly backups
vmagent/                  runs inside the computer: accessibility reader, cubicle-browser
evals/                    benchmarks and the comparison against raw Cua Spaces
evalsite/                 a login site with TOTP, for deterministic tests
site/                     the website (GitHub Pages)
```

Apache-2.0.
