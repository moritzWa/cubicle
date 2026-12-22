# QEMU backend (no Cua Spaces)

`src/backend/qemu.ts` runs Linux computers directly on QEMU/HVF. It needs no Cua Spaces app, `cua` CLI, Cua daemon,
`cua-spacesd`, or `~/.cua` record. It is registered as backend `qemu` and selectable, but it is **not the default**:
new computers stay on `cua-qemu` until you switch, and nothing here touches an existing Cua VM.

```sh
cubicle backend            # which backend new computers get, and where that was set
cubicle backend qemu       # write "backend": "qemu" to ~/.cubicle/config.json
CUBICLE_BACKEND=qemu ...   # per process; wins over config.json
cubicle create <name> --owner <agent> --backend qemu     # one computer, whatever the default
cubicle doctor             # backend of each computer, and what still needs the cua CLI or Spaces
```
Dependencies and licenses: [licenses-runtime.md](licenses-runtime.md) (zero FSL components).

## Layout

```text
~/.cubicle/images/cubicle-linux-<date>-<sha12>.qcow2    immutable base (read-only file), named by its sha256
~/.cubicle/images/<same>.qcow2.json                      manifest: packages, licenses, chromium debs, source checksums
~/.cubicle/images/current.json                           {file, sha256, rollback?}: the base new computers use
~/.cubicle/vms/<name>/                                   one directory per computer (0700)
    vm.json         registry record: uid, base path + sha256, memory, cpus, ssh port, pid, last boot timing
    disk.qcow2      per-computer overlay on the base (backing file = base, ~16 MB after create + provisioning)
    efivars.qcow2   UEFI variables
    seed.iso        cloud-init NoCloud seed: this VM's SSH key, pinned host key, hostname
    id_ed25519      SSH client key (per VM)         host_ed25519   the guest's host key, pinned in known_hosts
    known_hosts     one line, host alias = VM name  qemu.pid       pid of the daemonized QEMU
    console.log     serial console
/tmp/cubicle-run-<uid>/<12 hex>.qmp, .ssh               QMP and SSH-control sockets (a short private path:
                                                        unix sockets are limited to 103 bytes)
~/.cubicle/viewer/noVNC-1.7.0/                          pinned noVNC, fetched once, checksummed
```

Cubicle owns all of it. The registry is the directory plus `vm.json`. The identity of a computer is
`uid = created_at|<base sha256>` (the same shape the Cua backend uses), written once at create.

* **Processes.** QEMU runs with `-daemonize -pidfile`, so it is its own session leader and survives the MCP
  process. A pid counts as ours only if `ps` shows `-name <vm>` on its command line (no recycled pids). Boots go
  through `admitArgv` (agent-bouncer waits for RAM, CPU and swap headroom) and the QEMU processes are `renice`d
  with `lowerPriority(vmPids(dir))`.
* **Ports.** The only host port is `127.0.0.1:<random free port>` forwarded to guest port 22, allocated per boot
  and recorded in `vm.json`. VNC has no host port at all (see viewer).
* **Status** is a QMP `query-status` on the live process; `stopped` means no live pid. `stop` closes browsers
  (`cubicle-browser stop-all`), syncs, sends QMP `system_powerdown`, waits up to 90 s, then QMP `quit`, then
  SIGKILL on the process group. `destroy` kills, removes the sockets and `rm -rf`s the VM directory (refused
  outside `~/.cubicle/vms` or for a name without the prefix).
* **Names.** Only names starting with `CUBICLE_QEMU_PREFIX` (default `cubicle-`) are touched; tests use
  `cubicle-test-qemu-`. `personal-chromium`, the Macs and the raw Spaces are unknown to this registry.
* **Image references.** `imageReferences()` returns current/rollback, every VM's recorded base and actual
  overlay chain, and nested backups' original bases and actual chains. Unresolved references throw; GC fails closed.
* **Backups.** `backup()` reuses `backupQemuDisk` (APFS clone of overlay, efivars and every backing image,
  rebased to relative paths; `clone: true` in the real test). `restore()` makes a new computer from a backup
  with a new cloud-init instance, so it gets fresh SSH keys and its own hostname; the guest's disk, including
  browser profiles, is the backup's.

