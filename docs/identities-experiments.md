# Identity experiments (real VMs, December 22 2026)

Run with `CUBICLE_REAL_CUA=1 bun test test/identities.integration.test.ts --timeout 7200000`
(through the heavy-job queue). Real local QEMU VMs named `cubicle-test-idn<run>-*`, real
Chromium through the launcher, synthetic cookies and a local fixture only: no real site,
account or profile. All test VMs were deleted afterwards. The migration hold check was the
real one (`holdCheckFor`, disposable VMs).

## (a) Profile-only A to B transfer. Proven.

A fixture served inside the VM on `http://127.0.0.1:8765` (localhost is a secure context, so
service workers work; no HTTPS certificate was involved) sets an HttpOnly cookie, a
localStorage value, an IndexedDB record and registers a service worker that puts a marker
in CacheStorage. A (started with `computer_create(identity, project)`) logged in through the
real launcher, the page reported the full state, A wrote `~/work/output/result.txt`.

- `finish` closed A's browser through the launcher (clean exit verified), checked the
  databases, wrote two encrypted bundles, read them back and committed; the whole finish took
  3.7 s for a 0.3 MB identity bundle. A's VM was gone afterwards (checked against `cua sandbox ls`).
- B, a different fresh VM from the same identity and project, with no password or code
  entered: the fixture saw the HttpOnly cookie (`auth=yes`), localStorage, the IndexedDB
  record, a registered service worker (`sw=1`) and the CacheStorage marker (`sw-marker`);
  `result.txt` was present.
- Not tested: HTTPS origins (Secure cookies; `localhost` was used), a real download into
  `~/work/downloads` (the XDG setting is written, a download was not performed), device-bound
  sessions (not copyable by design).

## (b) Concurrent copies. Partly proven.

- **Two real VMs, one generation, running at once: proven.** B and C were created in
  parallel from the same generation; both ran at the same time, each with its own private
  copy of the profile (Local State, IndexedDB, Service Worker present in each).
- **Tolerant versus rotating fixture: run on one VM, not across two.** The QEMU guests cannot
  reach the Mac (a probe VM got "connection refused" to the gateway 10.0.2.2 and to the
  Mac's LAN address) and guests cannot reach each other, so a fixture shared by two *VMs* was
  not possible. Instead one fixture server inside B was used by two private copies of the same
  generation (the restored profile and a `cp -a` of it, which is what a second VM holds),
  each in its own Chromium user-data directory:

  | request | tolerant fixture | rotating fixture |
  |---|---|---|
  | copy 1 | authenticated | authenticated (token rotated to T2) |
  | copy 2 (still holds T1) | authenticated | refused: "replay", session revoked |
  | copy 1 again | | refused: session revoked |

  This is the expected difference (RFC 9700 4.14.2 refresh-token-rotation behaviour), not a
  copying bug. Cubicle does not try to defeat it: log in again.
- **Parallel checkpoints on real VMs:** B and C checkpointed at the same time. Three
  generations are kept (the original and one branch each); the one whose browser went quiet
  last became the default (`g1@seq1 g3@seq2 g2@seq3*`: g3 published after g2 but had the
  older sequence, so it did not replace the default). The ordering races are covered
  deterministically in test/identities.test.ts.

## (c) Host worker killed at each boundary. Proven for process death.

`test/fixtures/finish-worker.ts` runs one `finish` in its own process and `SIGKILL`s itself
(no cleanup code runs) at a named boundary, on a real VM holding a synthetic cookie database
and a project file. Then the sweep logic (`reconcile`) ran in another process after the dead
process's lease (8 s) lapsed.

| killed at | state found | after the sweep |
|---|---|---|
| `checkpoint:after-bundle` | 0 committed generations, VM running, one bundle file with no ledger row | one generation, VM deleted, ledger retired |
| `checkpoint:after-commit` | 1 committed generation, VM running | no second generation, VM deleted, ledger retired |
| `retire:after-destroy` | 1 committed generation, VM already gone, ledger "deleting" | ledger retired |

In every case the saved generation decrypted on the host and held the synthetic cookie row
and the project file byte for byte, and a second sweep did nothing. This tests killing the
process, not a power cut: file and directory flushes before the ledger commit are in the code
but were not tested with a real power loss.

## Other findings

- Chromium 156 on this image keeps cookies at `Default/Cookies`, not `Default/Network/Cookies`;
  the database check and the cookie counting cover both locations.
- QEMU guests have no route to the Mac or to each other, so the shared-server concurrency
  experiment needs a fixture inside one VM.

## The same experiments on the Cua-free `qemu` backend (December 22 2026)

`CUBICLE_REAL_QEMU_IDENTITIES=1 bun test test/identities.integration.test.ts` (through heavy-job, `env -i` with an empty `HOME`,
`CUBICLE_CUA_BIN=/nonexistent/cua`, no `cua` on `PATH`; the test refuses to run otherwise and a poller fails it if a Cua process
descended from it appears). Same fixtures, same assertions, VMs named `cubicle-test-idn<run>-*`, all deleted afterwards.

* (a) A to B: A signed into the fixture (HttpOnly cookie, localStorage, IndexedDB, service worker with a CacheStorage marker), wrote
  `~/work/output/result.txt`; finish took under a second, A's VM directory and QEMU process were gone; B, a fresh VM from the
  identity, was authenticated with no password, had localStorage, IndexedDB, `sw=1`, the CacheStorage marker and the file.
* (b) B and C created in parallel from one generation, both running, each with its own private profile copy; tolerant fixture
  accepted both copies, rotating fixture revoked on replay (the expected difference); two parallel checkpoints kept three
  generations, the later sequence is the default.
* (c) The host worker SIGKILLed at `checkpoint:after-bundle`, `checkpoint:after-commit` and `retire:after-destroy`: in each case the
  sweep finished the retirement, the VM was gone, and the saved generation held the synthetic cookie and the project file byte for
  byte; a second sweep did nothing.
* Two runs, 6 of 6 each: one before the guest network was restricted, one after (guests behind `restrict=on` with the gateway;
  `qemu.integration.test.ts` also passed there, 9 of 9). Two things only the qemu backend needed: the `(b)` and `(c)` waits use the QEMU registry
  instead of `cua sandbox ls`, and `cubicle-browser` now adds the gateway proxy flags (loopback fixtures bypass the proxy).

## Session cookies (December 22 2026)

A rollout check found a session cookie (`rollout_fixture=...; HttpOnly; Path=/; SameSite=Lax`, no
Expires/Max-Age) missing in B while localStorage was restored.

**Root cause: not the copy.** Chromium 156 does not write session cookies to the profile unless
the browser is set to restore the last session, and it drops them at the next start. Probe on a
real VM, same launcher and fixture, one profile per row:

| profile | Cookies database after a clean stop | next start on the same VM |
|---|---|---|
| default policy | no row at all | `has_cookie=no` |
| policy `RestoreOnStartup: 1` from the start | `sc_session, is_persistent=0, has_expires=0, httponly=1` | `has_cookie=yes` |
| made without the policy, policy added before the restart | no row | `has_cookie=no` |

So the cookie was never in the saved bundle: the policy has to be in place on the computer that
sets the cookie, before its browser starts. A policy added to B alone cannot recover it.

**Fix:** provisioning (`src/backend/provision-cua.ts`, used by the Cua and the direct qemu
backends) adds `RestoreOnStartup: 1` to the managed policy. Computers made before that are not
modified; their saves say `session_cookies: not saved` instead of implying otherwise.
Regression test: `test/identities.integration.test.ts` (d).
