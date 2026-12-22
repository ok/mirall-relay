// Starting up either takes the configured ports or fails before the relay's key
// is announced: a second process must not displace the healthy one.
import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import net from 'node:net'
import { startRelay, stopRelay, RelayNode } from '../../src/index.js'
import { createTestnet, testConfig, startTestRelay } from '../helpers/make-relay.js'

function occupyUdp (t) {
  const socket = dgram.createSocket('udp4')
  t.after(() => socket.close())
  return new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(socket.address().port)))
}

function occupyTcp (t) {
  const server = net.createServer()
  t.after(() => server.close())
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

const quiet = { silent: true, collectDefault: false }

test('a taken UDP port fails startup and names the port', async (t) => {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())
  const port = await occupyUdp(t)

  await assert.rejects(async () => {
    const app = await startRelay(testConfig(testnet, { MIRALL_RELAY_PORT: String(port) }), quiet)
    t.after(() => stopRelay(app))
  }, new RegExp(`UDP port ${port} `))
})

test('a taken admin port fails startup before the key is announced', async (t) => {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())
  const adminPort = await occupyTcp(t)

  const start = t.mock.method(RelayNode.prototype, 'start')

  await assert.rejects(
    startRelay(testConfig(testnet, { MIRALL_RELAY_ADMIN_PORT: String(adminPort) }), quiet),
    { code: 'EADDRINUSE' }
  )
  assert.equal(start.mock.callCount(), 0)
})

test('port 0 takes a free port from the OS, not the default one', async (t) => {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())
  const relay = await startTestRelay(testnet)
  t.after(() => relay.stop())
  const { port } = relay.relay.dht.io.serverSocket.address()
  assert.ok(port < 49737 || port > 49742, `bound ${port}`)
})
