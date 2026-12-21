// A bridged stream is connected to the one UDP socket its peer first reached.
// A datagram for that stream arriving on the relay's other socket re-runs the
// stream's firewall hook, and blind-relay before 1.6.3 answered by connecting
// the stream a second time: an uncaught 'Already connected' that took the
// whole process, and every bridge on it, down.
import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import b4a from 'b4a'
import { createTestnet, startTestRelay, relayedPair, waitFor } from '../helpers/make-relay.js'

const UDX_HEADER_BYTES = 20
const UDX_MAGIC = 0xff
const UDX_VERSION = 1

// The smallest packet udx routes to a stream: a header naming the stream's id.
function udxPacketFor (streamId) {
  const packet = Buffer.alloc(UDX_HEADER_BYTES)
  packet[0] = UDX_MAGIC
  packet[1] = UDX_VERSION
  packet.writeUInt32LE(streamId, 4)
  return packet
}

function sendDatagram (packet, port) {
  const socket = dgram.createSocket('udp4')
  return new Promise((resolve, reject) => {
    socket.send(packet, port, '127.0.0.1', (err) => {
      socket.close()
      if (err) reject(err)
      else resolve()
    })
  })
}

function nextData (stream, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no data crossed the bridge')), timeoutMs)
    timer.unref?.()
    stream.once('data', (data) => { clearTimeout(timer); resolve(data) })
  })
}

test('a datagram for a bridged stream on the other socket leaves the relay up', async (t) => {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())

  const relay = await startTestRelay(testnet)
  t.after(() => relay.stop())

  const pair = await relayedPair(testnet, relay.relay.publicKey)
  t.after(() => pair.destroy())

  const { serverSocket, clientSocket } = relay.relay.dht.io
  const ports = [serverSocket.address().port, clientSocket.address().port]
  const otherPort = ports.find((port) => port !== pair.a.remotePort)
  assert.ok(ports.includes(pair.a.remotePort), 'the bridge runs over one of the relay sockets')

  // pair.a.remoteId is the relay's own id for its half of the bridge: any peer
  // that pairs is told it, so this takes no privileged knowledge.
  const relayHalf = [...relay.relay.dht.rawStreams].find((stream) => stream.id === pair.a.remoteId)
  const before = relayHalf.packetsReceived
  await sendDatagram(udxPacketFor(pair.a.remoteId), otherPort)
  await waitFor(() => relayHalf.packetsReceived > before, { message: 'the relay to read the datagram' })

  const crossed = nextData(pair.b)
  pair.a.write(b4a.from('still bridged'))
  assert.equal(b4a.toString(await crossed), 'still bridged')
  assert.equal(relay.meter.activeLinks, 2)
})