## Transport

The system `ssh` with `-F /dev/null`, the per-VM key, `IdentitiesOnly`, `BatchMode`, password auth off,
`StrictHostKeyChecking=yes` against a `known_hosts` we wrote from the host key we generated and gave the guest
through cloud-init, `HostKeyAlgorithms=ssh-ed25519`, and a ControlMaster socket so repeated calls cost one
handshake.

* `sh(cmd)`: the command is the **stdin** of a fixed wrapper (`head -c <n> > $tmp; bash $tmp </dev/null 2>&1`), so
  commands, and anything secret inside them, are on no command line, local or remote. Returns stdout+stderr,
  `ERR exit N` on a silent failure, never throws.
* `writeFile`: content on stdin to `cat >`; only the path is on the command line. `readFile`: `cat` to stdout.
* `screenshot`: `maim` in the guest, PNG over stdout (checked for the PNG signature).
* `spawn(cmd, stdin)`: streaming stdin/stdout for profile archives. The command line is visible in `ps`, as with
  the Cua transport; do not put secrets in it.
* `setClipboard` / `getClipboard`: guest clipboard through `xclip`, text on stdin. Xtigervnc's `vncconfig` pushes it
  to a connected viewer. This is the authenticated SSH fallback for clipboard.
* `tunnel(host, port)`: `ssh -W` byte pipe over the same connection (the viewer's VNC transport).
* `viewerUrl()`: see below.

`provisionCua`, `installAgents`, `cubicle-browser`, `accessibility.py` and `src/accessibility.ts` run unchanged
over this transport (checked in the real test: persistent profile launch, `currentUrl`, `chromeOnBus`, Chromium pin
file and `apt-mark hold`).

## The image

`vmagent/build-image.sh` (`bun src/backend/qemu-image.ts build`) builds it reproducibly from the official Ubuntu
24.04 arm64 cloud image:

1. Download `release-20261213` from cloud-images.ubuntu.com; verify the image's sha256 against `SHA256SUMS`, and
   `SHA256SUMS` against Canonical's signature (key fingerprint pinned in `qemu-image.ts`).
2. Boot it on a throwaway overlay with a cloud-init seed (user `cua`, build key) through the same backend code.
3. Install the restricted-network proxy policy, then run `vmagent/image/provision-guest.sh` in it: purge snapd and the apt timers; add the xtradeb PPA (key
   fingerprint pinned, only `chromium` and `chromium-common` allowed from it) and install Chromium; install
   Xtigervnc (X server and VNC server in one, loopback only, no auth because nothing but loopback inside the guest
   can reach it), openbox, `xdotool`, `wmctrl`, `xclip`, `maim`, `x11-utils`, AT-SPI and `pyatspi`, `dbus-user-session`,
   fonts; hold Chromium; set `kernel.apparmor_restrict_unprivileged_userns=0` (Ubuntu 24.04 otherwise stops
   Chromium's sandbox from starting); create two systemd **user** units (`cubicle-desktop` runs Xtigervnc on `:1`
   at 1280x800, `cubicle-wm` runs openbox, `vncconfig -nowin` and the AT-SPI bus) with lingering enabled so the
   desktop is up without a login; scan the result for licenses and Cua artifacts.
4. `cloud-init clean`, empty `/etc/machine-id`, remove host keys, fstrim, power off; `qemu-img convert -c` flattens
   and compresses it to one qcow2, named by its sha256, read-only. The manifest records source checksums, the
   provision script's sha256, all 803 package versions, the Chromium debs' sha256, license names and the scans.

Measured: 139 s build (heavy-job, apt over the NAT works from the VM), **848 MB** file (10 GiB virtual, 2.3 GiB
used inside). The Cua image's golden disks are 760-820 MB each, 3.3 GiB used. A per-computer overlay is about 16 MB
right after create plus provisioning; each VM also has a 64 MB sparse `efivars.qcow2` and a small seed ISO.

Reproducibility: same inputs (pinned Ubuntu image, pinned key fingerprints, same script) give the same package
set as of the build date, not bit-identical bytes: apt resolves current versions, and the manifest records what it
got. For exact replay, point the script at a `snapshot.ubuntu.com` date and keep the PPA debs by sha256 (not done).
Chromium is frozen per image and per computer by `apt-mark hold` plus `/etc/cubicle/chromium-version`; upgrading it
means building a new image and creating computers from it (test on a restored copy of an identity first, as the
completion plan says). There is no auto-update in the guest, by design.

## Takeover viewer

Service layer (`Cubicle.takeover`, `src/viewers.ts`; the MCP tools `computer_takeover` and `computer_takeover_end`):

* A URL is issued only for a computer the caller owns or holds the claim on (anyone else gets "No computer among yours").
* It expires after `minutes` (default 30, at most 240; `CUBICLE_TAKEOVER_MINUTES`), and a computer has one live URL: a new one
  ends the previous. The viewer proxy also keeps its own idle (15 min) and maximum limits.
* It is revocable: `computer_takeover_end` (or the admin) ends the URL and any open session on it at once. It is ended
  automatically when the computer stops, is erased, archived or retired, and by finish even if its lease was dropped by hand.
* A `takeover` activity lease with the same expiry is held while the URL lives, so `computer_finish`, the sweep and archive
  refuse to retire the computer under a person; ending the viewer ends the lease. Grants are listed without their URLs
  (`listViewers`); only the holder or the admin can end one.
* The proxy listens on `127.0.0.1` only (checked in tests) and the Mac's VNC server (below) is never published.
* Grants live in the MCP process, like the proxy: after a restart no URL works, and the ledger lease lapses on its own.
* A computer on the `cua-qemu` backend still hands out the Cua viewer URL, which cannot be revoked; the response says so and the lease still
  protects the computer until it lapses.

Mac computers (`lume-direct`) use the same proxy through the `setVncViewer` seam (`novncViewer`, registered by `makeService`): it dials
Lume's VNC server on the Mac's loopback over TCP, refuses any other address, and puts the VNC password in the URL fragment
(browser only, never sent to the proxy). Tested against a fake lume and a TCP echo; no Mac VM was started, so Lume's real VNC
server through noVNC is not yet proven (its clipboard/cut-text support is also still open, see macos.md).

`computer_takeover` prints `viewerUrl()`. The URL is one loopback URL:

```text
http://127.0.0.1:<port>/v/<128-bit token>/vnc.html?autoconnect=1&resize=remote&reconnect=1&path=websockify
```

```text
browser --http/ws--> Bun.serve on 127.0.0.1 --ssh -W 127.0.0.1:5901--> Xtigervnc in the guest
```

* noVNC 1.7.0 (pinned by tarball sha256, fetched once, served unmodified).
* Token: random, 128 bits, valid for 15 minutes of inactivity (`CUBICLE_VIEWER_IDLE_MS`) and at most 12 hours;
  reload and automatic reconnect use the same URL inside that window. `closeViewer(name)` (called by `destroy`)
  revokes a computer's URLs; the server stops when no token is left. Tokens are compared in constant time.
* The server needs `Host` = `127.0.0.1:<port>` or `localhost:<port>` (against DNS rebinding) and, for the
  WebSocket, a matching `Origin` (against cross-site WebSocket). Static files cannot escape the noVNC directory.
* VNC is not forwarded to a host port: Xtigervnc listens on the guest's loopback (`-localhost=1 -nolisten tcp`)
  and the proxy carries the bytes over the per-VM SSH connection. So the only way in is the token URL, and the
  only host port ever opened for a VM is SSH on loopback. (The task allowed a VNC hostfwd; this is stricter.)
* One shared session (`-AlwaysShared`): the human and the agent both drive the same desktop. Explicit
  agent/human ownership transfer belongs to the service layer and is not in this spike.

Verified in the real test with Playwright's headless Chromium against the real desktop (xterm records every key it
receives into a file; the file is read over SSH):

