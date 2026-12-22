# Backups and restore

A backup is the computer's whole disk, not just the browser profile. The guest
keyring, every browser profile, files and installed software come back exactly.

```sh
cubicle backup <computer>           # stops it, copies the disk, starts it again
cubicle backup <computer> --leave-stopped
cubicle backups [computer]
cubicle restore <backup>            # the computer's VM is gone: same id and owner, new VM
cubicle restore <backup> --as copy  # the computer still exists: a second computer from the backup
cubicle recreate <computer> --confirm <computer>   # new VM, same disk and id
```

## What is copied

A Cua QEMU VM keeps its disk in `~/.cua/vmm/qemu/<vm>/disk.qcow2`, a qcow2
overlay on a shared base image in `~/.cua/vmm/qemu/_golden/`. A backup copies
the overlay, the UEFI variables (`efivars.qcow2`) and every image in the
backing chain, then repoints the copied overlay at its copied bases with
relative paths, so a backup directory stands on its own and can be moved.
`qemu-img check` runs on the result. A `manifest.json` records the image
reference, sizes, the original paths and the computer's ledger entry.

Consistency: the VM must be stopped. QEMU holds a write lock on a running disk,
and `cubicle backup` stops the computer first (closing every browser profile
cleanly and syncing), then starts it again unless `--leave-stopped` is given.

## Identity generations and finish

Saved identity generations and project workspaces are not disk backups. They
are encrypted bundles in `~/.cubicle/identities/<identity id>/` and
`~/.cubicle/workspaces/<project id>/` (`<operation id>.tar.gz.age`), recorded in
the ledger with a checksum. Decrypt one by hand like an archive
(`op read ... | age -d -i - FILE | tar -tzf -`).

When `computer_finish` fails the computer is kept and shows
`retire: {state: "retained", reason}` in `computer_list` (`cubicle events <computer>`
has the history). The previous generation is untouched. Fix the reason and call
finish again; it continues. If the host died mid-finish, the next sweep resumes it:

| Died after | State found | Sweep does |
|---|---|---|
| bundle written, ledger not committed | op `checkpointing`, an unreferenced bundle file | checkpoints again (new bundle replaces it), then deletes |
| ledger committed, VM not deleted | op `published` | deletes the VM |
| VM deleted, ledger not updated | op `deleting`, VM missing | marks the computer retired |

An orphan bundle (no ledger row) is removed once it is older than the recovery
window. A generation whose file is gone or altered blocks `computer_create` with
a clear error (`cubicle identity versions <name>` lists the generations and
which still exist); an older retained branch can be promoted by an admin from its bundle.
Host power loss is covered by flushing the file and directory before the ledger
commit; it has not been tested with a real power cut.

## Space

Copies use APFS clones (`cp -c`): instant, and they share blocks with the
source until either side changes. A clone on the same disk protects against a
deleted or corrupted VM, not against losing the Mac. For off-machine disaster
recovery, copy the backup directory to another disk; that copy costs the full
logical size (the base image alone is about 3 GB).

Before writing, Cubicle checks free space and refuses if the copy could leave
less than `CUBICLE_MIN_FREE_GB` (default 5) free. A clone onto the same volume
needs only the margin; a copy to another volume needs its full size plus the
margin. Backups go to `~/.cubicle/backups/<computer id>/`, or
`CUBICLE_BACKUP_DIR`.

## Restore

Restore creates a new Cua QEMU VM from the backup's pinned image, stops it
before first use, replaces its disk and UEFI variables with clones from the
backup (the bases are cloned into the VM's own directory), and boots it. If the
original computer's VM is gone, the ledger entry is reused: same Cubicle id,
owner and profiles, new `cua_id`. The new VM has a new hostname; the browser
launcher clears the old host's singleton lock on first use.

## Tested

`test/cua.integration.test.ts` (run with `CUBICLE_REAL_CUA=1`) does this end to
end on a disposable VM: it sets a persistent HttpOnly cookie and a localStorage
value from a test origin served inside the VM, closes the profile, backs up,
erases the VM, restores, and checks with a headless Chromium on the same
profile that the server receives the cookie and the page reads the
localStorage value. No real site or real profile is involved.
