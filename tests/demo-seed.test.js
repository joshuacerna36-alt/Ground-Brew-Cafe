import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer as createNetServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testDemoAccountSecret = 'test-secret-for-sample-accounts-32-chars-minimum'

async function reservePort() {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return port
}

async function startServer(databasePath) {
  const port = await reservePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['server.js', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: rootDir,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_PATH: databasePath,
      ADMIN_EMAIL: 'admin@example.test',
      ADMIN_PASSWORD: 'test-admin-pass-123',
      SEED_DEMO_DATA: 'true',
      DEMO_ACCOUNT_SECRET: testDemoAccountSecret
    },
    stdio: 'ignore'
  })

  try {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error('Demo seed server exited before becoming ready.')
      try {
        const response = await fetch(`${baseUrl}/api/config`)
        if (response.ok) return { child, baseUrl }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error('Demo seed server did not become ready in time.')
  } catch (error) {
    await stopServer(child)
    throw error
  }
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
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

async function getDemoRecords(baseUrl) {
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password: 'test-admin-pass-123' })
  })
  assert.equal(loginResponse.status, 200)
  const cookie = loginResponse.headers.get('set-cookie').split(';')[0]
  const headers = { Cookie: cookie }
  const [ordersResponse, usersResponse] = await Promise.all([
    fetch(`${baseUrl}/api/staff/orders`, { headers }),
    fetch(`${baseUrl}/api/staff/users`, { headers })
  ])
  assert.equal(ordersResponse.status, 200)
  assert.equal(usersResponse.status, 200)
  const [ordersResult, usersResult] = await Promise.all([ordersResponse.json(), usersResponse.json()])
  const allOrders = ordersResult.orders
  return {
    orders: allOrders.filter((order) => order.isDemo),
    realOrders: allOrders.filter((order) => !order.isDemo),
    users: usersResult.users.filter((user) => user.is_demo)
  }
}