| Check | Result |
|---|---|
| Connect, desktop size | works, "Connected (unencrypted) to cubicle", canvas 1280x800 |
| Keyboard, US key chord for `@` (Shift+2) | works |
| `@` as the character `@` from a physical key that is not Digit2, no Shift (how an ADNW layout reaches the browser) | works: noVNC sends the keysym from `event.key`, Xtigervnc maps it |
| `@€ü` through noVNC's text input box (the browser sends characters as `input`, no key chord) | works |
| Clipboard browser to guest, noVNC clipboard panel | works (CLIPBOARD and PRIMARY set; non-ASCII ok) |
| Clipboard guest to browser panel | works |
| Clipboard through the OS clipboard automatically | **does not exist**: noVNC 1.7.0 never calls `navigator.clipboard`; a human copies from and pastes into its panel. In the test, `navigator.clipboard.writeText` followed by focusing the canvas did not reach the guest |
| Authenticated clipboard fallback | `setClipboard`/`getClipboard` over SSH: works, and the text reaches a connected noVNC panel |
| Resize | works: `resize=remote`, browser viewport 1000x700 became the guest's 1000x700 (RandR) |
| Reload | works, session and windows intact |
| Dropped connection | works: killing the viewer's `ssh -W` process made noVNC reconnect by itself (new tunnel pid) and typing worked afterwards |
| Not driven | a headed browser on this Mac (it would open a window on the owner's screen); touch devices; multiple simultaneous humans |

## Measurements (this Mac, same day, same real-test run)

| | QEMU backend (this) | Cua backend (`cubicle-test-cmp-*`) |
|---|---|---|
| Create, cold, to desktop ready | 13.6-17.7 s over four runs depending on how busy the Mac was (SSH and desktop answer together) | 7.9 s (Cua hands out a pre-warmed VM; its `--wait desktop`) |
| Stop | 0.7-1.6 s (graceful ACPI power-off; the console shows `reboot: Power down`) | not timed |
| Warm start (stop, start, until usable) | 13.3-15.6 s | 13.6 s |
| Restore from a backup, to usable | 17.5 s | not measured |
| Allocated disk after create | 17.9 MB for the VM directory (overlay 15.7 MB) | 5.4 MB |
| After use | 433 MB after `apt-get update`, a Chromium profile, a 300 KB file and a stop/start | 43 MB after a stop/start only |
| APFS-clone backup of the stopped VM | 1.33 GB logical (base + overlay), 1.32 GB allocated for the copy (clone); the clone shares blocks with the originals | |
| Base image | 848 MB, one file, hashed | 760-820 MB per golden disk, several |

Where the 13 s go (console timestamps and `systemd-analyze`): ~5 s in UEFI firmware before the boot manager, ~1 s
firmware to kernel, kernel 1.6 s, userspace 4.0 s (1.75 s waiting for the network in cloud-init), then sshd.
Launch (agent-bouncer admission plus `qemu -daemonize`) is under 1 s. A direct-kernel boot would drop the firmware
five seconds, at the price of managing kernels outside the guest; not done.

## Guest network

Stock QEMU user-mode networking lets a guest connect to the Mac's own services (`10.0.2.2` is the Mac's loopback) and
to the whole LAN. Here the netdev is:

