#!/usr/bin/env bun
/**
 * Move adopted macOS computers between the Cua-based Lume backend and the
 * direct one. Dry run unless --apply. See docs/macos.md, "Cutting over".
 *
 *   bun bin/lume-direct-cutover.ts <computer name>... [--apply] [--rollback] [--trust-ledger-uid]
 */
import { existsSync, readFileSync } from 'node:fs'
import { Ledger } from '../src/ledger'
import { LumeDirectBackend } from '../src/backend/lume-direct'
import { cutover } from '../src/backend/lume-direct-cutover'
import { rawLeases } from '../src/signals'
import { cubicleHome } from '../src/paths'

const args = Bun.argv.slice(2)
const flag = (f: string) => args.includes(f)
const names = args.filter((a) => !a.startsWith('--'))
if (!names.length) {
  console.error('usage: bun bin/lume-direct-cutover.ts <computer name>... [--apply] [--rollback] [--trust-ledger-uid]')
  process.exit(2)
}
const ledger = new Ledger()
const backend = new LumeDirectBackend()
const cuaDir = process.env.CUBICLE_CUA_STATE_DIR ?? `${process.env.HOME}/.cua/sandboxes`
let failed = false
for (const n of names) {
  const c = ledger.computers().find((x) => x.name === n)
  if (!c) {
    console.error(`no computer named ${n}`)
    failed = true
    continue
  }
  const plan = await cutover(
    {
      ledger,
      backend,
      cuaRecord: (name) => (existsSync(`${cuaDir}/${name}.json`) ? JSON.parse(readFileSync(`${cuaDir}/${name}.json`, 'utf8')) : null),
      leases: (id) => rawLeases(id),
      dir: `${cubicleHome()}/migrations`,
      trustLedgerUid: flag('--trust-ledger-uid'),
    },
    c,
    { apply: flag('--apply'), rollback: flag('--rollback') },
  )
  console.log(`${plan.computer} (${plan.direction}): ${plan.applied ? 'APPLIED' : plan.ok ? 'ready (dry run, pass --apply)' : 'BLOCKED'}`)
  for (const k of plan.checks) console.log(`  ${k.ok ? 'ok  ' : 'FAIL'} ${k.name}: ${k.detail}`)
  if (plan.change) console.log('  change:', JSON.stringify(plan.change))
  if (!plan.ok) failed = true
}
process.exit(failed ? 1 : 0)
