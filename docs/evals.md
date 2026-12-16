# Benchmarks

Three benchmarks and a login, **38 of 41 tasks passed**, all reproducible from this repo. These runs used the E2B backend, before the local Cua QEMU default.


Start with the login, end to end:

```bash
bun test/e2e-login.ts   # deploys a test site into the computer, signs in, exits 0 on success
```

And [MiniWoB++](https://github.com/Farama-Foundation/miniwob-plusplus), 130 browser
tasks with scored rewards, driven by Claude Code through these tools and nothing else:

```bash
bun evals/setup-miniwob.ts    # once: clone the tasks into the computer, serve them
bun evals/miniwob.ts          # 24 tasks, about 20 minutes
bun evals/miniwob.ts click-pie,terminal,drag-items
```

**22 of 24 passed**, median 46 seconds per task, on Claude Opus 5 with no screenshots
needed for most of them:

| | |
|---|---|
| passed | click-button 0.97, enter-text 0.96, click-checkboxes 0.96, click-tab-2 0.96, login-user 0.96, use-autocomplete 0.96, click-dialog-2 0.97, simple-algebra 0.96, click-pie 0.96, drag-items 0.96, copy-paste 0.96, count-shape 0.96, use-slider 0.95, tic-tac-toe 0.95, scroll-text 0.94, click-collapsible-2 0.90, enter-date 0.86, click-shades 0.67, choose-date-easy 0.63, terminal 0.58, search-engine 0.55, guess-number 0.27 |
| failed | book-flight (long multi-step booking; hard for every agent), email-inbox-forward-nl (solved, but reward 0.16 after the time penalty) |

Rewards are time-scaled, so a low score means slow rather than wrong.

And [WebVoyager](https://github.com/MinorJerry/WebVoyager), the same thing on live
websites, where a second Claude call grades the answer against the final screenshot:

```bash
bun evals/webvoyager.ts
bun evals/webvoyager.ts "GitHub--0,ESPN--0"
```

**9 of 10 passed**: arXiv, Wolfram Alpha, Hugging Face, GitHub, BBC News, Apple, ESPN,
Google Search, Coursera. The failure is Cambridge Dictionary, which serves a Cloudflare
challenge. That is what `computer_takeover` is for: solve it once by hand and the
session persists.

And a desktop set, because none of the above leaves the browser:

```bash
bun evals/desktop.ts
```

**7 of 7 passed**: create a folder and rename a file in Thunar, type and save in
Mousepad, open the Terminal app and make a file with it, extract a zip with the
graphical archive manager, build a sum in LibreOffice Calc and save it as CSV, and
chmod +x through Thunar's Properties dialog. The agent is given every tool except
`computer_shell`, so it has to drive the GUI; setup and checking run over the shell
from the harness, so each task is pass/fail with no judge.

The evals paid for themselves: they found five real bugs, all fixed. `computer_page`
ignored div-built UIs, leaked the browser's own toolbar into the page listing, and
repeated each piece of text once per node down the tree. There was no way to drag.
And `computer_navigate` slept a fixed three seconds, so slow pages were read
half-loaded and reported as down.

The three failures: one Cloudflare challenge, one long multi-step flight booking, and
one task solved so slowly the time-scaled reward fell to 0.16.