```text
user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:<ssh port>-:22,guestfwd=tcp:10.0.2.100:1080-cmd:<bun> src/backend/qemu-gateway.ts
```

`restrict=on` isolates the guest: it cannot contact the host and nothing it sends is routed out. Only the two explicit
forwards work: SSH in (loopback only) and the gateway. For each guest connection to `10.0.2.100:1080` QEMU starts one
`qemu-gateway.ts` process (a SOCKS5 server on stdin/stdout, `src/socks.ts`). It resolves names on the Mac and dials
**public internet addresses only**: loopback, RFC 1918, link-local, CGNAT/Tailscale, multicast and documentation ranges
are refused (reply "not allowed"), and it tries every allowed address of a name, IPv4 first. Nothing listens on the
Mac for it; the process lives as long as one connection. Sites see the Mac's public IP, as before.

In the guest (`installNetworkPolicy`, idempotent, run on every connect, so existing computers pick it up): `/etc/cubicle/proxy`
holds `socks5h://10.0.2.100:1080`; `cubicle-browser` (v9) starts Chromium with `--proxy-server` and no direct fallback,
and WebRTC limited to proxied UDP; `/etc/environment` sets `ALL_PROXY` (curl, wget, most tools); apt has
`Acquire::http(s)::Proxy`. sshd reads `/etc/environment` when a connection opens, so the backend closes its shared SSH
connection after changing the policy.

