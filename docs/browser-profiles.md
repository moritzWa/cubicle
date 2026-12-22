# Browser profiles

Agents never get a throwaway browser. Every Chromium on a Cubicle computer is
started by `/usr/local/bin/cubicle-browser` (source: `vmagent/cubicle-browser`)
on a named profile under `/home/cua/.cubicle/profiles/<name>`:

- One Chromium instance per profile. Starting a profile that is already running
  hands the URL to the running instance.
- Stale singleton locks are removed only when no Chromium of ours is using the
  profile. A lock goes stale after a crash, a hard power-off, or a restore onto
  a VM with a different hostname (Chromium writes `hostname-pid` into the lock
  and refuses a profile "in use on another computer").
- `cubicle-browser stop <profile>` closes the profile's windows (wmctrl), so
  Chromium quits cleanly and writes cookies and local storage. SIGTERM is only
  a fallback: Chromium 156 exits at once on SIGTERM, leaving its locks behind
  and losing cookies set in the last 30 seconds (the cookie store commits on a
  30 second timer). Stopping a computer closes every
  profile this way, then syncs, before the VM powers off.
- The MCP tool `computer_browser` switches which profile the browser tools use.
  `computer_profile_note` records which sites and accounts a profile is
  signed into and when a login was last verified (labels only).

## Reuse a login, not just a VM

Persistent local Linux computers use QEMU disks, not gVisor Spaces. Past
gVisor stop/start cycles lost the guest home, including browser profiles;
choosing the same Space name could not recover those deleted files.

Before navigating or logging in, call `computer_list` and find the existing
computer and profile by its site/account labels. Claim a shared computer; if
busy, wait for its holder. Then call `computer_browser` with that exact profile
name. Do not create a task-named profile for a site already recorded elsewhere.
Labels are discovery hints, not proof a site is currently authenticated.

The selected profile is stored inside the VM, not in the MCP process. A new
agent or MCP process and a stopped/restarted VM reuse that selection. Without
a saved selection, Cubicle uses the single known signed-in profile (or the
single existing profile). Multiple candidates require an explicit choice;
Cubicle does not silently create an empty default next to them. A new computer
with no profiles still starts with default.

An adopted profile keeps its recorded original path. The launcher registers a
symlink alias under the profile root, resolves it when matching a running
Chromium, and refuses conflicting aliases rather than replacing any data.
The browser PID binds accessibility reads to the selected Chromium and its
window is activated before browser navigation. Another open profile must not
make a logged-in page appear logged out.

Never clear cookies, delete profiles, merge open cookie databases, or restart
a shared browser to diagnose a login failure. Distinguish disk/profile loss
from site-side expiry, revocation, checkpoints, and account blocks. Cubicle
preserves saved browser state; it cannot extend a session revoked by the site.
Normal session-only cookies may expire when the browser is closed.

Run the isolated real-MCP lifecycle regression with:
`CUBICLE_REAL_CUA=1 bun test test/auth-persistence.integration.test.ts`.
It tests HttpOnly authentication plus localStorage, two simultaneous profiles,
an adopted path, new MCP processes, browser restart, lifecycle sleep and VM
stop/start. It creates and erases only its own cubicle-test-* VM and uses no
real accounts, passwords or saved credentials.

## Identities: logins that outlive the computer

A computer made the plain way keeps its logins on its own disk (above). An
**identity** is a saved, versioned copy of a computer's browser state that any
authorized agent's new computer can start from, so a disposable computer can
be finished (deleted) without losing the login.

```text
computer_create(name, identity: "work-login", project: "report")
   -> a fresh VM, the newest generation of the identity restored into a private profile
      directory BEFORE Chromium starts, ~/work restored from the project
   ... work, log in, download into ~/work ...
computer_finish()                      # saves a new generation, deletes the VM
```

- **Generations.** Each checkpoint (`computer_checkpoint`, `computer_finish`, the
  sweep before sleep) is an immutable generation: an age-encrypted tar of the
  complete Chromium user-data directories (Local State, cookies, Local Storage,
  IndexedDB, Service Worker registrations and their CacheStorage/ScriptCache),
  with its sha256, the Chromium version and the source computer in the ledger.
  Only rebuildable caches are left out. The ledger, JSON export, logs and
  manifests never hold cookie or storage contents.
