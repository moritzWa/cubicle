# Runtime licenses and dependencies of the QEMU backend

Scope: everything the direct QEMU/HVF backend (`src/backend/qemu*.ts`, `vmagent/image/`) runs, on the Mac and in
the guest. The point of this page is one question: does the new path depend on any component under the Functional
Source License (FSL), or on Cua Spaces at all? **No.** There are zero FSL components and no Cua software of any
kind. Checked 2026-12-22 against the manifest of image `cubicle-linux-20261222-b6a235caead0`
(`~/.cubicle/images/cubicle-linux-20261222-b6a235caead0.qcow2.json`) and the repo.

Background: upstream Cua's `legal/LICENSING.md` (read 2026-12-21) puts the `cua` CLI, SDK, Driver and Lume under
MIT, and the Spaces app, `cua-spacesd`, the Spaces CLI build and the media/viewer crates under FSL. The old backend
(`src/backend/cua.ts`) needs `cua-spacesd` in the guest and the Spaces viewer; this one replaces both.

## Host (the Mac)

| Component | Version | License | Used for | Linked or separate |
|---|---|---|---|---|
| QEMU `qemu-system-aarch64`, `qemu-img` | 11.1.4 (Homebrew) | GPL-2.0-only with LGPL/BSD/MIT parts | runs the VM, overlays, backing chains | separate executable |
| edk2 firmware `edk2-aarch64-code.fd`, `edk2-arm-vars.fd` | shipped with QEMU 11.1.4 | BSD-2-Clause-Patent | UEFI | read by QEMU |
| OpenSSH client `ssh`, `ssh-keygen` | macOS system | BSD / OpenSSH | transport, per-VM keys | separate executable |
| `hdiutil`, `ps`, `tar`, `cp -c`, `lsof`, `renice` | macOS system | Apple (part of the OS) | cloud-init seed ISO, process checks, APFS clones | separate executable |
| `gpg` (build only) | GnuPG 2.x (Homebrew) | GPL-3.0-or-later | verifies Canonical's signed `SHA256SUMS` | separate executable |
| Bun | repo's runtime | MIT | runs Cubicle | the runtime |
| noVNC | 1.7.0, tarball sha256 `b1003a11b6e6e8d8f7f5e5586daae7f8ca651d8aee0aa155ff9ac841c48f52c6` | MPL-2.0 (core, app); 2-clause BSD (html, css); SIL OFL-1.1 (Orbitron font); CC-BY-SA-3.0 (images); MIT (`vendor/pako`); BSD (`core/des.js`) | the browser half of the takeover viewer | fetched at first use into `~/.cubicle/viewer/`, served unmodified, not vendored into the repo |
| `agent-bouncer` | Moritz's own tool | internal | boot admission (existing) | separate executable |
| Cubicle TypeScript (`src/`, `vmagent/`) | this repo | Apache-2.0 | everything else | |

Test-only, never shipped: `playwright-core` (Apache-2.0) and Playwright's headless Chromium shell (BSD-3-Clause and
third-party notices) drive the viewer in `test/qemu-viewer-driver.ts`.

Not used on the host: `/Applications/Cua Spaces.app`, `~/.cua`, the `cua` binary, `cua-netgw`, `cua-spacesd`, the
Cua daemon, Lume. `test/qemu.test.ts` fails if the three `qemu*.ts` sources mention any of them, and
`test/qemu.integration.test.ts` runs with `HOME` set to an empty directory, `CUBICLE_CUA_BIN=/nonexistent/cua`, `cua`
off `PATH`, and a poller that fails the run if any new cua process appears.

## Guest (the VM image)

Base: Ubuntu 24.04 LTS cloud image, arm64, `release-20261213`, sha256
`ea34206e23c020547e9545654f3ac9369bfd6e02b5d29e0686b143a14cbe73a7`, whose `SHA256SUMS` carries a valid Canonical
signature (UEC Image Automatic Signing Key `D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81`, checked by `qemu-image.ts`).
Ubuntu is a collection of free-software packages, each under its own license (see the manifest: 803 packages; the
license names are read from `/usr/share/doc/*/copyright`). Packages this project adds on top:

| Package (Ubuntu 24.04 unless noted) | Version | License | Role |
|---|---|---|---|
| tigervnc-standalone-server, tigervnc-common (`Xtigervnc`, `vncconfig`) | 1.13.1+dfsg-2build2 | GPL-2.0-or-later (some LGPL-2.1+, BSD-3, MIT) | X server and VNC server in one, clipboard bridge |
| openbox | 3.6.1-12build5 | GPL-2.0-or-later | window manager (EWMH, needed by `wmctrl`/`xdotool`) |
| xdotool | 1:3.20160805.1-5build1 | BSD-3-Clause | input and window control |
| wmctrl | 1.07-7ubuntu3 | GPL-2.0-or-later | window activation |
| xclip | 0.13-3 | GPL-2.0-or-later | clipboard actions |
| xterm | 390-1ubuntu3 | MIT/X11 | tests only (typing target); in the image |
| maim | 5.7.4-2build2 | GPL-3.0-or-later (some BSD-3, MIT) | screenshots |
| python3-pyatspi, at-spi2-core, libatk-adaptor | 2.46.1-1 / 2.52.0-1build1 | LGPL-2.x and GPL-2.0 | accessibility tree for `accessibility.py` |
| dbus-user-session, dbus-x11 | 1.14.10-4ubuntu4.2 | AFL-2.1 or GPL-2.0-or-later | per-user session bus |
| x11-utils, x11-xserver-utils, psmisc, xdg-utils, fonts-dejavu-core, fonts-liberation, curl, gnupg, ca-certificates | Ubuntu | MIT/X11, GPL, Bitstream Vera, OFL-1.1, curl, GPL-3+ | support |
| **chromium, chromium-common** from the xtradeb PPA (`ppa:xtradeb/apps`, key `5301FA4FD93244FBC6F6149982BB6851C64F6880`) | 156.0.8078.159-1xtradeb1.2404.1; deb sha256 `8d74b5d80350134cca073f2360f43f45ec3afd25962f9d3bf6a20ff9649253e6` (chromium), `f78a6209ecf06a4cf578ffdee26e55d9bc927b911b1b5e890f83bfb69a9dfe67` (chromium-common) | BSD-3-Clause for Chromium, with many third-party licenses (Apache-2.0, MPL, LGPL, GPL parts, ICU, ISC, Apple, BSL-1 and others; the package's `copyright` file lists them) | the browser, held with `apt-mark hold` and pinned in `/etc/cubicle/chromium-version` | the Ubuntu archive's `chromium` is a snap shim, so the PPA is the only apt source; same source the Cua image used |
| cloud-init, openssh-server, systemd, linux-image-6.8.0-155-generic | Ubuntu | Apache-2.0 or GPL-3; BSD/OpenSSH; LGPL-2.1+; GPL-2.0 with syscall exception | first-boot configuration, SSH, init, kernel |

The guest user is named `cua` and its home is `/home/cua` because `provision-cua.ts`, `cubicle-browser`,
`accessibility.py` and `Transport.home` already use that name. It is a plain Unix account name. No Cua software is
installed in the guest.

Scans recorded in the manifest (run inside the finished guest by `vmagent/image/provision-guest.sh`):

* `fsl_pattern_matches`: `[]`. Every `/usr/share/doc/*/copyright` was searched for Functional Source License, Fair
  Source, FSL-1, Business Source/BUSL, SSPL, Elastic License, Commons Clause, PolyForm and `cua-spacesd`: no match.
* `cua_scan`: `[]`. No dpkg package named cua, cua-*, *spacesd*, lume or lume-*, and no file named `*spacesd*`, `cua-*`
  or `.cua` outside `/tmp`.

## Notices and obligations if the image is ever shipped

The image is not distributed by this repo today; it is built on the user's Mac. If it is handed to anyone else:

* GPL/LGPL components (kernel, TigerVNC, openbox, wmctrl, xclip, maim, systemd, glib and others) need the license
  texts (they are in `/usr/share/doc/*/copyright` inside the image) and a source offer; Ubuntu's source packages and
  the xtradeb PPA's source packages for the exact versions in the manifest are the sources.
* Chromium's notices are in its `copyright` file and `chrome://credits`.
* noVNC's MPL-2.0 requires keeping its files and license headers intact and making its source available; the viewer
  serves them unmodified.
* QEMU is used as an unmodified separate program.

## Update and rollback

The base is immutable and named by its sha256. Builds produce candidates only. Explicit validation checks the
manifest/license scans and a synthetic browser identity on disposable VMs before promotion. The atomic current
pointer retains a rollback image; existing overlays never change. GC defaults to a preview, counts actual overlay
and backup chains plus current/rollback, and refuses deletion when a reference is unresolved. See
[backend-qemu.md](backend-qemu.md#explicit-image-lifecycle) for commands, locking/recovery and browser downgrade limits.
