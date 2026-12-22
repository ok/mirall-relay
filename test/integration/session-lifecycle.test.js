// A session's socket, its slot under MAX_SESSIONS_PER_KEY, and its key's
// admission stand or fall together.
import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import Relay from 'blind-relay'
import { createTestnet, startTestRelay, makeDialer, waitFor, metricValue } from '../helpers/make-relay.js'

async function rig (t, overrides) {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())
  const relay = await startTestRelay(testnet, overrides)
  t.after(() => relay.stop())
  const client = await makeDialer(testnet)
  t.after(() => client.destroy())
  const keyHex = b4a.toString(client.dht.defaultKeyPair.publicKey, 'hex')

  function dial () {
    const socket = client.dht.connect(relay.relay.publicKey)
    socket.on('error', () => {})
    return socket
  }
  return { relay, client, keyHex, dial }
}

// Resolves once the relay end of the blind-relay channel is up.
function openChannel (socket) {
  const channel = Relay.Client.from(socket, { id: socket.publicKey })
  return new Promise((resolve, reject) => {
    channel.once('open', () => resolve(channel))
    socket.once('close', () => reject(new Error('socket closed before the channel opened')))
  })
}

test('a key banned while its handshake is in flight does not get a session', async (t) => {
  const { relay, keyHex, dial } = await rig(t)

  // The ban lands after the handshake was admitted and before the connection opens.
  const { firewall } = relay
  const admit = firewall.firewall
  firewall.firewall = (...args) => {
    const rejected = admit(...args)
    firewall.ban(keyHex)
    assert.equal(relay.relay.destroySessionsFor(keyHex), 0, 'there is nothing to close yet')
    return rejected
  }

  dial()
  await waitFor(
    async () => (await metricValue(relay.metrics, 'relay_sessions_rejected_total', { reason: 'banned' })) > 0,
    { message: 'the open connection to be refused' }
  )
  assert.equal(relay.meter.sessionCount(keyHex), 0)
  assert.equal(await metricValue(relay.metrics, 'relay_sessions_accepted_total'), 0)
})

test('closing the relay channel closes the connection it ran on', async (t) => {
  const { relay, keyHex, dial } = await rig(t, { MIRALL_RELAY_MAX_SESSIONS_PER_KEY: '1' })

  const socket = dial()
  const channel = await openChannel(socket)
  assert.equal(relay.meter.sessionCount(keyHex), 1)

  channel.destroy()
  await waitFor(() => socket.destroyed, { message: 'the relay to close the socket' })
  assert.equal(relay.meter.sessionCount(keyHex), 0)
})

test('shutdown does not wait for a client whose partner never came', async (t) => {
  const { relay, client, dial } = await rig(t)
  const socket = dial()
  const channel = await openChannel(socket)
  const request = channel.pair(true, Relay.token(), client.dht.createRawStream())
  request.on('error', () => {})
  request.resume()
  await waitFor(() => relay.relay.relayStats().pairings.pending === 1, { message: 'the half-open pairing' })

  const startedAt = Date.now()
  await relay.stop()
  assert.ok(Date.now() - startedAt < 3000, `shutdown took ${Date.now() - startedAt} ms`)
})

test('one connection cannot exceed the half-open pairing ceiling', async (t) => {
  const { relay, client, dial } = await rig(t, { MIRALL_RELAY_MAX_PENDING: '3' })
  const socket = dial()
  const channel = await openChannel(socket)

  for (let i = 0; i < 4; i++) {
    const request = channel.pair(true, Relay.token(), client.dht.createRawStream())
    request.on('error', () => {})
    request.resume()
  }

  await waitFor(() => socket.destroyed, { message: 'the relay to drop the connection' })
  assert.equal(relay.relay.relayStats().pairings.pending, 0)
  assert.equal(await metricValue(relay.metrics, 'relay_sessions_rejected_total', { reason: 'pending-pairings' }), 1)
})

// Asks for both ends of a pairing over one channel. Client.pair() refuses to, so
// the messages are sent directly, as a hostile client would.
function pairWithItself (channel, id) {
  const token = Relay.token()
  for (const isInitiator of [true, false]) channel._pair.send({ isInitiator, token, id, seq: 0 })
}

test('one connection cannot exceed the link ceiling, and leaves no link behind', async (t) => {
  const { relay, dial } = await rig(t, { MIRALL_RELAY_MAX_ACTIVE_LINKS: '4' })
  const socket = dial()
  const channel = await openChannel(socket)

  for (let id = 1; id <= 4; id++) pairWithItself(channel, id)
  await waitFor(() => relay.relay.relayStats().pairings.matched === 4, { message: 'the pairings to be matched' })
  assert.equal(relay.meter.activeLinks, 4)

  socket.destroy()
  await waitFor(() => relay.meter.activeLinks === 0, { message: 'the links to close with their session' })
})
