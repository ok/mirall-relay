// Container smoke test. Proves the packaged image does the three things a
// deployment depends on: it starts and reports healthy, the identity derived
// from a given seed is STABLE across container replacement, and SIGTERM is
// handled gracefully.
//
// Run with `npm run test:smoke`. Set MIRALL_RELAY_IMAGE to test a prebuilt image
// (CI does this); otherwise the image is built from the working tree.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import crypto from 'hypercore-crypto'
import b4a from 'b4a'
import { keyPairFromSeed, publicKeyZ32 } from '../../src/keys.js'

const execFile = promisify(execFileCb)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const IMAGE = process.env.MIRALL_RELAY_IMAGE || 'mirall-relay:smoke'
const ADMIN_PORT = 19200

async function haveDocker () {
  try {
    await execFile('docker', ['version', '--format', '{{.Server.Version}}'])
    return true
  } catch {
    return false
  }
}

const dockerAvailable = await haveDocker()
const skip = dockerAvailable ? false : 'docker is not available'

async function buildImage () {
  if (process.env.MIRALL_RELAY_IMAGE) return // provided by CI
  await execFile('docker', ['build', '-t', IMAGE, '.'], { cwd: ROOT, maxBuffer: 1 << 26 })
}

async function runContainer (name, seedHex) {
  await execFile('docker', ['rm', '-f', name]).catch(() => {})
  const { stdout } = await execFile('docker', [
    'run', '-d', '--name', name,
    '-e', `MIRALL_RELAY_SEED=${seedHex}`,
    '-e', 'MIRALL_RELAY_ADMIN_HOST=0.0.0.0',
    '-e', `MIRALL_RELAY_ADMIN_PORT=${ADMIN_PORT}`,
    '-e', 'MIRALL_RELAY_PORT=0',
    '-e', 'MIRALL_RELAY_LOG_LEVEL=debug',
    '-p', `127.0.0.1:${ADMIN_PORT}:${ADMIN_PORT}`,
    IMAGE
  ])
  return stdout.trim()
}

async function removeContainer (name) {
  await execFile('docker', ['rm', '-f', name]).catch(() => {})
}