test('sample seed upgrades legacy data to ten login-enabled accounts with paid/unpaid menu orders once', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'grounded-brew-demo-seed-'))
  const databasePath = path.join(directory, 'accounts.sqlite')
  let child
  try {
    const database = new DatabaseSync(databasePath)
    database.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'customer' CHECK(role IN ('customer', 'staff', 'admin')),
        profile_image TEXT,
        email_verified INTEGER NOT NULL DEFAULT 1 CHECK(email_verified IN (0, 1)),
        account_status TEXT NOT NULL DEFAULT 'active' CHECK(account_status IN ('active', 'deactivated', 'deleted')),
        created_at INTEGER NOT NULL
      );
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        order_number TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL REFERENCES users(id),
        items_json TEXT NOT NULL,
        fulfillment TEXT NOT NULL CHECK(fulfillment IN ('pickup', 'delivery')),
        scheduled_at TEXT NOT NULL,
        contact_phone TEXT NOT NULL,
        delivery_address TEXT,
        delivery_distance_meters INTEGER,
        subtotal_cents INTEGER NOT NULL,
        delivery_fee_cents INTEGER NOT NULL,
        total_cents INTEGER NOT NULL,
        payment_method TEXT NOT NULL CHECK(payment_method IN ('cash', 'gcash', 'maya')),
        payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'paid', 'refunded')),
        status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'confirmed', 'preparing', 'ready', 'out_for_delivery', 'completed', 'cancelled')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    database.prepare(`
      INSERT INTO users (id, display_name, email, password_hash, password_salt, created_at)
      VALUES ('real-customer', 'Existing Customer', 'customer@example.test', 'hash', 'salt', ?)
    `).run(Date.now())
    database.prepare(`
      INSERT INTO orders (
        id, order_number, customer_id, items_json, fulfillment, scheduled_at, contact_phone,
        subtotal_cents, delivery_fee_cents, total_cents, payment_method, payment_status,
        status, created_at, updated_at
      ) VALUES ('real-order', 'GB-EXISTING', 'real-customer', '[]', 'pickup', ?, '00000000000',
        0, 0, 0, 'cash', 'unpaid', 'received', ?, ?)
    `).run(new Date(Date.now() + 86400000).toISOString(), Date.now(), Date.now())
    database.prepare(`
      INSERT INTO users (id, display_name, email, password_hash, password_salt, role, account_status, created_at)
      VALUES ('legacy-sample', 'Demo Customer 01', 'demo-customer-01-oldbatch@example.invalid',
        'legacy-hash', 'legacy-salt', 'customer', 'deactivated', ?)
    `).run(Date.now())
    database.prepare(`
      INSERT INTO orders (
        id, order_number, customer_id, items_json, fulfillment, scheduled_at, contact_phone,
        subtotal_cents, delivery_fee_cents, total_cents, payment_method, payment_status,
        status, created_at, updated_at
      ) VALUES ('legacy-sample-order', 'DEMO-OLD-01', 'legacy-sample',
        '[{"id":103,"name":"Old item","quantity":1,"unitPriceCents":22000,"lineTotalCents":22000}]',
        'pickup', ?, '00000000000', 22000, 0, 22000, 'cash', 'unpaid', 'received', ?, ?)
    `).run(new Date(Date.now() + 86400000).toISOString(), Date.now(), Date.now())
    database.exec(`
      ALTER TABLE users ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE orders ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
      UPDATE users SET is_demo = 1 WHERE id = 'legacy-sample';
      UPDATE orders SET is_demo = 1 WHERE id = 'legacy-sample-order';
      CREATE TABLE app_seed_markers (seed_key TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    `)
    database.prepare('INSERT INTO app_seed_markers (seed_key, created_at) VALUES (?, ?)').run('staff_demo_accounts_orders_v2', Date.now())
    database.close()

    let server = await startServer(databasePath)
    child = server.child
    const firstSeed = await getDemoRecords(server.baseUrl)
    assert.equal(firstSeed.users.length, 10)
    assert.ok(firstSeed.orders.length >= 50 && firstSeed.orders.length <= 100)
    assert.ok(firstSeed.users.every((user) => user.account_status === 'active'))
    assert.ok(firstSeed.users.every((user) => user.email.endsWith('@example.invalid')))
    assert.equal(firstSeed.users.find((user) => user.id === 'legacy-sample').email, 'sample-customer-01@example.invalid')
    assert.ok(firstSeed.orders.every((order) => Date.parse(order.scheduledAt) > Date.now()))
    assert.ok(firstSeed.orders.every((order) => order.orderNumber.startsWith('SAMPLE-')))
    for (const user of firstSeed.users) {
      const userOrders = firstSeed.orders.filter((order) => order.customerId === user.id)
      assert.ok(userOrders.length >= 5 && userOrders.length <= 10)
      assert.ok(userOrders.some((order) => order.paymentStatus === 'paid'))
      assert.ok(userOrders.some((order) => order.paymentStatus === 'unpaid'))
      assert.ok(userOrders.every((order) => order.items.length >= 5 && order.items.length <= 10))
      assert.ok(userOrders.every((order) => order.totalCents === order.items.reduce((total, item) => total + item.lineTotalCents, 0)))
    }
    assert.equal(firstSeed.realOrders.length, 1)
    assert.equal(firstSeed.realOrders[0].orderNumber, 'GB-EXISTING')
    assert.equal(firstSeed.realOrders[0].isDemo, false)

    const sampleEmail = 'sample-customer-01@example.invalid'
    const samplePassword = createHmac('sha256', testDemoAccountSecret).update(sampleEmail).digest('base64url')
    const sampleLoginResponse = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: sampleEmail, password: samplePassword })
    })
    assert.equal(sampleLoginResponse.status, 200)
    const sampleCookie = sampleLoginResponse.headers.get('set-cookie').split(';')[0]
    const customerOrdersResponse = await fetch(`${server.baseUrl}/api/orders`, { headers: { Cookie: sampleCookie } })
    assert.equal(customerOrdersResponse.status, 200)
    const customerOrders = (await customerOrdersResponse.json()).orders
    assert.ok(customerOrders.length >= 5 && customerOrders.length <= 10)
    assert.ok(customerOrders.every((order) => order.isDemo))

    const userIds = firstSeed.users.map((user) => user.id).sort()
    const orderIds = firstSeed.orders.map((order) => order.id).sort()
    await stopServer(child)
    child = null

    server = await startServer(databasePath)
    child = server.child
    const secondSeed = await getDemoRecords(server.baseUrl)
    assert.deepEqual(secondSeed.users.map((user) => user.id).sort(), userIds)
    assert.deepEqual(secondSeed.orders.map((order) => order.id).sort(), orderIds)
  } finally {
    await stopServer(child)
    await rm(directory, { recursive: true, force: true })
  }
})
