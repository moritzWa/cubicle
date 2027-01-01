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

## Direct Lume backend (`lume-direct`)

A second macOS backend that needs no Cua Spaces app, no `cua` CLI, no
`~/.cua` records and no cua-spacesd in the guest. The Cua-based backend
(`cua-lume`, above) stays as the rollback path; nothing switches by itself.
Adopt a VM onto it explicitly with `cubicle adopt <vm> --backend lume-direct`
(or set `CUBICLE_LUME_DIRECT=1` so adopt picks it for macOS bundles), or move an
already adopted Mac with the gated cutover below.

What it uses, and its licence (checked against upstream legal/LICENSING.md on
Dec 22: Lume and Cua Driver are MIT; Spaces, cua-spacesd and the viewer crates
are FSL and are not used):

| Job | How |
| --- | --- |
| Status, identity | `lume get <vm> --format json`; identity is a hash of the bundle's `config.json` machineIdentifier and macAddress (`lume:<24 hex>`), not Cua's record |
| Start | `lume run <vm> --display none --detach`, or `POST /lume/vms/<vm>/run` on a reachable `lume serve` (`CUBICLE_LUME_URL`, default `http://127.0.0.1:7777`; `CUBICLE_LUME_START=cli` forces the CLI). A saved state resumes. The boot waits on agent-bouncer, then for an IP and an ssh answer (6 minutes) |
| Stop | `sync` in the guest, then `lume stop <vm> --timeout 60` (`--force` after 90 s) |
| Sleep | `POST /lume/vms/<vm>/suspend`. Lume can only suspend a VM that its own server process runs, so start goes through `lume serve` whenever one answers; a VM started with `lume run --detach` falls back to a plain stop |
| Shell, files | Plain SSH with a managed per-VM Cubicle key, or `CUBICLE_LUME_SSH_KEY`. BatchMode and strict host-key checking use a pinned guest host key and a stable VM alias, not the changing NAT address. Without a key, falls back to `lume ssh` and `lume cp`; `lume cp` failed on the tested guest, so set up the key before acceptance. Typed text, clipboard text and file contents never go on a command line |
| Screenshot, click, drag, type, key | the guest's Cua Driver: `cua-driver call get_desktop_state`, `click`, `drag`, `type_text`, `press_key` (chords carry `modifiers`; Driver 0.91 dropped `hotkey`), all with `scope: "desktop"`, over that ssh. Chords use the same names as on Linux (`cmd+space`, `Return`); a lone character such as `@` is typed as text |
| Backup | the same APFS clone of the bundle as above; the manifest carries the Lume identity |
| Viewer | Lume's VNC server (see below) behind a `VncViewer` |
| Binary | `CUBICLE_LUME_BIN`, else `lume` on PATH, else the newest `~/.cua/runtimes/lume/*/lume` (only the binary is taken from there) |

Never created, restored or deleted, as before: only adopted VMs are touched,
and `create`, `restore`, `destroy` refuse.

### Guest setup (checked, never done silently)

The guest needs Remote Login (`lume` user, password `lume` on Cua's images),
and the **standalone** Cua Driver, because the images' cua-spacesd is not used.
`cua-driver permissions status --json` in the guest must report
`accessibility: true` and `screen_recording: true`
(`transport.driverStatus()` does this). If `~/.local/bin/cua-driver` is missing
in the guest, install it from the guest's own desktop (the grants are
interactive and must be done there, not over ssh):

1. `/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"`
2. `~/.local/bin/cua-driver permissions grant`, then approve Accessibility and Screen Recording for CuaDriver.
3. `cua-driver list_apps '{}'` and `cua-driver call get_desktop_state '{}'`: approve "controlling System Events" and Tahoe's direct screen-capture prompt. Rerun both until they finish with no prompt.
4. `cua-driver permissions status --json` shows `source.attribution: "driver-daemon"`.

The remote path is the one Cua documents (vms-and-remote guide: guest daemon,
host drives it over ssh, the guest app keeps its permission identity).

