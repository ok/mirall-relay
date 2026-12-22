// Starting up either takes the configured ports or fails before the relay's key
// is announced: a second process must not displace the healthy one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import dgram from 'node:dgram'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRelay, stopRelay, RelayNode } from '../../src/index.js'
import { createTestnet, testConfig, startTestRelay, waitFor } from '../helpers/make-relay.js'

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

test('a relay that is starting claims no verdict, and exits cleanly on SIGTERM', async (t) => {
  // Nothing answers at the bootstrap address, so the process stays in startup.
  const silent = await occupyUdp(t)
  const probe = net.createServer()
  const adminPort = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)))
  await new Promise((resolve) => probe.close(resolve))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-relay-startup-'))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../bin/mirall-relay.js', import.meta.url))], {
    cwd: dir,
    stdio: 'ignore',
    env: {
      ...process.env,
      MIRALL_RELAY_BOOTSTRAP: `127.0.0.1:${silent}`,
      MIRALL_RELAY_HOST: '127.0.0.1',
      MIRALL_RELAY_PORT: '0',
      MIRALL_RELAY_ADMIN_PORT: String(adminPort),
      MIRALL_RELAY_SEED_FILE: path.join(dir, 'seed'),
      MIRALL_RELAY_ROSTER_FILE: path.join(dir, 'members.json'),
      MIRALL_RELAY_ADMIN_TOKEN_FILE: path.join(dir, 'admin-token')
    }
  })
  t.after(() => child.kill('SIGKILL'))
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))

  const url = `http://127.0.0.1:${adminPort}`
  await waitFor(() => fetch(`${url}/healthz`).then((res) => res.ok, () => false), { message: 'the admin port' })
  const readyz = await (await fetch(`${url}/readyz`)).json()
  assert.equal(readyz.state, 'starting')
  assert.equal(readyz.firewalled, null, 'nothing has been probed yet')

  child.kill('SIGTERM')
  assert.deepEqual(await exited, { code: 0, signal: null })
})
