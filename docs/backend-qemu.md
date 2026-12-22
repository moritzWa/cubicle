# QEMU backend (no Cua Spaces)

`src/backend/qemu.ts` runs Linux computers directly on QEMU/HVF. It needs no Cua Spaces app, `cua` CLI, Cua daemon,
`cua-spacesd`, or `~/.cua` record. It is a spike: it is registered as backend `qemu` (`CUBICLE_BACKEND=qemu` or
`cubicle create --backend qemu`) and changes nothing for the default `cua-qemu` backend or any existing VM.
Dependencies and licenses: [licenses-runtime.md](licenses-runtime.md) (zero FSL components).

## Layout

```text
~/.cubicle/images/cubicle-linux-<date>-<sha12>.qcow2    immutable base (read-only file), named by its sha256
~/.cubicle/images/<same>.qcow2.json                      manifest: packages, licenses, chromium debs, source checksums
~/.cubicle/images/current.json                           {file, sha256}: the base new computers use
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
* **Image references.** `imageReferences()` returns, per base image, the VMs (`vm.json`) and backups
  (`manifest.json` `original_bases`) that need it. Image GC must delete only images with no references.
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
3. Run `vmagent/image/provision-guest.sh` in it: purge snapd and the apt timers; add the xtradeb PPA (key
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

## Security

* Host ports: one per running VM, `127.0.0.1` only, SSH. Nothing else listens, including VNC. The viewer's HTTP
  server listens on `127.0.0.1` only and only exists while a token is live.
* Keys: a fresh ed25519 client key and guest host key per VM, in the 0700 VM directory with 0600 files; the guest
  trusts only that client key (password login off, `lock_passwd`), the host trusts only that host key. The host key
  travels in the seed ISO, which lives in the same directory.
* No secrets on command lines: shell commands and file contents travel on stdin; the viewer token is in the URL
  only (printed once by `computer_takeover`; do not log it); `spawn` is the exception and is documented.
* Guest to host: QEMU user-mode NAT lets the guest reach the Mac's loopback services at `10.0.2.2` and the internet.
  The Cua backend's `cua-netgw` filters that; this backend does not yet. Before this is the default, add a
  `restrict=on` network with an explicit forward-only proxy, or a host firewall rule. Browsers in the guest are not
  otherwise isolated from the Mac's network.
* The guest user has passwordless `sudo` (the provisioning and the launcher need it), as in the Cua image.
* The base image is read-only and checked by sha256 before every create.

## Tests

* `test/qemu.test.ts`: fake QEMU and fake ssh (no VM): name guards, registry, argv (loopback forward only, no VNC),
  transport and "secret never on a command line", stop/start, backup, image references, failed-boot cleanup, the
  viewer proxy (token, host, origin, path escape, WebSocket echo through a tunnel, expiry, revocation), and a source
  check that nothing mentions Cua.
* `test/qemu.integration.test.ts` (`CUBICLE_REAL_QEMU=1`, through heavy-job, with `HOME` set to an empty directory,
  `CUBICLE_CUA_BIN=/nonexistent/cua`, no `cua` on `PATH`; a poller fails the run if any new Cua process that
  descends from the test appears): create, commands, files, screenshot, apt, browser launcher on a persistent
  profile with cookie and localStorage, accessibility read, the viewer driven by a real browser, stop, warm start
  with the profile intact, APFS-clone backup and restore on a new computer with the profile intact, destroy with no
  leftover process, port, directory or change to the base image. Viewer interaction runs when
  `CUBICLE_PLAYWRIGHT_CORE` and `CUBICLE_BROWSER_EXE` are set (Playwright is not a repo dependency).

## What is left before this could be the default

1. Guest-to-host network filtering (above) and an egress story equal to `cua-netgw`.
2. Service integration: `computer_takeover` shows the URL, but ownership transfer, token scoping per owner, and
   revocation when a lease ends are the service's job. Registration is one line in `src/setup.ts`; the default is
   unchanged.
3. Image lifecycle: GC using `imageReferences()`, scheduled rebuilds, a tested upgrade/rollback of Chromium on a
   cloned identity generation, snapshot-pinned apt for bit-for-bit rebuilds, signing the manifest.
4. A warm pool or direct-kernel boot to close the 14 s vs 8 s create gap; suspend (`savevm`) for `suspend()`.
5. Migration of existing Cua VMs (inventory and holds first, per the plan): these are different disks and guests;
   nothing here reads them.
6. macOS computers still need the direct Lume transport (separate workstream).
7. A headed-browser check of the viewer on a real desktop browser, including the owner's keyboard layout, and a
   clipboard helper in the page if automatic OS clipboard sync is wanted (noVNC has none).