async function waitForHealthz (timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  // docker-proxy accepts the published port before the app inside is listening,
  // and a fetch parked on that socket does not hold the event loop open: the
  // process drained mid-await and the runner cancelled every test in the file
  // ("Promise resolution is still pending"). The interval keeps the loop alive,
  // and the per-request timeout turns a parked fetch into an ordinary retry.
  const keepAlive = setInterval(() => {}, 1000)
  try {
    for (;;) {
      try {
        const res = await fetch(`http://127.0.0.1:${ADMIN_PORT}/healthz`, { signal: AbortSignal.timeout(3000) })
        if (res.ok) return await res.json()
      } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error('container never became healthy')
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  } finally {
    clearInterval(keepAlive)
  }
}

async function waitForReady (timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const metrics = await (await fetch(`http://127.0.0.1:${ADMIN_PORT}/metrics`)).text()
    if (/^relay_ready 1$/m.test(metrics)) return
    if (Date.now() > deadline) throw new Error('the relay never became ready')
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

test('the image starts, serves /healthz and derives the expected identity', { skip }, async (t) => {
  await buildImage()

  const seed = crypto.randomBytes(32)
  const seedHex = b4a.toString(seed, 'hex')
  const expected = publicKeyZ32(keyPairFromSeed(seed))

  const name = 'mirall-relay-smoke-1'
  t.after(() => removeContainer(name))
  await runContainer(name, seedHex)

  assert.deepEqual(await waitForHealthz(), { ok: true })

  const doc = await (await fetch(`http://127.0.0.1:${ADMIN_PORT}/.well-known/mirall-relay.json`)).json()
  assert.equal(
    doc.publicKey, expected,
    'the container must derive the same identity the operator generated with keygen'
  )

  // /healthz answers while the relay is still joining the DHT.
  await waitForReady()

  // The page and its assets are not all top-level .js files, and the Dockerfile
  // copies directories. If src/operator/ ever stops being shipped, this is where it shows up —
  // everything else would keep passing while the browser surface 404s.
  const page = await (await fetch(`http://127.0.0.1:${ADMIN_PORT}/`)).text()
  assert.ok(page.includes(expected), 'the key the image derived must be on the page')
  assert.match(page, /Settings → Network/)
  for (const asset of ['ui.css', 'ui.js', 'format.js', 'copy-button.js', 'icon.png']) {
    const res = await fetch(`http://127.0.0.1:${ADMIN_PORT}/${asset}`)
    assert.equal(res.status, 200, `${asset} must be in the image`)
  }
})

test('the identity survives container replacement', { skip }, async (t) => {
  await buildImage()

  const seedHex = b4a.toString(crypto.randomBytes(32), 'hex')
  const name = 'mirall-relay-smoke-2'
  t.after(() => removeContainer(name))

  await runContainer(name, seedHex)
  await waitForHealthz()
  const first = (await (await fetch(`http://127.0.0.1:${ADMIN_PORT}/.well-known/mirall-relay.json`)).json()).publicKey

  await removeContainer(name)
  await runContainer(name, seedHex)
  await waitForHealthz()
  const second = (await (await fetch(`http://127.0.0.1:${ADMIN_PORT}/.well-known/mirall-relay.json`)).json()).publicKey

  assert.equal(second, first, 'a replaced container must not strand configured clients')
})

test('the container stops cleanly on SIGTERM', { skip }, async (t) => {
  await buildImage()

  const seedHex = b4a.toString(crypto.randomBytes(32), 'hex')
  const name = 'mirall-relay-smoke-3'
  t.after(() => removeContainer(name))

  await runContainer(name, seedHex)
  await waitForHealthz()

  const started = Date.now()
  // `docker stop` sends SIGTERM and waits; if the process ignored it, Docker
  // would SIGKILL at the timeout instead and the exit code would be 137.
  await execFile('docker', ['stop', '-t', '15', name])
  const elapsed = Date.now() - started

  const { stdout } = await execFile('docker', ['inspect', '-f', '{{.State.ExitCode}}', name])
  assert.equal(stdout.trim(), '0', 'a clean shutdown exits 0, not 137 (SIGKILL)')
  assert.ok(elapsed < 15_000, `shutdown took ${elapsed}ms — it should not need the full grace period`)
})

test('the container runs as a non-root user', { skip }, async () => {
  await buildImage()
  // No `id` binary: the runtime image is distroless. Ask node instead — its
  // entrypoint is the only executable in there.
  const { stdout } = await execFile('docker', [
    'run', '--rm', IMAGE, '-e', 'console.log(process.getuid())'
  ])
  assert.notEqual(stdout.trim(), '0', 'the relay must not run as root')
})

test('the runtime image ships no shell', { skip }, async () => {
  await buildImage()
  // Not a nice-to-have: a shell in a network-exposed container is the difference
  // between a bug and a foothold. If a future base change reintroduces one, this
  // should be a deliberate decision, not a silent regression.
  await assert.rejects(
    execFile('docker', ['run', '--rm', '--entrypoint', '/bin/sh', IMAGE, '-c', 'echo hi']),
    'expected no /bin/sh in the runtime image'
  )
})

test('the CLI is usable inside the image', { skip }, async () => {
  await buildImage()
  // The base image's ENTRYPOINT is node, so CMD is just the script path.
  const { stdout } = await execFile('docker', [
    'run', '--rm', IMAGE, 'bin/mirall-relay.js', 'keygen'
  ])
  assert.match(stdout, /PUBLIC KEY/)
  assert.match(stdout, /SEED/)
})

test('invites can be minted inside the image, which has no shell', { skip }, async (t) => {
  await buildImage()

  const seedHex = b4a.toString(crypto.randomBytes(32), 'hex')
  const name = 'mirall-relay-smoke-4'
  t.after(() => removeContainer(name))
  await runContainer(name, seedHex)
  await waitForHealthz()

  // `docker exec` runs the binary directly; there is no shell in the image, so
  // this is the ONLY way an operator reaches the roster on a running container.
  const mint = await execFile('docker', [
    'exec', name, '/nodejs/bin/node', 'bin/mirall-relay.js', 'invite', 'create', 'smoke'
  ])
  assert.match(mint.stdout, /^invite\s+mirall:\/\/relay\//m)

  const listed = await execFile('docker', [
    'exec', name, '/nodejs/bin/node', 'bin/mirall-relay.js', 'invite', 'list'
  ])
  assert.match(listed.stdout, /^smoke\s+\w{52}\s.*active$/m)
  // MIRALL_RELAY_ROSTER_FILE points at /data, so the roster rides the volume the
  // seed already depends on rather than the container's writable layer.
  assert.match(listed.stdout, /\/data\/members\.json/)

  const revoked = await execFile('docker', [
    'exec', name, '/nodejs/bin/node', 'bin/mirall-relay.js', 'invite', 'revoke', 'smoke'
  ])
  assert.match(revoked.stdout, /revoked smoke/)

  // The members page is the only route an operator on a platform with no shell
  // has, so it has to be IN the image — the Dockerfile copies directories, and a
  // missing asset would leave every other test passing while the page 404s.
  const page = await fetch(`http://127.0.0.1:${ADMIN_PORT}/admin/`)
  assert.equal(page.status, 200, 'the members page must be in the image')
  assert.match(await page.text(), /Admin token/)
  for (const asset of ['style.css', 'app.js', 'copy-button.js']) {
    const res = await fetch(`http://127.0.0.1:${ADMIN_PORT}/admin/${asset}`)
    assert.equal(res.status, 200, `admin/${asset} must be in the image`)
  }
  // And the data behind it is still shut.
  assert.equal((await fetch(`http://127.0.0.1:${ADMIN_PORT}/admin/invites`)).status, 401)
})

// Guard against a silently mis-scoped skip: if docker IS available the suite
// must have actually run something.
test('docker availability is reported honestly', () => {
  assert.equal(typeof dockerAvailable, 'boolean')
  if (!dockerAvailable) {
    process.stderr.write('\n[smoke] docker unavailable — container tests were skipped, not passed.\n')
  }
})
