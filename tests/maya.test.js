import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createNetServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function reservePort() {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return port
}

async function waitForServer(child, baseUrl) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Maya test server exited before becoming ready.')
    try {
      const response = await fetch(`${baseUrl}/api/config`)
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('Maya test server did not become ready in time.')
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  const result = await Promise.race([
    exited.then(() => 'exited'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000))
  ])
  if (result === 'timeout' && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await exited
  }
}

function nextScheduleSlot() {
  const firstSlot = Math.ceil((Date.now() + 30 * 60 * 1000) / (30 * 60 * 1000)) * 30 * 60 * 1000
  for (let offset = 0; offset <= 14 * 24 * 2; offset += 1) {
    const timestamp = firstSlot + offset * 30 * 60 * 1000
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(timestamp))
      .filter((part) => part.type !== 'literal')
      .map(({ type, value }) => [type, Number(value)]))
    if (parts.hour >= 9 && (parts.hour < 20 || (parts.hour === 20 && parts.minute <= 30)) && parts.second === 0) {
      return new Date(timestamp).toISOString()
    }
  }
  throw new Error('Could not find a valid order time for the Maya integration test.')
}

test('retrying a Maya checkout creates and returns a fresh checkout URL', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'grounded-brew-maya-'))
  const databasePath = path.join(directory, 'accounts.sqlite')
  let child
  try {
    const port = await reservePort()
    const baseUrl = `http://127.0.0.1:${port}`
    const mockModule = pathToFileURL(path.join(rootDir, 'tests', 'maya-fetch-mock.js')).href
    child = spawn(process.execPath, ['--import', mockModule, 'server.js', '--host', '127.0.0.1', '--port', String(port)], {
      cwd: rootDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_PATH: databasePath,
        MAYA_PUBLIC_KEY: 'pk-test',
        MAYA_SECRET_KEY: 'sk-test',
        MAYA_BASE_URL: 'https://maya.test',
        MOCK_MAYA_CHECKOUT: '1'
      },
      stdio: 'ignore'
    })
    await waitForServer(child, baseUrl)

    const registerResponse = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Maya Customer', email: 'maya@example.test', password: 'maya-customer-pass-123' })
    })
    assert.equal(registerResponse.status, 201)
    const cookie = registerResponse.headers.get('set-cookie').split(';')[0]
    const orderResponse = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        items: [{ id: 103, quantity: 1 }],
        fulfillment: 'pickup',
        scheduledAt: nextScheduleSlot(),
        contactPhone: '+639171234567',
        paymentMethod: 'maya'
      })
    })
    assert.equal(orderResponse.status, 201)
    const placed = await orderResponse.json()
    assert.equal(placed.mayaCheckout.redirectUrl, 'https://maya.test/checkout/1')

    const retryResponse = await fetch(`${baseUrl}/api/orders/${placed.order.id}/maya/checkout`, {
      method: 'POST',
      headers: { Cookie: cookie }
    })
    assert.equal(retryResponse.status, 200)
    const retried = await retryResponse.json()
    assert.equal(retried.mayaCheckout.redirectUrl, 'https://maya.test/checkout/2')
    assert.notEqual(retried.mayaCheckout.request_reference_number, placed.mayaCheckout.request_reference_number)
  } finally {
    if (child) await stopServer(child)
    await rm(directory, { recursive: true, force: true })
  }
})
