# Lifecycle: sleep, finish, archive, nightly backups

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

## Finish: save and retire

Computers made from an identity or project (`computer_create` with `identity`
or `project`, see [browser profiles](browser-profiles.md)) are disposable.
When the task is done the agent calls **`computer_finish`** (CLI:
`cubicle finish <computer>`). It is safe to repeat. `computer_stop` keeps its
meaning: power off, keep the computer. A turn ending or a session being idle
is never a finish signal.

```text
active -> draining -> checkpointing -> ready-to-retire -> deleting -> retired
                          \_____________ any failure ____________/
                                          retained (named reason)
```

- **Refused before anything changes:** the computer is shared or adopted, a
  macOS or cloud computer, its VM is not named `cubicle-*`, the migration hold
  list (`~/.cubicle/migration-holds.json`, `cubicle inventory`) holds, stale or
  does not list it, a person is at the viewer (`computer_takeover` records a lease
  that lasts as long as the URL, 30 minutes by default; `computer_takeover_end` lifts it), or an execution lease is held (`computer_lease`).
- **draining:** in-flight calls finish, new calls on that computer are refused.
- **checkpointing:** the browsers of the computer are closed through the
  launcher and verified gone (a browser that had to be killed fails the
  checkpoint), the Cookies/Web Data/Login Data databases are read-checked, files
  left in `~/Downloads` or `~/Desktop` stop the finish (move them into
  `~/work`), then the identity bundle and `~/work` are written (tar must exit
  0; encrypted, flushed, renamed, directory flushed), read back (checksum, listing)
  and published in one short ledger transaction under the computer's fencing token.
- **ready-to-retire / deleting:** the commit is journalled before the VM is
  deleted; the delete is by immutable VM identity, only if it is still the VM
  that was saved.
- **retained:** the VM stays, the previous generation is untouched, and
  `computer list` shows `retire: {state, reason}` (for example
  `browser-did-not-exit`, `unsaved-files`, `lease-lost`, `checkpoint-failed`,
  `delete-failed`, `held`). One status, no repeated prompts; fix it and call finish again.

The journal (`operations` table) makes every step idempotent. If the process
dies, the sweep continues from the last journalled step once the operation's
lease has lapsed: bundle written but not committed (the bundle is replaced by a
fresh one), committed but VM not deleted (deleted now), VM deleted but ledger not
updated (ledger updated). It never deletes before a checkpoint is committed.

The sweep also:

- **checkpoints before it sleeps** an identity/project computer, so a lost disk costs nothing;
- **retires on expiry**: after the same 14 days (stopped, no pending wake-up, owner not paused)
  an identity/project computer is finished (saved, then deleted) instead of archived.
  A retained one waits for a person or an explicit finish. Idle alone never retires;
- **prunes** superseded generations once their recovery window (default 7 days,
  `CUBICLE_RETENTION_MS`) has passed, never the default or the base of a running
  computer, and removes unreferenced bundle files older than the window.

## Archive

A computer made the plain way is archived when all of these hold:

1. stopped and unused for **14 days** (last tool call, claim, start or stop);
2. its owner session (and last claim holder) has no pending wake-later and is
   not paused in BetterAgentView;
3. it is neither adopted nor shared;
4. the migration hold list does not hold it (a held, stale or unlisted VM is skipped and reported as `archive_held`).

Archiving boots the VM, closes every browser cleanly, finds every Chromium
user-data directory under the home (a `Local State` file at most 4 levels
down, plus the ledger's profiles, plus `~/work` when it has files), writes them as one encrypted archive, reads
the archive back to check every profile is in it, and only then stops and
deletes the VM and its disk. The ledger keeps the computer with state
`archived`. If anything fails, nothing is deleted (`archive_failed` event).

Using an archived computer by name (any tool call, or `computer_create` with
the same name) restores it: a new VM under the same Cubicle id and owner, with
the newest saved profiles put back.

## Archive format

`tar -czf` of the profile directories, relative to the home, without caches
(Cache, Code Cache, GPU/shader/Dawn caches, component and model stores, crash
reports) and singleton locks. Service Worker CacheStorage and ScriptCache are
kept: they hold what a registered service worker needs to start. Cookies,
Local Storage, IndexedDB, Login Data, Preferences and the rest stay.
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
| `CUBICLE_RETENTION_MS` | 604800000 | how long superseded identity generations are kept |
| `CUBICLE_IDENTITY_DIR` / `CUBICLE_WORKSPACE_DIR` | ~/.cubicle/identities, ~/.cubicle/workspaces | saved identity generations and project workspaces |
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