While holding an exclusive Cubicle claim on an already-running adopted shared
Mac, run `bun bin/lume-ssh-setup.ts <computer name>`. This explicit setup adds
one public key to the guest, pins its SSH host key through the existing Lume
connection, and verifies a plain SSH round trip. It never starts, stops or
switches the backend. The private key, pinned hosts file and immutable VM
identity binding live under `~/.cubicle/ssh/<name>/`. Reusing that name for a
different VM fails closed. Existing setup directories are not overwritten.

For a manually supplied `CUBICLE_LUME_SSH_KEY`, supply a pinned
`CUBICLE_LUME_SSH_KNOWN_HOSTS` file (defaults to `<key>.known_hosts`) containing
the guest key under alias `cubicle-lume-<vm name>`. Missing pins refuse the
connection. `CUBICLE_LUME_SSH_USER` and `CUBICLE_SSH_BIN` remain configurable.
Desktop mouse operations use foreground delivery inside the isolated guest;
typed arguments reach Cua Driver over stdin, not process arguments.

The signed Driver app must start at guest login, not just during installation.
Inside the guest, install a user LaunchAgent at
`~/Library/LaunchAgents/com.cubicle.driver-login.plist` with label
`com.cubicle.driver-login`, `RunAtLoad: true`, and `ProgramArguments`
`["/usr/bin/open", "-g", "-j", "/Applications/CuaDriver.app"]`.
Validate with `plutil -lint`, then load with
`launchctl bootstrap gui/$(id -u) <plist path>`. Do not overwrite an existing
entry without inspecting it. This starts the signed app, preserving its TCC
identity; it does not start a host daemon. Direct-backend boot waits for
`cua-driver call list_apps` after SSH is ready, because Remote Login can
answer before the login app is running. It retries only the missing-daemon
startup error, not permission or policy failures.

### Viewer and clipboard

Lume's VNC server is Apple's Virtualization framework VNC server
(`_VZVNCServer`) with VNC password authentication; Lume starts it on every
run (`--vnc enabled`, random passphrase, auto port) and reports
`vnc://:<passphrase>@127.0.0.1:<port>` in `lume get`. Cubicle passes no
password on any command line: it reads the one Lume made. VNC authentication
only uses the first 8 characters of the password and the server's bind address is
not documented, so never expose the port: the takeover viewer must be a
short-lived proxy on this Mac that holds the password itself.