What this changes for a guest, honestly:

* No direct route: `ip route` has only the `10.0.2.0/24` link. Anything that ignores proxy settings (a program that
  opens its own sockets, `git` over `ssh`, `dig`), and anything that is not TCP (`ping`, raw UDP, QUIC, WebRTC
  direct), gets no connection. Chromium falls back from QUIC to TCP by itself.
* `CUBICLE_QEMU_NET=open` (or explicit `network: 'open'`, recorded as `net` in `vm.json`) drops `restrict=on`: the old
  unfiltered NAT, for debugging only. Image builds and compatibility validation refuse that override and use restricted networking.
* `cubicle egress` is for cloud computers; qemu computers have no `direct` mode ([egress](egress.md)). `cubicle doctor`
  reports the IP a qemu computer appears from, through the gateway.
* Cost: one `bun` start per connection. 30 sequential HTTPS requests with `curl` took 6.3 s (0.2 s each including TLS).

Proven on a real VM (`test/qemu-net.integration.test.ts`, Cua out of the path, three listeners on the Mac: loopback, the
LAN address, and 0.0.0.0): direct connections to `10.0.2.2` (loopback and any-interface listeners), to the Mac's LAN
IP, and to `1.1.1.1` all failed (curl exit 7); through the gateway, `127.0.0.1`, `localhost`, the Mac's LAN IP, `10.0.2.2`
and `169.254.169.254` were all refused (SOCKS "not allowed", exit 97); zero connections reached any listener. Through the
gateway: the guest's public IP equalled the Mac's, `curl https://example.com` 200 with no flags (from
`/etc/environment`), `apt-get update` fetched 44.5 MB and `apt-get install` worked, headless Chromium through the
launcher loaded `https://example.com` and could not load pages from the Mac's loopback or LAN listeners, and the policy
survived a stop and start. Not tested: IPv6-only sites, a guest whose root user removes the proxy settings (it is root in
its own VM and still cannot leave: the restriction is in QEMU, not in the guest), the QEMU build's behaviour on versions
other than 11.1.4.

## Security

* Host ports: one per running VM, `127.0.0.1` only, SSH. Nothing else listens, including VNC. The viewer's HTTP
  server listens on `127.0.0.1` only and only exists while a token is live.
* Keys: a fresh ed25519 client key and guest host key per VM, in the 0700 VM directory with 0600 files; the guest
  trusts only that client key (password login off, `lock_passwd`), the host trusts only that host key. The host key
  travels in the seed ISO, which lives in the same directory.
* No secrets on command lines: shell commands and file contents travel on stdin; the viewer token is in the URL
  only (printed once by `computer_takeover`; do not log it); `spawn` is the exception and is documented.
* Guest to host: the guest cannot reach the Mac's loopback services, its LAN or link-local addresses, and cannot
  reach the internet except through one filtering gateway (next section).
* The guest user has passwordless `sudo` (the provisioning and the launcher need it), as in the Cua image.
* The base image is read-only and checked by sha256 before every create.

## Tests

* `test/qemu.test.ts`: fake QEMU and fake ssh (no VM): name guards, registry, argv (loopback forward only, no VNC),
  transport and "secret never on a command line", stop/start, backup, image references, failed-boot cleanup, the
  viewer proxy (token, host, origin, path escape, WebSocket echo through a tunnel, expiry, revocation), and a source
  check that nothing mentions Cua.
* `test/qemu-net.test.ts` (netdev argument, guest policy files, the stdio gateway refusing loopback/LAN), `test/viewers.test.ts`
  (service-layer viewers, the proxy for a Mac VNC target), `test/backend-choice.test.ts` (default backend, doctor).
