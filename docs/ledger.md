# The Cubicle ledger

Cubicle records every computer it manages in `~/.cubicle/ledger.db` (SQLite,
WAL mode, file mode 0600). `CUBICLE_HOME` moves the whole directory.

Every change also rewrites `~/.cubicle/ledger.json`, a read-only export for
other tools (BetterAgentView reads it to show owners next to per-VM disk use).
The export is written inside the same SQLite write transaction as the change,
to a temp file that is fsynced and then renamed over the old one. Readers never
see a half-written file, and the file is never older than the database.

The export never contains agent tokens.

## ledger.json, version 1

```json
{
  "version": 1,
  "generated_at": "2026-12-15T15:02:11.481Z",
  "computers": [
    {
      "id": "cmp_3f9a0c1d2e4b",
      "name": "main",
      "cua_id": "local:cubicle-main-2e4b",
      "cua_uid": "2026-12-15T14:21:05.453223+00:00|sha256:65508f...",
      "backend": "cua-qemu",
      "owner": "opencode:ses_27a0...",
      "owner_label": "opencode:ses_27a0...",
      "state": "running",
      "created_at": "2026-12-15T14:20:58.120Z",
      "last_used_at": "2026-12-15T15:02:11.470Z",
      "image": "ghcr.io/trycua/linux@sha256:65508f...",
      "chromium_version": "156.0.8078.149",
      "profiles": [
        {
          "name": "default",
          "path": "/home/cua/.cubicle/profiles/default",
          "sites": ["github.com"],
          "accounts": ["moritz"],
          "last_verified_login": "2026-12-15T14:40:00.000Z"
        }
      ],
      "disk_paths": ["/Users/m/.cua/vmm/qemu/cubicle-main-2e4b"],
      "backups": [
        {
          "id": "bak_0c9e1f2a3b4d",
          "path": "/Users/m/.cubicle/backups/cmp_3f9a0c1d2e4b/2026-12-15T14-50-00-000Z-bak_0c9e1f2a3b4d",
          "created_at": "2026-12-15T14:50:03.000Z",
          "bytes": 3758096384,
          "clone": true
        }
      ]
    }
  ]
}
```

Fields:

| field | meaning |
|---|---|
| `id` | Stable Cubicle id. Survives stop/start, restore and recreate. |
| `name` | Unique among one owner's computers. |
| `cua_id` | The Cua sandbox ref. Changes when a computer is restored onto a new VM. |
| `cua_uid` | Identity of that exact VM: the Cua daemon's `created_at` plus the image digest. If a different VM ever appears under the same `cua_id`, Cubicle refuses to use it. |
| `backend` | `cua-qemu` (default), `e2b`, or `fake` in tests. |
| `owner` | Agent id. `opencode:<session id>` or `claude:<session id>` for identities issued from a harness session, otherwise the name given to `cubicle agent token --name`. `shared` means every agent sees it and one at a time holds a claim (adopted computers start this way). `unassigned` means no agent can see it. |
| `shared` | `true` when `owner` is `shared`. |
| `claim` | For a shared computer, who holds it: `{ holder, since, expires_at }` (ISO times; `expires_at` moves forward with every action). A claim whose `expires_at` has passed is free. `null` when nobody holds it or the computer is not shared. |
| `state` | `creating`, `running`, `stopped`, `unavailable` (VM missing or unreachable), `erased`. Erased computers stay in the export with empty `disk_paths` so their backups remain findable. |
| `profiles` | Browser profiles on the computer. `sites`/`accounts` are labels only; never secrets. |
| `disk_paths` | Host directories holding the VM's disk. Sum their sizes for disk use. The directory's `disk.qcow2` is an overlay on a shared base image in `~/.cua/vmm/qemu/_golden`, which is not counted here. |
| `adopted` | `true` for a VM registered with `cubicle adopt` rather than created by Cubicle. |
| `protected` | Why erase and recreate refuse this computer, or `null`. Adopted computers need `--force-adopted`. |
| `backups` | Full-disk backups. `bytes` is the logical size; with `clone: true` the copy shares blocks with the source on the same APFS volume, so it costs far less real space until the VM diverges. |

New fields may be added within version 1. A breaking change bumps `version`.

## Tables

`agents` (id, label, session_key, token, created_at), `computers`, `backups`,
`leases` (per-action lock between processes), `claims` (who holds a shared
computer) and `events` (audit log: created, adopted, started, stopped,
reassigned, shared, claimed, released, erased, backup, restored). Read the
audit log with `cubicle events [computer]`.
