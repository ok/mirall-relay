// The relay bridges peers that come to it; it never dials a key a client names.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTestnet, startTestRelay, makeEchoPeer, makeDialer, waitFor, metricValue
} from '../helpers/make-relay.js'

test('a handshake asking the relay to dial a third party is refused', async (t) => {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())

  const relay = await startTestRelay(testnet)
  t.after(() => relay.stop())

  const thirdParty = await makeEchoPeer(testnet)
  t.after(() => thirdParty.destroy())

  const client = await makeDialer(testnet)
  t.after(() => client.destroy())

  const socket = client.dht.connect(relay.relay.publicKey, { relayThrough: thirdParty.publicKey })
  socket.on('error', () => {})
  t.after(() => socket.destroy())

  // Wait on the refusal, not on the absence of a dial: a direct connection can
  // win the race and leave the relay with nothing to dial either way.
  await waitFor(
    async () => (await metricValue(relay.metrics, 'relay_sessions_rejected_total', { reason: 'relay-through' })) > 0,
    { message: 'the handshake to be refused', timeoutMs: 15_000 }
  )
  assert.equal(relay.relay.dht.stats.relaying.attempts, 0)
})
