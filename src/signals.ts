/**
 * What the lifecycle sweep needs to know about the agent sessions behind
 * computers: their scheduled wake-ups (wake-later reminders) and whether
 * BetterAgentView has them paused. Both are small JSON files read once per sweep.
 */
import { existsSync, readFileSync } from 'node:fs'

export type Wake = { session: string; due: number; status: string }

export interface SessionSignals {
  /** Wake-ups for a session, pending or already delivered. */
  wakes(session: string): Wake[]
  paused(session: string): boolean
}

/** "opencode:ses_abc" or "opencode:host:ses_abc" -> "ses_abc"; named agents have no session. */
export function sessionOf(agentId: string | null | undefined): string | null {
  if (!agentId) return null
  const m = agentId.match(/(ses_[A-Za-z0-9]+)$/)
  if (m) return m[1]!
  const c = agentId.match(/^claude:(.+)$/)
  return c ? c[1]! : null
}

export const remindersPath = () => process.env.CUBICLE_WAKE_FILE ?? `${process.env.HOME}/.local/state/wake-later/reminders.json`
export const pausedPath = () =>
  process.env.CUBICLE_PAUSED_FILE ?? `${process.env.XDG_STATE_HOME ?? `${process.env.HOME}/.local/state`}/agentview/pinned-sessions.json`

const readJson = (p: string): any => {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null
  } catch {
    return null
  }
}

/** Reads both files now; build one per sweep. */
export function fileSignals(wakeFile = remindersPath(), pausedFile = pausedPath()): SessionSignals {
  const bySession = new Map<string, Wake[]>()
  const raw = readJson(wakeFile)
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!r?.session || !r?.due) continue
    if (r.status !== 'pending' && r.status !== 'delivered') continue
    const due = Date.parse(r.due)
    if (!Number.isFinite(due)) continue
    const list = bySession.get(r.session) ?? []
    list.push({ session: r.session, due, status: r.status })
    bySession.set(r.session, list)
  }
  const paused = new Set<string>()
  for (const s of readJson(pausedFile)?.sessions ?? []) {
    const id = sessionOf(String(s?.id ?? ''))
    if (id) paused.add(id)
  }
  return { wakes: (s) => bySession.get(s) ?? [], paused: (s) => paused.has(s) }
}

export const noSignals: SessionSignals = { wakes: () => [], paused: () => false }
