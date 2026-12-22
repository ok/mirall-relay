// Bounds half-open pairings: the ones whose second peer has not arrived.
//
// Refusing newcomers at the ceiling would let anyone who fills it lock everybody
// else out, so the ceiling makes room instead: the session holding the most
// pairings goes, and among equals the one waiting longest. An honest client holds
// one, for about as long as its partner takes to connect.
//
// `session._pairing` is blind-relay internals: the tokens a session still waits
// on, oldest first. Without it the ceiling drops the session that pushed past it,
// and nothing times out.
import { monotonicMs } from './clock.js'

// hyperdht clients give up on a pairing after 15 s, so twice that is nobody's
// live attempt.
export const PAIRING_TIMEOUT_MS = 30_000
const SWEEP_MS = 5_000

export function makePairingGuard ({ maxPending, pending, onDrop, now = monotonicMs, autoStart = true }) {
  const waiting = new Map() // session -> { token, since }, for its oldest pairing

  function refresh (session) {
    const token = session._pairing?.values().next().value
    if (token === undefined) waiting.delete(session)
    else if (waiting.get(session)?.token !== token) waiting.set(session, { token, since: now() })
  }

  function drop (session, reason) {
    waiting.delete(session)
    onDrop(session, reason)
  }

  function largest () {
    let found = null
    for (const [session, { since }] of waiting) {
      const size = session._pairing.size
      if (!found || size > found.size || (size === found.size && since < found.since)) found = { session, size, since }
    }
    return found?.session
  }

  // Call after a session's data has been read.
  function observe (session) {
    refresh(session)
    while (pending() > maxPending) {
      const victim = largest() || session
      drop(victim, 'pending-pairings')
      if (victim === session) return
    }
  }

  function sweep () {
    for (const session of [...waiting.keys()]) {
      refresh(session)
      const entry = waiting.get(session)
      if (entry && now() - entry.since > PAIRING_TIMEOUT_MS) drop(session, 'pairing-timeout')
    }
  }

  const timer = autoStart ? setInterval(sweep, SWEEP_MS) : null
  timer?.unref?.()

  return {
    observe,
    sweep,
    forget: (session) => { waiting.delete(session) },
    stop: () => clearInterval(timer)
  }
}
