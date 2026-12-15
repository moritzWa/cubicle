# Lifecycle: sleep, archive, nightly backups

A launchd agent (`com.cubicle.sweep`, installed with `cubicle sweep-install`)
runs `cubicle sweep` every 15 minutes. One sweep at a time
(`~/.cubicle/sweep.lock`). It reads the ledger, the wake-later reminders
(`~/.local/state/wake-later/reminders.json`) and BetterAgentView's paused list
(`~/.local/state/agentview/pinned-sessions.json`); it never walks large trees.
Changes are written to the audit log (`cubicle events`) and `~/.cubicle/sweep.log`.

## Sleep

A running computer is stopped (disk kept) after **1 hour** without tool
activity, unless:

- a shared computer's claim is live, or an action holds its lease;
- its owner session, or the session holding (or last holding) its claim, has
  a wake-later due within the next hour. It then stays up until that wake has
  passed by an hour.

Shared and adopted computers (`personal-chromium`) sleep the same way. Any
tool call boots a stopped computer again, the same VM from its own disk.

## Archive

A computer is archived when all of these hold:

1. stopped and unused for **14 days** (last tool call, claim, start or stop);
2. its owner session (and last claim holder) has no pending wake-later and is
   not paused in BetterAgentView;
3. it is neither adopted nor shared.

Archiving boots the VM, closes every browser cleanly, finds every Chromium
user-data directory under the home (a `Local State` file at most 4 levels
down, plus the ledger's profiles), writes them as one encrypted archive, reads
the archive back to check every profile is in it, and only then stops and
deletes the VM and its disk. The ledger keeps the computer with state
`archived`. If anything fails, nothing is deleted (`archive_failed` event).

Using an archived computer by name (any tool call, or `computer_create` with
the same name) restores it: a new VM under the same Cubicle id and owner, with
the newest saved profiles put back.

## Archive format

`tar -czf` of the profile directories, relative to the home, without caches
(Cache, Code Cache, GPU/shader/Dawn caches, Service Worker CacheStorage and
ScriptCache, component and model stores, crash reports) and singleton locks.
Cookies, Local Storage, IndexedDB, Login Data, Preferences and the rest stay.
Encrypted with [age](https://age-encryption.org) to the public key in
`~/.cubicle/archive-recipient.txt`. The private key is the 1Password item
**Cubicle profile archive key** (vault Main), read with `op` only when
restoring (`CUBICLE_ARCHIVE_KEY_REF`). Archives live in
`~/.cubicle/archives/<computer id>/`, mode 0600.

Decrypt by hand:

```sh
op read "op://Main/Cubicle profile archive key/password" | age -d -i - FILE.tar.gz.age | tar -tzf -
```

## Nightly off-machine backups

Between 01:00 and 07:00 local time, every adopted shared computer with browser
profiles gets one archive per night in
`~/Library/Mobile Documents/com~apple~CloudDocs/Cubicle Backups/<name>/`
(iCloud Drive). Only while the computer is stopped (it is booted for the copy
and stopped again) or running with no browser open; a computer with a live
claim, lease or open browser is retried on the next sweep. Never interrupts
an agent. Retention: the newest 7 nightly copies plus the newest copy in each
of the 4 weeks before them. Each copy is a ledger backup with
`manifest.schedule = "nightly"` and the Cookies row count at save time.

Work accounts never go to personal iCloud: a computer named `arca*`,
`archie*`, `company-tools*`, or with an `@arca.inc` account or such a
profile directory, keeps its nightly copies in `~/.cubicle/archives/nightly/`.

`cubicle archive-verify <backup>` restores an archive into a disposable
`cubicle-test-verify-*` VM, compares the Cookies row count, and deletes the VM.

## Settings

| Env | Default | |
|---|---|---|
| `CUBICLE_SLEEP_IDLE_MS` | 3600000 | idle time before sleep |
| `CUBICLE_ARCHIVE_AFTER_MS` | 1209600000 | stopped and unused time before archive |
| `CUBICLE_OFFSITE_DIR` | iCloud Drive/Cubicle Backups | nightly destination |
| `CUBICLE_ARCHIVE_DIR` | ~/.cubicle/archives | archive directory |
| `CUBICLE_ARCHIVE_KEY_REF` | op://Main/Cubicle profile archive key/password | private key |

`cubicle sweep --dry-run` prints what it would do; `--only <regex>`
limits a sweep to matching computer names (tests use `^cubicle-test`).

## Viewer fix

New computers get a patched `cua-spacesd` (Mac Option-layer typing and
host clipboard in the browser viewer) when a build for the guest's daemon
version is in `~/.cubicle/spacesd/cua-spacesd-<version>-viewer-fix-<arch>`
(`CUBICLE_SPACESD_DIR`). It is injected with `cua sandbox overlay`; the
original stays in the guest as `/usr/local/bin/cua-spacesd.orig`. Without a
matching build the computer keeps the stock daemon (`viewer_fix_missing` event).