- **Parallel computers, no turn-taking.** Every computer made from an identity
  gets a private copy of the newest generation; Chromium cannot share a live
  profile directory and none is shared. Each computer is its own *branch*. When
  branches checkpoint, the one with the newer host-assigned checkpoint sequence
  (taken when its browser went quiet, not when its upload ended) becomes the
  default; a delayed older upload is kept as a branch and never replaces it.
  Older branches are kept for a recovery window (7 days) and then discarded,
  except the default and the base of any running computer. A login that exists
  only on a discarded branch is lost; that is the accepted policy.
- **Session cookies.** A cookie with no Expires/Max-Age lives only until the
  browser "closes", so by default Chromium neither writes it to the profile nor
  keeps it at the next start (measured: no row in the Cookies database after a clean
  stop, gone after a restart on the same VM). Cubicle computers therefore run with the
  managed policy `RestoreOnStartup: 1` ("Continue where you left off", installed by
  provisioning in `/etc/chromium/policies/managed/cubicle.json`). That is Chromium's own
  restore-last-session behaviour: the browser writes session cookies and tabs when it
  closes cleanly and restores them at the next start, here on the next computer. Nothing
  is bypassed: a site that expires the session server-side still does, and a Chromium
  that is killed rather than closed may still lose recent ones. The restored browser
  also reopens the last tabs. A computer made before this policy existed has no session
  cookies in its saved generations; `computer_finish` and `computer_checkpoint` say so
  (`saved.identity.session_cookies`, the `session_cookies_not_retained` event). Cubicle
  does not edit such a computer's browser settings behind its owner's back.
- **Sites can still sign a copy out.** Some sites rotate refresh tokens (a
  second use of one revokes both), bind a session to a device, or limit
  concurrent sessions. Cubicle does not try to defeat that: log in again
  normally. A site that tolerates copies shows no difference (see the
  concurrent-copy experiment in docs/identities-experiments.md).
- **Compatibility.** A generation opens on the same or a newer Chromium major
  version; an older one is refused with the reason, the half-made computer is
  deleted, and nothing opens an empty profile in its place. A missing or
  checksum-mismatched generation is an error, never a blank start.
- **Access.** Identities and projects are private to the agent that made
  them. The owner lets others use one with `identity_grant` (or the admin with
  `cubicle identity grant <name> <agent|*>`). One you were not granted answers
  exactly like one that does not exist. Projects (`~/work`) are separate
  grants: another project's files never reach your computer.
- **~/work** is the project workspace in the guest. `computer_create` points
  Chromium's default download folder at `~/work/downloads`
  (`~/.config/user-dirs.dirs`); put outputs and scripts in `~/work/output` and
  `~/work/scripts`. Files in `~/Downloads` or `~/Desktop` block finish until moved.
  A project workspace is saved and restored like an identity (encrypted,
  checksummed, newest checkpoint wins, 7 day recovery window).
- A plain computer joins this scheme when asked: `computer_finish(identity: "name")`
  creates the identity from its profiles and saves them.

## Pinned Chromium

Provisioning reads the installed version (the Cua Linux image ships Chromium
156 from the xtradeb PPA as a .deb), holds the packages with
`apt-mark hold chromium chromium-common`, and writes the version to
`/etc/cubicle/chromium-version`. The launcher refuses to open a profile if
the binary no longer matches, because a profile moved across major versions
can lose state or fail to open. `CUBICLE_ALLOW_CHROMIUM_DRIFT=1` overrides it
after a deliberate upgrade.

## Cookie encryption: --password-store=basic

Linux Chromium encrypts cookie values with a key from the desktop keyring
(GNOME keyring or KWallet) when one is available, and with a fixed built-in key
otherwise. Cubicle always passes `--password-store=basic`.

Why: a keyring-held key lives in a keyring file that must be unlocked at login,
which needs a password or an auto-unlock setup on a headless VM, and a profile
copied or restored without that exact unlocked keyring loses every cookie
silently. With `basic`, the cookies in a profile decrypt on any VM with the
same Chromium, so a disk restore, a recreate or a profile copy keeps every
login. The integration test proves this across a full backup, erase and
restore.

The cost: `basic` encryption is obfuscation, not protection. Anyone who can
read the VM disk can read the cookies. That is already true with a keyring
whose unlock secret sits on the same disk, and the disk images live on this
Mac (FileVault-encrypted) and in backups you control. Treat the VM disks and
the backup directory as secrets.

Profiles made earlier with a real keyring (`v11` cookies) cannot be read
under `basic`; import them by logging in again.
