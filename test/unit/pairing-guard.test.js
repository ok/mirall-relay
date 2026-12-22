import test from 'node:test'
import assert from 'node:assert/strict'
import { makePairingGuard, PAIRING_TIMEOUT_MS } from '../../src/pairing-guard.js'
import { fakeClock } from '../helpers/clock.js'

function make (maxPending = 3) {
  const now = fakeClock(0)
  const dropped = []
  const live = new Set()
  const pending = () => [...live].reduce((n, s) => n + s._pairing.size, 0)
  const guard = makePairingGuard({
    maxPending,
    pending,
    now,
    autoStart: false,
    onDrop: (session, reason) => { dropped.push([session.name, reason]); live.delete(session) }
  })
  const session = (name, ...tokens) => {
    const s = { name, _pairing: new Set(tokens) }
    live.add(s)
    return s
  }
  return { guard, pending, now, dropped, session }
}

test('at the ceiling the connection holding the most pairings makes room', () => {
  const { guard, pending, now, dropped, session } = make()
  const honest = session('honest', 'a')
  guard.observe(honest)
  now.advance(100)
  guard.observe(session('hoarder', 'b', 'c'))
  now.advance(100)
  assert.deepEqual(dropped, [], 'the ceiling itself is allowed')

  guard.observe(session('newcomer', 'd'))
  assert.deepEqual(dropped, [['hoarder', 'pending-pairings']])
  assert.equal(pending(), 2)
})

test('among equals the one that has waited longest makes room', () => {
  const { guard, now, dropped, session } = make()
  for (const name of ['first', 'second', 'third', 'newcomer']) {
    guard.observe(session(name, name))
    now.advance(10)
  }
  assert.deepEqual(dropped, [['first', 'pending-pairings']])
})

test('a pairing nobody completes is dropped after the limit, and only then', () => {
  const { guard, now, dropped, session } = make()
  guard.observe(session('waiting', 'a'))
  now.advance(PAIRING_TIMEOUT_MS)
  guard.sweep()
  assert.deepEqual(dropped, [])
  now.advance(1)
  guard.sweep()
  assert.deepEqual(dropped, [['waiting', 'pairing-timeout']])
})

test('a completed pairing no longer counts, and a later one gets its own limit', () => {
  const { guard, now, dropped, session } = make()
  const s = session('busy', 'a')
  guard.observe(s)
  now.advance(PAIRING_TIMEOUT_MS - 1)
  s._pairing.delete('a')
  s._pairing.add('b')
  guard.observe(s)
  now.advance(PAIRING_TIMEOUT_MS - 1)
  guard.sweep()
  assert.deepEqual(dropped, [])

  s._pairing.clear()
  now.advance(PAIRING_TIMEOUT_MS)
  guard.sweep()
  assert.deepEqual(dropped, [], 'nothing is waiting any more')
})