`src/backend/viewer.ts` is that seam (`VncViewer`, `setVncViewer`). The noVNC
proxy is shared with the Linux backend and is wired into the service. It keeps
the VNC password on the host and checks the viewer's Host and Origin. Tunnels
must preserve the viewer port, not rewrite it. Clipboard: Lume's own
clipboard sync (`--clipboard`) is a host-side ssh watcher that mirrors this
Mac's pasteboard into the guest, so Cubicle does **not** enable it. Whether
`_VZVNCServer` negotiates RFB cut-text has not been tested against a running
guest; the fallback that does not depend on it is
`transport.setClipboard(text)` / `getClipboard()`, which use `pbcopy`/`pbpaste`
over ssh (the mechanism Lume's own watcher uses).

### Real acceptance and remaining gate

Direct transport acceptance passed on one existing macOS 26.5.2 guest with
Lume 0.7.0 and standalone Cua Driver 0.84.1: screenshot, binary file round
trip, clipboard restoration, native click/drag, select-all, Unicode typing and
Save. The six gated transport tests passed with `CUBICLE_CUA_BIN=/nonexistent/cua`.
Accessibility, Screen Recording and direct-capture consent were granted in
the guest only; host permissions were unchanged.

The gated `test/lume-viewer.integration.test.ts` launches Chromium in a disposable
QEMU helper, connects to the actual noVNC viewer, checks framebuffer dimensions,
types into its own TextEdit document through VNC, and verifies the saved file.
It requires an exclusive claim and
`CUBICLE_REAL_LUME_VIEWER=1 CUBICLE_REAL_LUME_VM=<vm>`.
An optional `CUBICLE_REAL_LUME_ARTIFACT` path saves a browser screenshot.

The legacy guest cua-spacesd display can leave Lume VNC showing a stale boot
frame. If that service is loaded, the viewer test temporarily boots it out
and restores it in `finally`. If it is already disabled following an approved
cutover, the test leaves it absent. This is not proof of viewer coexistence.

The gated `test/lume-cold-start.integration.test.ts` requires an already-cut-over,
exclusively claimed shared Mac and `CUBICLE_AGENT_TOKEN`. Run with
`CUBICLE_REAL_LUME_COLD=1 CUBICLE_REAL_LUME_VM=<vm>`. It drives a fresh real MCP
server, stops the VM, requests a screenshot as the first cold-boot call, verifies
the old guest service is absent, types Unicode through MCP into its own TextEdit
fixture, and reads back the saved file. It then uses Cubicle's service sleep
path and checks that MCP resumes the same kernel UUID and file. MCP has no
dedicated sleep tool; the lifecycle sweep uses that service path. The test
finishes with the VM stopped. Run it before calling a cutover verified.

### What still depends on Cua

- The VM images (`ghcr.io/trycua/macos:26`) are Cua's and still contain cua-spacesd; it is simply unused.
- The `lume` binary comes from Cua's runtime folder unless one is on PATH; `lume serve` is run today by Cua Spaces (port 7777). Without Spaces, run `lume serve --port 7777` yourself (launchd) if you want suspend.
- The guest Cua Driver (MIT) and the interactive permission grants.
- Each adopted Mac keeps its recorded backend until an explicit cutover below.

### Cutting over shared Macs (gated)

Do each in a window when nobody else holds it
(`cubicle computers`, `~/.claude/scripts/space-lease.py`), one at a time:

1. Check the host: `lume --version` (0.7.x), `lume ls` lists the VM, `lume serve` answers on `CUBICLE_LUME_URL` (start one if Cua Spaces is gone), free disk above the guard.
2. Claim the Mac through Cubicle and start it (`computer_claim`, any tool call). It resumes from its saved state through the Cua-based backend, so nothing changes yet.
3. Inspect the guest read-only: `lume ssh <vm> -- ls ~/.local/bin/cua-driver` and `~/.local/bin/cua-driver permissions status --json`. With explicit setup/cutover approval, install and grant per Guest setup if missing, configure its login entry, and record the old guest service's enabled state. Disable the old service for future logins with `launchctl disable gui/$(id -u)/com.trycua.spacesd`; keep its app and plist installed. Stop (not suspend) the Mac through Cubicle.
4. Run the real test on that VM in the same window: `CUBICLE_REAL_LUME=1 CUBICLE_REAL_LUME_VM=<vm> bun test test/lume-direct.real.test.ts --timeout 1800000` (screenshot, clipboard, RFB handshake; no clicks, no typing). Fix anything it finds before step 5. It leaves the VM stopped or suspended as it found it.
5. Dry run the move: `bun bin/lume-direct-cutover.ts <computer name>`. It checks that the Mac is stopped, has no raw-cua holder, and that its ledger identity still matches Cua's own record. Then `--apply` rewrites only the ledger row (backend `lume-direct`, bare VM name, new identity) and writes a rollback file under `~/.cubicle/migrations/`. Pass `--trust-ledger-uid` only if Cua's record is already gone.
6. Cold-boot and run both gated cold-start and viewer tests. Supply `CUBICLE_AGENT_TOKEN` to the viewer test to issue and revoke its actual viewer grant through a fresh MCP server. Do not remove Spaces or touch another VM.
7. Rollback: while direct SSH still works, unload/remove only the Driver login entry created for this cutover and restore the old guest service's recorded enabled state. Stop the VM, then run `bun bin/lume-direct-cutover.ts <computer name> --rollback --apply`. Its backend rollback receipt does not change guest service configuration.
8. Only after both Macs ran on `lume-direct` for a while: stop running `lume serve` through Cua Spaces, then uninstall Spaces.
