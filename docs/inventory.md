# Migration inventory

`cubicle inventory [--json|--md] [--no-write]` answers, for every VM Cua knows about and every ledger row: is it safe to migrate, and who uses it? It is read-only. It lists, stats and reads; it never starts, stops, renames or deletes a VM, never writes a Cua record or a ledger row, and opens no browser profile. Its one write is the hold list, `~/.cubicle/migration-holds.json` (`--no-write` skips even that).

## Sources

- `cua --json sandbox ls` and the daemon records in `~/.cua/sandboxes/*.json` (created_at plus image digest identify one exact VM).
- The ledger, opened read-only: owner, adopted, shared, state, claims, leases, last events, backups, profile names.
- Raw cua leases (`space-lease`), wake-later reminders, the BetterAgentView paused file.
- Live host processes holding a VM's directory (`vmPids`).
- OpenCode session history (`history-v1.db`, opened read-only, FTS): sessions that mention a VM's Cua name or ledger name, with title, last update, archived. The session running the inventory and its parents are ignored.
- Disk: logical bytes and allocated bytes (blocks * 512) of the VM's directories.
- Browser profile directories, by name only, and only for VMs that are already running (one read-only `find` for `Local State` files). A stopped VM is never started; its profile names come from the ledger.

## Verdicts

1. **protected**: adopted, shared, a macOS VM (either Mac), or not a VM at all (a direct host connection).
2. **busy**: running, live host process, live claim or lease, or its owner or holder session is active (updated within an hour, or mid-turn).
3. **migratable**: a Cubicle ledger row exists, the VM is stopped, and nothing references it. Safe to migrate (save its profiles); not permission to delete.
4. **unresolved**: anything else, with the reasons: no ledger row, ledger state unavailable, a recreated VM under an old name, Cubicle activity within 24 h, an owner session open and updated within 24 h, a pending wake-up, a paused session, another session that mentions it and is recent, or any source that could not be read. Unknown means unresolved.

Thresholds are in `THRESHOLDS` (src/inventory.ts).

Ledger rows with no Cua VM are `gone` when erased or archived, otherwise unresolved. VM directories Cua does not list are unresolved.

## Hold list and the check other code uses

`src/holds.ts` exports `holdFor(handle, { uid? })` and `assertNotHeld(handle, { uid? })`. Deletion paths call them first. They fail closed: a missing, unreadable, older than 24 h or wrong-version file, an unlisted VM, or an identity (created_at|digest) that no longer matches all count as held. Only a fresh `migratable` entry passes.
