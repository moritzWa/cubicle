# macOS computers (Lume)

Cubicle manages macOS VMs that run on Cua's Lume runtime (Apple
Virtualization) the same way it manages its Linux VMs, with these limits in v1:

- **Adopt only.** Make the VM with cua (`cua sb create macos --runtime lume`),
  then `cubicle adopt <cua name> --name <computer name>`. A Lume VM is detected
  from Cua's record (`runtime_type: lume`), so `--backend cua-lume` is optional.
  Adoption reads the VM's state and identity only: it never starts, stops,
  copies or moves it. The disk stays in Lume's bundle (`~/.lume/<name>`), so
  blocks two VMs share as APFS clones stay shared.
- **Shared and claimed.** Like any adopted computer it starts out shared:
  agents see it in `computer_list` and claim it with any tool call or
  `computer_claim`; one agent at a time.
- **Raw cua users count as holders.** A session that drives the VM directly
  through cua holds a lease in `~/.local/state/space-lease/leases.json`
  (`~/.claude/scripts/space-lease.py`). While another session's lease is live,
  Cubicle answers busy instead of claiming the VM, and the sweep does not sleep
  it. `computer_claim` with `wait_seconds` waits such a lease out too.
- **Start, stop, sleep.** A tool call on a stopped or suspended Mac boots or
  resumes it (up to 6 minutes for the guest to answer). `computer_stop` syncs
  the guest disk and powers off. The lifecycle sweep sleeps an idle Mac by
  **suspending** it (`cua sandbox suspend`: Lume saves its memory into the
  bundle and frees the host RAM; the next call resumes where it was), falling
  back to a stop if suspend fails.
- **Never deleted.** `create`, `destroy` and `restore` refuse for macOS VMs,
  so `cubicle erase` fails even with `--force-adopted`; delete one with cua
  yourself if you mean it. The sweep never archives adopted computers.
- **Backup.** `cubicle backup <computer>` stops (or uses the suspended state
  of) the VM and writes APFS clones of every file in its bundle (disk.img,
  nvram.bin, config.json, the saved memory) plus a manifest. A clone costs
  almost no disk until the VM writes; it is not off-machine recovery.
  Restoring is by hand in v1 (copy the files back into `~/.lume/<name>`).
- **Desktop tools.** `computer_shell` (user lume), `computer_screenshot`,
  `computer_click`, `computer_drag`, `computer_type`, `computer_key` (the
  same chord names as on Linux: `cmd+space`, `Return`) and `computer_takeover`
  work; input goes to the guest's cua-spacesd with its token in the
  environment, never on a command line. The browser tools (`computer_browser`,
  `computer_page`, `computer_navigate`, `computer_paste`) are Linux-only and
  say so; on a Mac open apps and URLs with `computer_shell` (`open -a Safari URL`).
