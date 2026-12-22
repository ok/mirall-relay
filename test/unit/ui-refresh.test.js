// The browser refresh loop's decisions. refresh.client.js only touches the DOM inside
// start(), which is guarded on `document` existing — so importing it here runs
// nothing, and the three things that can silently stop the page updating are
// testable without a browser or a DOM library.
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderPage } from '../../src/operator/status/page.js'
import { statusFixture } from '../helpers/status-fixture.js'
import { readField, shouldReload, applyFields, accessSignature, reachabilitySignature } from '../../src/operator/status/refresh.client.js'
import { formatField } from '../../src/operator/format.js'

const STATUS = {
  uptimeSeconds: 11520,
  reachability: {
    state: 'reachable',
    probed: true,
    portRandomized: false,
    ephemeralConfigured: false,
    publicHost: '203.0.113.9',
    publicPort: 49737,
    port: 49737,
    bootstrapped: true,
    dhtNodes: 128,
    bound: { host: '0.0.0.0', port: 49737, family: 4 }
  },
  traffic: { bytesRelayed: 1536, pairings: { matched: 7 } },
  access: { mode: 'open', banned: 0, allowlisted: null, members: null, refusedLastHour: 0 }
}

function fakeNode (field, format, textContent = '') {
  return { dataset: { field, format }, textContent }
}

function fakeRoot (nodes) {
  return { querySelectorAll: () => nodes }
}

test('readField walks the dotted paths the page actually uses', () => {
  // Every one of these strings appears in a data-field attribute in the rendered
  // page; a typo in the walk stops every counter silently.
  assert.equal(readField(STATUS, 'traffic.bytesRelayed'), 1536)
  assert.equal(readField(STATUS, 'traffic.pairings.matched'), 7)
  assert.equal(readField(STATUS, 'uptimeSeconds'), 11520)
  assert.equal(readField(STATUS, 'access.banned'), 0)
  assert.equal(readField(STATUS, 'reachability.bootstrapped'), true)
})

test('readField gives up rather than throwing on a path that is not there', () => {
  assert.equal(readField(STATUS, 'traffic.nope'), undefined)
  assert.equal(readField(STATUS, 'traffic.pairings.nope.deeper'), undefined)
  assert.equal(readField({ traffic: { pairings: null } }, 'traffic.pairings.matched'), undefined)
})

test('formatField uses the same formatters the server rendered with', () => {
  assert.equal(formatField(1536, 'bytes'), '1.5 KiB')
  assert.equal(formatField(11520, 'duration'), '3h 12m')
  assert.equal(formatField(1234, 'count'), '1,234')
  assert.equal(formatField(true, 'bool'), 'yes')
  assert.equal(formatField('plain', undefined), 'plain')
})

test('applyFields patches only what changed', () => {
  const changed = fakeNode('traffic.bytesRelayed', 'bytes', '0 B')
  const unchanged = fakeNode('uptimeSeconds', 'duration', '3h 12m')
  const missing = fakeNode('traffic.nothing', 'count', 'keep me')

  applyFields(fakeRoot([changed, unchanged, missing]), STATUS)

  assert.equal(changed.textContent, '1.5 KiB')
  assert.equal(unchanged.textContent, '3h 12m')
  assert.equal(missing.textContent, 'keep me', 'an absent field must not blank the cell')
})

test('any change to the server-rendered reachability block asks for the page again', () => {
  // The verdict, the symmetric-NAT note, the remediation list, the observed
  // address and the local socket are all server-rendered prose, and NONE of them
  // is a data-field. Patching numbers over a stale verdict would be a lie.
  const dataset = { reachability: reachabilitySignature(STATUS.reachability) }
  assert.equal(shouldReload(STATUS, dataset), false)

  const changes = [
    ['state', { state: 'firewalled' }],
    ['state', { state: 'port-unstable' }],
    ['probed', { probed: false }],
    // dht-rpc's NAT sampler learns host and port after boot, so randomization is
    // part of the server-rendered reachability state, not a boot constant.
    ['portRandomized', { portRandomized: true }],
    ['publicHost', { publicHost: '198.51.100.7' }],
    ['publicPort', { publicPort: 0 }],
    ['bound port', { bound: { host: '0.0.0.0', port: 54949, family: 4 } }]
  ]
  for (const [what, patch] of changes) {
    const next = { reachability: { ...STATUS.reachability, ...patch } }
    assert.equal(shouldReload(next, dataset), true, `${what} must trigger a reload`)
  }
})

test('the signature ignores what the page patches in place', () => {
  // dhtNodes and bootstrapped ARE data-fields, so they must not force a reload
  // every five seconds.
  const dataset = { reachability: reachabilitySignature(STATUS.reachability) }
  const churn = { reachability: { ...STATUS.reachability, dhtNodes: 999, bootstrapped: false } }
  assert.equal(shouldReload(churn, dataset), false)
})

test('a change in the access card asks for the page, not a field patch', () => {
  // accessSentence and accessWarning are server-rendered prose with no
  // data-field, so applyFields cannot reach them: minting the first invite while
  // the page is open has to reload it or the heading keeps saying nobody may
  // connect while the Members row reads 1.
  const invite = { ...STATUS, access: { mode: 'invite', members: { active: 0, total: 0 }, allowlisted: 0, banned: 0 } }
  const dataset = {
    reachability: reachabilitySignature(invite.reachability),
    access: accessSignature(invite.access)
  }
  assert.equal(shouldReload(invite, dataset), false, 'nothing has moved')

  const minted = { ...invite, access: { ...invite.access, members: { active: 1, total: 1 }, allowlisted: 1 } }
  assert.equal(shouldReload(minted, dataset), true, 'a first member changes the prose')

  const flipped = { ...invite, access: { ...invite.access, mode: 'open' } }
  assert.equal(shouldReload(flipped, dataset), true, 'and so does the mode')

  const listed = { ...invite, access: { ...invite.access, allowlisted: 2 } }
  assert.equal(shouldReload(listed, dataset), true, 'and the static key count the pill shows')
})

test('a restarted relay asks for the page, whose version and key may be old', () => {
  const status = { ...STATUS, startedAt: '2026-01-01T00:00:00.000Z' }
  const dataset = { reachability: reachabilitySignature(STATUS.reachability), started: status.startedAt }
  assert.equal(shouldReload(status, dataset), false)
  assert.equal(shouldReload({ ...status, startedAt: '2026-01-02T00:00:00.000Z' }, dataset), true)
})

test('the page stamps the start time the refresh compares', () => {
  const status = statusFixture({ startedAt: '2026-01-01T00:00:00.000Z' })
  assert.match(renderPage(status), /data-started="2026-01-01T00:00:00\.000Z"/)
  assert.match(renderPage({ ...status, startedAt: null }), /data-started=""/)
})

test('a dataset from a render that stamped no access signature does not loop', () => {
  // An operator holding a page open across an upgrade must not get a reload every
  // five seconds forever.
  const dataset = { reachability: reachabilitySignature(STATUS.reachability) }
  assert.equal(shouldReload(STATUS, dataset), false)
})