* `test/qemu-net.integration.test.ts` (`CUBICLE_REAL_QEMU_NET=1`): the isolation proof above.
* `test/identities.integration.test.ts` with `CUBICLE_REAL_QEMU_IDENTITIES=1`: the identity experiments on this backend.
* `test/qemu.integration.test.ts` (`CUBICLE_REAL_QEMU=1`, through heavy-job, with `HOME` set to an empty directory,
  `CUBICLE_CUA_BIN=/nonexistent/cua`, no `cua` on `PATH`; a poller fails the run if any new Cua process that
  descends from the test appears): create, commands, files, screenshot, apt, browser launcher on a persistent
  profile with cookie and localStorage, accessibility read, the viewer driven by a real browser, stop, warm start
  with the profile intact, APFS-clone backup and restore on a new computer with the profile intact, destroy with no
  leftover process, port, directory or change to the base image. Viewer interaction runs when
  `CUBICLE_PLAYWRIGHT_CORE` and `CUBICLE_BROWSER_EXE` are set (Playwright is not a repo dependency).

## What is left before this could be the default

1. ~~Guest-to-host network filtering~~ done (above). Still open: IPv6 through the gateway is untested and the gateway is
   one process per connection.
2. ~~Service integration~~ done for viewers (above) and for identities/finish (identities-experiments.md, the same
   experiment re-run on this backend). Still open: nothing flips the default; that is a decision after migration.
3. Image lifecycle commands, fail-closed chain-aware GC and synthetic identity checks are implemented (below).
   Still open: validating a distinct Chromium release, scheduled rebuilds, snapshot-pinned apt and manifest signing.
4. A warm pool or direct-kernel boot to close the 14 s vs 8 s create gap; suspend (`savevm`) for `suspend()`.
5. Migration of existing Cua VMs (inventory and holds first, per the plan): these are different disks and guests;
   nothing here reads them.
6. macOS computers: the direct Lume transport exists (`lume-direct`, macos.md) and now has the takeover viewer wired, but no real Mac was
   started or cut over in this work.
7. A headed-browser check of the viewer on a real desktop browser, including the owner's keyboard layout, and a
   clipboard helper in the page if automatic OS clipboard sync is wanted (noVNC has none).

## What still depends on Cua (what blocks removing Spaces)

`cubicle doctor` prints this per computer ("backend ...", "needs (...)", "Spaces removable"). As of this work:

* **Linux computers on `qemu`: nothing.** Create, boot, shell, files, screenshot, browser, takeover viewer, backup/restore,
  identity checkout, checkpoint, finish and retirement all ran with an empty `HOME`, `CUBICLE_CUA_BIN=/nonexistent/cua`, no
  `cua` on `PATH` and a process poller that found no Cua process.
* **Every existing computer is on `cua-qemu` or `cua-lume`** (and legacy VMs not in the ledger): they need the cua CLI and the
  Spaces daemon until they are migrated or retired. Nothing migrates them automatically. `cubicle inventory` lists them.
* **macOS:** `lume-direct` needs no Cua CLI or Spaces, but still the `lume` binary (taken from Cua's runtime folder unless on
  PATH, and `lume serve` is run by Spaces today), the Cua-built macOS image, and the guest Cua Driver with its permission
  grants. The two shared Macs are still registered as `cua-lume` until their gated cutover.
* **The default is still `cua-qemu`.** Flipping it (`cubicle backend qemu`) is a separate decision.

## Explicit image lifecycle

Builds now produce **candidates only**, including the first build. `--no-current`
is accepted for old scripts but is redundant. Nothing switches the shared image
pointer without an explicit promotion. Existing runtime overlays are never
rebased or upgraded in place.

```sh
# Build, then copy the exact filename printed by the builder:
python3 ~/.claude/scripts/heavy-job.py --wait -- bun src/backend/qemu-image.ts build
# Validation boots only disposable cubicle-test-image-* computers:
python3 ~/.claude/scripts/heavy-job.py --wait -- bun bin/cubicle.ts images validate cubicle-linux-YYYYMMDD-<sha12>.qcow2
cubicle images promote cubicle-linux-YYYYMMDD-<sha12>.qcow2
cubicle images rollback
cubicle images gc             # preview only
cubicle images gc --apply     # explicit deletion
```

