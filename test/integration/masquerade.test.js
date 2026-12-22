// A tunnel that masquerades inbound traffic replaces the sender's address on
// every flow the relay did not start. The port is still open, so the
// reachability probe has to accept ping-backs that arrive from the gateway.
import test from 'node:test'
import assert from 'node:assert/strict'
import DHT from 'hyperdht'
import { createTestnet } from '../helpers/make-relay.js'

const GATEWAY = '10.0.0.1'

function masqueradeInbound (socket) {
  const seen = { packets: 0 }
  const emit = socket.emit
  socket.emit = function (name, ...args) {
    if (name !== 'message') return emit.call(this, name, ...args)
    const [buffer, from] = args
    seen.packets++
    return emit.call(this, name, buffer, { ...from, host: GATEWAY })
  }
  return seen
}

test('the reachability probe passes behind a masquerading tunnel', async (t) => {
  const testnet = await createTestnet(10)
  t.after(() => testnet.destroy())

  const dht = new DHT({ bootstrap: testnet.bootstrap, port: [0, 0], host: '127.0.0.1' })
  t.after(() => dht.destroy({ force: true }))
  await dht.io.bind()
  const inbound = masqueradeInbound(dht.io.serverSocket)
  await dht.fullyBootstrapped()

  // The probe needs a settled address sample, which a few lookups provide.
  for (let i = 0; i < 3 && dht.firewalled; i++) {
    await dht.findNode(dht.table.id).finished()
    await dht._updateNetworkState(true)
  }

  assert.ok(inbound.packets > 0, 'ping-backs reached the server socket')
  assert.equal(dht.firewalled, false)
})