Use the **same** `CUBICLE_HOME`, `CUBICLE_QEMU_IMAGES`, `CUBICLE_QEMU_VMS`
and `CUBICLE_BACKUP_DIR` for the backend and these commands. They inventory that
installation, not arbitrary external QEMU disks. Do not point GC at a shared
image store while hiding one of its runtime/backup roots through overrides.
External `qemu-img`, direct filesystem changes and older Cubicle processes
without the lifecycle lock must not mutate this installation during lifecycle
operations. Stop those old clients before enabling GC; no shared service
restart is implicit.

Validation recomputes the full SHA-256, checks immutable regular files, matching
filename/manifest, provenance fields, package/license inventory, empty prohibited
software/license scans, flat backing layout and a clean `qemu-img check`.
Provenance fields record the builder's signed-source verification; inspection
does not independently reproduce the OS build or audit every package's source.

A random synthetic identity is created in a disposable source VM, closed and
copied as a complete user-data directory to a private candidate VM. A
loopback-only fixture checks server-authenticated persistent and session-only HttpOnly
cookies, localStorage, IndexedDB, active service-worker registration and
CacheStorage content. The original source VM is then rebooted and its untouched
profile checked for rollback. No real profiles, accounts or identity-store
generations are opened. Both VMs retain restricted networking. The report is
bound to candidate checksum, candidate manifest, source image and source
manifest; changing current or either manifest requires validation again.
First-image bootstrap validates two private copies of the candidate itself.

Promotion atomically replaces `current.json` with `{file, sha256, rollback}`.
Images and manifests are fsynced before pointer changes. Reports and pointers
are fsynced before rename, followed by a directory fsync. The former current image is retained as rollback. Rollback
swaps these two pointers; it never edits an existing runtime or profile.
**Do not downgrade a profile modified by a newer browser.** Restore its retained,
untouched pre-upgrade identity generation instead. This command does not migrate
the identity store, and the synthetic check is not universal site-login
portability evidence. Hardware-bound sessions still need supported
reauthentication.

GC counts current and rollback pointers, every registered VM's recorded base
**and actual complete overlay/backing chain**, and recursively nested disk
backups' original bases and actual chains. Stopped VMs and restored private bases
are included. Missing metadata, missing original bases, corrupt/locked/unresolved
chains, unrecognized backup files and partial runtime directories abort the
whole GC before deletion. This deliberately blocks GC for unresolved legacy
profile-only backups too; reconcile them explicitly rather than assuming they
hold no references. Only immutable, validated-format, managed flat base images
with no references are deleted. A replaced rollback image still needed by a VM
or backup remains retained. GC is not a legacy-VM or backup deletion command.
Open file holders are retained too, including unregistered runtimes; missing or
ambiguous `lsof` results block GC. External clients must still stay quiescent
because they do not participate in the lock.

Create, restore, backup, destroy, image builds, validation, promotion, rollback
and GC share `images/.lifecycle-lock`. Contending clients wait a bounded period
(default 900000 ms; `CUBICLE_QEMU_IMAGE_LOCK_WAIT_MS` overrides it).
There is no TTL lock stealing. A crashed owner leaves a recovery hold;
inspect `owner.json`, reconcile that process and any partial runtime/backup
before manually removing the lock. An unknown directory is never auto-deleted.
The lock serializes reference changes/boot, not ongoing browser use in separate
computers. Direct `backupQemuDisk` callers outside this backend must be quiesced.

Acceptance tests:
`test/qemu-image-lifecycle.test.ts` uses real tiny qcow2 chains without booting a
VM. `CUBICLE_REAL_QEMU_IMAGES=1 bun test test/qemu-image.integration.test.ts
--timeout 3600000` exercises real HVF VMs and private image copies, promotion,
rollback retention and fail-closed GC. That test re-encodes the same installed
Chromium image: it proves the image transition and compatibility-check machinery,
not compatibility with a different Chromium release. Validate every genuinely
new browser candidate separately before promoting it.
