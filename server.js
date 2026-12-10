import { createServer as createHttpServer } from 'node:http'
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash, createHmac, randomBytes, randomInt, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { orderCatalog } from './src/menuCatalog.js'

const scrypt = promisify(scryptCallback)
const rootDir = path.dirname(fileURLToPath(import.meta.url))
const production = process.env.NODE_ENV === 'production' || process.argv.includes('--production')
const portArg = process.argv.indexOf('--port')
const hostArg = process.argv.indexOf('--host')
const port = Number(portArg === -1 ? process.env.PORT || 5173 : process.argv[portArg + 1])
const host = hostArg === -1
  ? process.env.HOST || (production ? '0.0.0.0' : '127.0.0.1')
  : process.argv[hostArg + 1]
const databasePath = path.resolve(process.env.DATABASE_PATH || '/tmp/accounts.sqlite')
const sessionCookie = 'grounded_session'
const sessionDuration = 30 * 24 * 60 * 60
const maxRequestBytes = 16 * 1024
const maxProfileImageBytes = 300 * 1024
const authLimits = new Map()
const businessLimits = new Map()
const orderStatuses = ['received', 'confirmed', 'preparing', 'ready', 'out_for_delivery', 'completed', 'cancelled']
const paymentStatuses = ['unpaid', 'paid', 'refunded']
const orderMethods = new Set(['cash', 'maya'])
const storeTimeZone = 'Asia/Manila'
const mayaPublicKey = (process.env.MAYA_PUBLIC_KEY || '').trim()
const mayaSecretKey = (process.env.MAYA_SECRET_KEY || '').trim()
const mayaBaseUrl = (process.env.MAYA_BASE_URL || 'https://pg-sandbox.paymaya.com').trim().replace(/\/$/, '')
const appBaseUrl = (process.env.APP_BASE_URL || '').trim().replace(/\/$/, '')
const deliveryBasePhp = parseRate(process.env.DELIVERY_BASE_PHP, 100)
const deliveryIncludedKm = parseRate(process.env.DELIVERY_INCLUDED_KM, 5)
const deliveryPerKmPhp = parseRate(process.env.DELIVERY_PER_KM_PHP, 100)
const maxOrderItems = 30
const allowedOrigin = (process.env.CORS_ALLOWED_ORIGIN || '').trim().replace(/\/$/, '')

function parseRate(value, fallback) {
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Delivery rate settings must be non-negative numbers.')
  return parsed
}

mkdirSync(path.dirname(databasePath), { recursive: true })

const database = new DatabaseSync(databasePath)
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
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
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS orders (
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
    payment_method TEXT NOT NULL CHECK(payment_method IN ('cash', 'gcash')),
    payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'paid', 'refunded')),
    status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'confirmed', 'preparing', 'ready', 'out_for_delivery', 'completed', 'cancelled')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orders_customer_created ON orders(customer_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS orders_status_created ON orders(status, created_at DESC);
  CREATE TABLE IF NOT EXISTS delivery_quotes (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES users(id),
    delivery_address TEXT NOT NULL,
    distance_meters INTEGER NOT NULL,
    fee_cents INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS delivery_quotes_customer_expiry ON delivery_quotes(customer_id, expires_at);
`)

const ordersTable = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orders'").get()
if (ordersTable && !String(ordersTable.sql).includes("'maya'")) {
  database.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN IMMEDIATE;
    ALTER TABLE orders RENAME TO orders_legacy;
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
    );
    INSERT INTO orders SELECT * FROM orders_legacy;
    DROP TABLE orders_legacy;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `)
  database.exec(`
    CREATE INDEX IF NOT EXISTS orders_customer_created ON orders(customer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS orders_status_created ON orders(status, created_at DESC);
  `)
}

database.exec(`
  CREATE TABLE IF NOT EXISTS order_requests (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK(type IN ('cancellation', 'refund')),
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'denied', 'completed')),
    staff_note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS order_requests_order_created ON order_requests(order_id, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS order_requests_one_pending_per_type
    ON order_requests(order_id, type) WHERE status = 'pending';
`)

database.exec(`
  CREATE TABLE IF NOT EXISTS maya_payments (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
    maya_checkout_id TEXT,
    payment_id TEXT UNIQUE,
    request_reference_number TEXT NOT NULL UNIQUE,
    payment_amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'PHP',
    payment_method TEXT NOT NULL DEFAULT 'maya',
    payment_status TEXT NOT NULL CHECK(payment_status IN ('PENDING', 'PAID', 'FAILED', 'CANCELLED', 'EXPIRED')),
    transaction_date TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS maya_payments_checkout ON maya_payments(maya_checkout_id);
  CREATE INDEX IF NOT EXISTS maya_payments_payment ON maya_payments(payment_id);
  CREATE TABLE IF NOT EXISTS maya_payment_events (
    id TEXT PRIMARY KEY,
    payment_id TEXT,
    order_id TEXT,
    event_type TEXT,
    payload_hash TEXT NOT NULL UNIQUE,
    processed_at INTEGER NOT NULL
  );
`)

database.exec(`
  CREATE TABLE IF NOT EXISTS app_seed_markers (
    seed_key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )
`)

const userColumns = database.prepare('PRAGMA table_info(users)').all()
if (!userColumns.some((column) => column.name === 'role')) {
  database.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'")
}
if (!userColumns.some((column) => column.name === 'email_verified')) {
  database.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1 CHECK(email_verified IN (0, 1))')
}
if (!userColumns.some((column) => column.name === 'account_status')) {
  database.exec("ALTER TABLE users ADD COLUMN account_status TEXT NOT NULL DEFAULT 'active' CHECK(account_status IN ('active', 'deactivated', 'deleted'))")
}
if (!userColumns.some((column) => column.name === 'profile_image')) {
  database.exec('ALTER TABLE users ADD COLUMN profile_image TEXT')
}
if (!userColumns.some((column) => column.name === 'is_demo')) {
  database.exec('ALTER TABLE users ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0')
}
const orderColumns = database.prepare('PRAGMA table_info(orders)').all()
if (!orderColumns.some((column) => column.name === 'is_demo')) {
  database.exec('ALTER TABLE orders ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0')
}
database.exec("UPDATE users SET email_verified = 1 WHERE email_verified = 0")
database.exec('DROP TABLE IF EXISTS email_verifications')

const statements = {
  findUserByEmail: database.prepare('SELECT id, display_name, email, password_hash, password_salt, role, account_status FROM users WHERE email = ?'),
  insertUser: database.prepare('INSERT INTO users (id, display_name, email, password_hash, password_salt, role, email_verified, account_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertSession: database.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'),
  findSession: database.prepare(`
    SELECT users.id, users.display_name, users.email, users.role, users.profile_image
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.account_status = 'active'
  `),
  deleteSession: database.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteUserSessions: database.prepare('DELETE FROM sessions WHERE user_id = ?'),
  deleteExpiredSessions: database.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  insertOrder: database.prepare(`
    INSERT INTO orders (
      id, order_number, customer_id, items_json, fulfillment, scheduled_at, contact_phone,
      delivery_address, delivery_distance_meters, subtotal_cents, delivery_fee_cents,
      total_cents, payment_method, payment_status, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', 'received', ?, ?)
  `),
  insertDeliveryQuote: database.prepare('INSERT INTO delivery_quotes (id, customer_id, delivery_address, distance_meters, fee_cents, expires_at) VALUES (?, ?, ?, ?, ?, ?)'),
  findDeliveryQuote: database.prepare('SELECT * FROM delivery_quotes WHERE id = ? AND customer_id = ? AND delivery_address = ? AND expires_at > ? AND used_at IS NULL'),
  useDeliveryQuote: database.prepare('UPDATE delivery_quotes SET used_at = ? WHERE id = ? AND used_at IS NULL'),
  findCustomerOrders: database.prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 100'),
  findStaffOrders: database.prepare("SELECT orders.*, users.display_name AS customer_name, CASE WHEN users.account_status = 'deleted' THEN '' ELSE users.email END AS customer_email FROM orders JOIN users ON users.id = orders.customer_id ORDER BY orders.created_at DESC LIMIT 500"),
  findOrderRequests: database.prepare('SELECT * FROM order_requests WHERE order_id = ? ORDER BY created_at DESC, rowid DESC'),
  findOrderRequest: database.prepare('SELECT * FROM order_requests WHERE id = ? AND order_id = ?'),
  findLatestOrderRequest: database.prepare('SELECT status FROM order_requests WHERE order_id = ? AND type = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'),
  findPendingOrderRequest: database.prepare("SELECT id FROM order_requests WHERE order_id = ? AND type = ? AND status = 'pending'"),
  insertOrderRequest: database.prepare("INSERT INTO order_requests (id, order_id, type, reason, status, staff_note, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', '', ?, ?)"),
  updateOrderRequest: database.prepare('UPDATE order_requests SET status = ?, staff_note = ?, updated_at = ? WHERE id = ?'),
  completeOpenRefundRequests: database.prepare("UPDATE order_requests SET status = 'completed', updated_at = ? WHERE order_id = ? AND type = 'refund' AND status IN ('pending', 'approved')"),
  updateOrder: database.prepare('UPDATE orders SET status = ?, payment_status = ?, updated_at = ? WHERE id = ?'),
  listUsers: database.prepare("SELECT id, display_name, email, role, account_status, created_at, is_demo, CASE WHEN length(password_hash) > 0 AND length(password_salt) > 0 THEN 1 ELSE 0 END AS password_protected FROM users WHERE account_status != 'deleted' ORDER BY created_at DESC LIMIT 500"),
  updateUserAccess: database.prepare("UPDATE users SET role = ?, account_status = ? WHERE id = ? AND account_status != 'deleted'"),
  countActiveAdmins: database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND account_status = 'active'"),
  deleteUserQuotes: database.prepare('DELETE FROM delivery_quotes WHERE customer_id = ?'),
  anonymizeUserOrders: database.prepare("UPDATE orders SET contact_phone = '', delivery_address = NULL WHERE customer_id = ?"),
  anonymizeUserOrderRequests: database.prepare("UPDATE order_requests SET reason = '', staff_note = '' WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ?)"),
  anonymizeUser: database.prepare("UPDATE users SET display_name = 'Deleted account', email = 'deleted+' || id || '@deleted.invalid', password_hash = ?, password_salt = ?, role = 'customer', account_status = 'deleted', profile_image = NULL WHERE id = ? AND role != 'admin'"),
  countAdmins: database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")
}
statements.findOtherUserByEmail = database.prepare('SELECT id FROM users WHERE email = ? AND id != ?')
statements.updateProfile = database.prepare('UPDATE users SET display_name = ?, email = ?, profile_image = ? WHERE id = ?')
statements.updatePassword = database.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')

const hashToken = (token) => createHash('sha256').update(token).digest('hex')

function sendJson(response, status, value, extraHeaders = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  })
  response.end(JSON.stringify(value))
}

function setSessionCookie(response, token, maxAge = sessionDuration) {
  const secure = production ? '; Secure' : ''
  const sameSite = allowedOrigin && secure ? '; SameSite=None' : '; SameSite=Strict'
  response.setHeader(
    'Set-Cookie',
    `${sessionCookie}=${token}; Path=/; HttpOnly${sameSite}; Max-Age=${maxAge}${secure}`
  )
}

function clearSessionCookie(response) {
  const secure = production ? '; Secure' : ''
  const sameSite = allowedOrigin && secure ? '; SameSite=None' : '; SameSite=Strict'
  response.setHeader(
    'Set-Cookie',
    `${sessionCookie}=; Path=/; HttpOnly${sameSite}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`
  )
}

function getSessionToken(request) {
  const cookieHeader = request.headers.cookie || ''
  const cookie = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${sessionCookie}=`))
  const token = cookie?.slice(sessionCookie.length + 1)
  return token && /^[A-Za-z0-9_-]{40,60}$/.test(token) ? token : null
}

function getSignedInUser(request) {
  const token = getSessionToken(request)
  if (!token) return null
  const row = statements.findSession.get(hashToken(token), Date.now())
  return row ? { id: row.id, name: row.display_name, email: row.email, role: row.role, profileImage: row.profile_image } : null
}

function createLoginSession(user, response) {
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  statements.deleteExpiredSessions.run(now)
  statements.insertSession.run(hashToken(token), user.id, now + sessionDuration * 1000, now)
  setSessionCookie(response, token)
}

async function readJsonBody(request, limit = maxRequestBytes) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Please submit valid form data.'), { status: 400 })
  }
}

function isSameOrigin(request) {
  const origin = request.headers.origin
  if (!origin) return true
  if (allowedOrigin && origin.replace(/\/$/, '') === allowedOrigin) return true
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

function allowAuthAttempt(request, response) {
  const key = request.socket.remoteAddress || 'unknown'
  const now = Date.now()
  const interval = 15 * 60 * 1000
  const record = authLimits.get(key)
  if (!record || now - record.startedAt >= interval) {
    authLimits.set(key, { startedAt: now, attempts: 1 })
    return true
  }
  if (record.attempts >= 12) {
    const retryAfter = Math.ceil((interval - (now - record.startedAt)) / 1000)
    sendJson(response, 429, { error: 'Too many sign-in attempts. Please wait and try again.' }, { 'Retry-After': String(retryAfter) })
    return false
  }
  record.attempts += 1
  return true
}

function allowBusinessAction(key, maxAttempts, interval, response, message) {
  const now = Date.now()
  const record = businessLimits.get(key)
  if (!record || now - record.startedAt >= interval) {
    businessLimits.set(key, { startedAt: now, attempts: 1 })
    return true
  }
  if (record.attempts >= maxAttempts) {
    const retryAfter = Math.ceil((interval - (now - record.startedAt)) / 1000)
    sendJson(response, 429, { error: message }, { 'Retry-After': String(retryAfter) })
    return false
  }
  record.attempts += 1
  return true
}

async function handleAuth(request, response, pathname) {
  if (pathname === '/api/auth/me' && request.method === 'GET') {
    return sendJson(response, 200, { user: getSignedInUser(request) })
  }

  if (pathname === '/api/auth/password' && request.method === 'PUT') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin password updates are not allowed.' })
    const user = requireUser(request, response)
    if (!user) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Password updates must be submitted as JSON.' })
    }
    const body = await readJsonBody(request)
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : ''
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
    if (newPassword.length < 8 || newPassword.length > 128) {
      return sendJson(response, 400, { error: 'Your new password must be between 8 and 128 characters.' })
    }
    const userRow = database.prepare('SELECT password_hash, password_salt FROM users WHERE id = ?').get(user.id)
    if (!userRow) return sendJson(response, 404, { error: 'Account not found.' })
    const salt = Buffer.from(userRow.password_salt, 'base64url')
    const expectedHash = Buffer.from(userRow.password_hash, 'base64url')
    const actualHash = await scrypt(currentPassword, salt, expectedHash.length)
    if (!timingSafeEqual(actualHash, expectedHash)) {
      return sendJson(response, 401, { error: 'Your current password is incorrect.' })
    }
    const newSalt = randomBytes(16)
    const newHash = await scrypt(newPassword, newSalt, 64)
    statements.updatePassword.run(newHash.toString('base64url'), newSalt.toString('base64url'), user.id)
    return sendJson(response, 200, { ok: true })
  }

  if (pathname === '/api/auth/profile' && request.method === 'PUT') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin profile updates are not allowed.' })
    const user = requireUser(request, response)
    if (!user) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Profile updates must be submitted as JSON.' })
    }
    const body = await readJsonBody(request, 450 * 1024)
    const name = body.name === undefined ? user.name : typeof body.name === 'string' ? body.name.trim() : ''
    const email = body.email === undefined ? user.email : typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const image = body.profileImage === undefined ? user.profileImage || null : body.profileImage
    if (name.length < 2 || name.length > 80) {
      throw Object.assign(new Error('Name must be between 2 and 80 characters.'), { status: 400 })
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw Object.assign(new Error('Enter a valid email address.'), { status: 400 })
    }
    if (statements.findOtherUserByEmail.get(email, user.id)) {
      return sendJson(response, 409, { error: 'An account with that email address already exists.' })
    }
    if (image !== null && (typeof image !== 'string' || image.length > 420 * 1024)) {
      throw Object.assign(new Error('Choose a profile image smaller than 300 KB.'), { status: 400 })
    }
    if (typeof image === 'string') {
      const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image)
      if (!match) throw Object.assign(new Error('Choose a JPEG, PNG, or WebP profile image.'), { status: 400 })
      const bytes = Buffer.from(match[2], 'base64')
      if (!bytes.length || bytes.length > maxProfileImageBytes || bytes.toString('base64') !== match[2]) {
        throw Object.assign(new Error('Choose a profile image smaller than 300 KB.'), { status: 400 })
      }
      const validSignature = match[1] === 'jpeg'
        ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
        : match[1] === 'png'
          ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
      if (!validSignature) throw Object.assign(new Error('The selected file is not a valid image.'), { status: 400 })
    }
    statements.updateProfile.run(name, email, image, user.id)
    return sendJson(response, 200, { user: { ...user, name, email, profileImage: image } })
  }

  if (!['/api/auth/login', '/api/auth/register', '/api/auth/logout'].includes(pathname)) {
    return sendJson(response, 404, { error: 'Account endpoint not found.' })
  }

  if (request.method !== 'POST') {
    return sendJson(response, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
  }

  if (!isSameOrigin(request)) {
    return sendJson(response, 403, { error: 'Cross-origin account requests are not allowed.' })
  }

  if (pathname === '/api/auth/logout') {
    const token = getSessionToken(request)
    if (token) statements.deleteSession.run(hashToken(token))
    clearSessionCookie(response)
    return sendJson(response, 200, { ok: true })
  }

  if (!allowAuthAttempt(request, response)) return

  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    return sendJson(response, 415, { error: 'Account forms must be submitted as JSON.' })
  }

  const body = await readJsonBody(request)
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return sendJson(response, 400, { error: 'Enter a valid email address.' })
  }
  if (password.length < 8 || password.length > 128) {
    return sendJson(response, 400, { error: 'Password must be between 8 and 128 characters.' })
  }

  if (pathname === '/api/auth/register') {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (name.length < 2 || name.length > 80) {
      return sendJson(response, 400, { error: 'Name must be between 2 and 80 characters.' })
    }
    if (statements.findUserByEmail.get(email)) {
      return sendJson(response, 409, { error: 'An account with that email already exists. Please log in.' })
    }

    const salt = randomBytes(16)
    const passwordHash = await scrypt(password, salt, 64)
    const user = { id: randomUUID(), name, email, role: 'customer' }
    try {
      statements.insertUser.run(user.id, user.name, user.email, passwordHash.toString('base64url'), salt.toString('base64url'), user.role, 1, 'active', Date.now())
    } catch (error) {
      if (error.message?.includes('UNIQUE constraint failed: users.email')) {
        return sendJson(response, 409, { error: 'An account with that email already exists. Please log in.' })
      }
      throw error
    }
    createLoginSession(user, response)
    return sendJson(response, 201, { user })
  }

  const userRow = statements.findUserByEmail.get(email)
  const salt = userRow ? Buffer.from(userRow.password_salt, 'base64url') : Buffer.alloc(16, 17)
  const expectedHash = userRow ? Buffer.from(userRow.password_hash, 'base64url') : Buffer.alloc(64)
  const actualHash = await scrypt(password, salt, expectedHash.length)
  if (!userRow || !timingSafeEqual(actualHash, expectedHash)) {
    return sendJson(response, 401, { error: 'Email or password is incorrect.' })
  }
  if (userRow.account_status !== 'active') {
    return sendJson(response, 403, { error: 'This account has been deactivated. Contact the café administrator for help.' })
  }

  const user = { id: userRow.id, name: userRow.display_name, email: userRow.email, role: userRow.role }
  createLoginSession(user, response)
  return sendJson(response, 200, { user })
}

async function bootstrapAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase()
  const password = process.env.ADMIN_PASSWORD || ''
  if (!email && !password) return
  if (!email || !password) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to provision the administrator.')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error('ADMIN_EMAIL must be a valid email address.')
  }
  if (password.length < 12 || password.length > 128) {
    throw new Error('ADMIN_PASSWORD must be between 12 and 128 characters.')
  }

  const existing = statements.findUserByEmail.get(email)
  if (existing) {
    if (existing.role !== 'admin') {
      throw new Error('Configured ADMIN_EMAIL already belongs to a non-admin account; refusing to promote it.')
    }
    database.prepare("UPDATE users SET role = 'admin', email_verified = 1, account_status = 'active' WHERE id = ?").run(existing.id)
    console.log(`Administrator account ready for ${email}.`)
    return
  }

  const salt = randomBytes(16)
  const passwordHash = await scrypt(password, salt, 64)
  statements.insertUser.run(
    randomUUID(),
    (process.env.ADMIN_NAME || 'Grounded Brew Administrator').trim().slice(0, 80),
    email,
    passwordHash.toString('base64url'),
    salt.toString('base64url'),
    'admin',
    1,
    'active',
    Date.now()
  )
  console.log(`Initial administrator account created for ${email}.`)
}

function demoScheduledAt(now) {
  const day = new Date(now + randomInt(1, 15) * 24 * 60 * 60 * 1000)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: storeTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(day)
    .filter((part) => part.type !== 'literal')
    .map(({ type, value }) => [type, value]))
  const hour = String(randomInt(9, 21)).padStart(2, '0')
  const minute = randomInt(0, 2) ? '30' : '00'
  return `${parts.year}-${parts.month}-${parts.day}T${hour}:${minute}:00+08:00`
}

function sampleAccountEmail(accountNumber) {
  return `sample-customer-${accountNumber}@example.invalid`
}

function sampleAccountPassword(email, secret) {
  return createHmac('sha256', secret).update(email).digest('base64url')
}

function createSampleOrderItems(productIds) {
  const availableProductIds = [...productIds]
  const itemCount = randomInt(5, 11)
  const items = []

  for (let index = 0; index < itemCount; index += 1) {
    const [productId] = availableProductIds.splice(randomInt(0, availableProductIds.length), 1)
    const product = orderCatalog.get(productId)
    if (!product) throw new Error(`Sample seed catalog item ${productId} does not exist.`)

    const quantity = randomInt(1, 4)
    items.push({
      id: productId,
      name: product.name,
      quantity,
      unitPriceCents: product.priceCents,
      lineTotalCents: product.priceCents * quantity
    })
  }

  return {
    items,
    subtotalCents: items.reduce((total, item) => total + item.lineTotalCents, 0)
  }
}

function writeLocalSampleCredentials(secret) {
  if (production || process.env.NODE_ENV === 'test') return

  const credentials = Array.from({ length: 10 }, (_, index) => {
    const email = sampleAccountEmail(String(index + 1).padStart(2, '0'))
    return `${email}\t${sampleAccountPassword(email, secret)}`
  })
  const contents = [
    'Grounded Brew Café sample account credentials',
    'These are test accounts with sample orders; paid statuses are simulated.',
    'The same DEMO_ACCOUNT_SECRET must be set on the local server and Render.',
    'Format: email<TAB>password',
    '',
    ...credentials
  ].join('\n')

  writeFileSync(path.join(rootDir, '.sample-account-credentials.txt'), `${contents}\n`, { mode: 0o600 })
}

async function seedDemoData() {
  if (process.env.SEED_DEMO_DATA !== 'true') return

  const accountSecret = process.env.DEMO_ACCOUNT_SECRET || ''
  if (accountSecret.length < 32 || accountSecret.length > 256) {
    throw new Error('Set DEMO_ACCOUNT_SECRET to a private value between 32 and 256 characters to enable sample account logins.')
  }

  const seedKey = 'staff_sample_accounts_orders_v3'
  const findSeed = database.prepare('SELECT seed_key FROM app_seed_markers WHERE seed_key = ?')
  if (findSeed.get(seedKey)) return

  const now = Date.now()
  const productIds = [103, 104, 105, 106, 107, 108, 113, 114, 115, 116, 117, 203, 204, 205, 206, 207, 208, 301, 302, 303, 304]
  const findDemoAccounts = database.prepare(`
    SELECT id, display_name, email, created_at FROM users
    WHERE is_demo = 1 AND role = 'customer'
      AND (email LIKE 'demo-customer-%@example.invalid' OR email LIKE 'sample-customer-%@example.invalid')
    ORDER BY created_at, email LIMIT 10
  `)
  const existingAccounts = findDemoAccounts.all()
  const usedAccountNumbers = new Set(existingAccounts
    .map((account) => /(?:Demo|Sample) Customer (\d{2})$/.exec(account.display_name)?.[1])
    .filter(Boolean))
  const missingAccountNumbers = Array.from({ length: 10 }, (_, index) => String(index + 1).padStart(2, '0'))
    .filter((accountNumber) => !usedAccountNumbers.has(accountNumber))
  const newAccounts = await Promise.all(missingAccountNumbers.map(async (accountNumber) => {
    const email = sampleAccountEmail(accountNumber)
    const passwordSalt = randomBytes(16)
    const passwordHash = await scrypt(sampleAccountPassword(email, accountSecret), passwordSalt, 64)
    return {
      number: accountNumber,
      name: `Sample Customer ${accountNumber}`,
      email,
      passwordHash: passwordHash.toString('base64url'),
      passwordSalt: passwordSalt.toString('base64url')
    }
  }))
  const existingAccountUpgrades = await Promise.all(existingAccounts.map(async (account) => {
    const accountNumber = /(?:Demo|Sample) Customer (\d{2})$/.exec(account.display_name)?.[1]
    if (!accountNumber) throw new Error(`Cannot identify sample account number for ${account.email}.`)
    const email = sampleAccountEmail(accountNumber)
    const passwordSalt = randomBytes(16)
    const passwordHash = await scrypt(sampleAccountPassword(email, accountSecret), passwordSalt, 64)
    return {
      id: account.id,
      accountNumber,
      email,
      passwordHash: passwordHash.toString('base64url'),
      passwordSalt: passwordSalt.toString('base64url')
    }
  }))

  database.exec('BEGIN IMMEDIATE')
  let transactionOpen = true
  try {
    if (findSeed.get(seedKey)) {
      database.exec('COMMIT')
      transactionOpen = false
      return
    }

    const insertUser = database.prepare(`
      INSERT INTO users (
        id, display_name, email, password_hash, password_salt, role, account_status, created_at, is_demo
      ) VALUES (?, ?, ?, ?, ?, 'customer', 'active', ?, 1)
    `)
    const updateUser = database.prepare(`
      UPDATE users
      SET display_name = ?, email = ?, password_hash = ?, password_salt = ?,
          account_status = 'active', email_verified = 1
      WHERE id = ? AND is_demo = 1
    `)
    const insertOrder = database.prepare(`
      INSERT INTO orders (
        id, order_number, customer_id, items_json, fulfillment, scheduled_at, contact_phone,
        delivery_address, delivery_distance_meters, subtotal_cents, delivery_fee_cents,
        total_cents, payment_method, payment_status, status, created_at, updated_at, is_demo
      ) VALUES (?, ?, ?, ?, 'pickup', ?, '00000000000', NULL, NULL, ?, 0, ?, 'cash', ?, ?, ?, ?, 1)
    `)
    const updateOrder = database.prepare(`
      UPDATE orders
      SET order_number = ?, items_json = ?, subtotal_cents = ?, total_cents = ?, updated_at = ?
      WHERE id = ? AND is_demo = 1
    `)

    const accounts = findDemoAccounts.all()
    const accountNumbers = new Set(accounts
      .map((account) => /(?:Demo|Sample) Customer (\d{2})$/.exec(account.display_name)?.[1])
      .filter(Boolean))
    for (const account of existingAccountUpgrades) {
      const { accountNumber, email } = account
      const conflict = database.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?').get(email, account.id)
      if (conflict) throw new Error(`Cannot use ${email} for a sample account because another account already owns that email.`)
      updateUser.run(
        `Sample Customer ${accountNumber}`,
        email,
        account.passwordHash,
        account.passwordSalt,
        account.id
      )
    }

    for (const account of newAccounts) {
      if (accounts.length >= 10) break
      if (accountNumbers.has(account.number)) continue
      const conflict = database.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(account.email)
      if (conflict) throw new Error(`Cannot create sample account ${account.email} because another account already owns that email.`)
      insertUser.run(
        randomUUID(),
        account.name,
        account.email,
        account.passwordHash,
        account.passwordSalt,
        now,
      )
      accountNumbers.add(account.number)
    }

    for (const account of findDemoAccounts.all()) {
      const existingOrders = database.prepare(`
        SELECT id, payment_status FROM orders WHERE customer_id = ? AND is_demo = 1
        ORDER BY created_at, id
      `).all(account.id)
      if (existingOrders.length > 10) {
        throw new Error(`Demo account ${account.display_name} has more than 10 demo orders.`)
      }

      const targetCount = Math.max(existingOrders.length, randomInt(5, 11))
      let hasPaid = existingOrders.some((order) => order.payment_status === 'paid')
      let hasUnpaid = existingOrders.some((order) => order.payment_status === 'unpaid')
      if (existingOrders.length === targetCount) {
        const updatePaymentStatus = database.prepare('UPDATE orders SET payment_status = ? WHERE id = ? AND is_demo = 1')
        let forcedPaidOrderId = null
        if (!hasPaid) {
          updatePaymentStatus.run('paid', existingOrders[0].id)
          hasPaid = true
          forcedPaidOrderId = existingOrders[0].id
        }
        if (!hasUnpaid) {
          const candidate = existingOrders.find((order) => order.id !== forcedPaidOrderId)
          if (!candidate) throw new Error(`Demo account ${account.display_name} needs both paid and unpaid orders.`)
          updatePaymentStatus.run('unpaid', candidate.id)
          hasUnpaid = true
        }
      }

      existingOrders.forEach((order, index) => {
        const { items, subtotalCents } = createSampleOrderItems(productIds)
        const orderNumber = `SAMPLE-${account.id.slice(0, 8).toUpperCase()}-${String(index + 1).padStart(2, '0')}`
        updateOrder.run(orderNumber, JSON.stringify(items), subtotalCents, subtotalCents, now, order.id)
      })

      for (let sequence = existingOrders.length + 1; sequence <= targetCount; sequence += 1) {
        const { items, subtotalCents } = createSampleOrderItems(productIds)
        let paymentStatus
        if (!hasPaid) {
          paymentStatus = 'paid'
          hasPaid = true
        } else if (!hasUnpaid) {
          paymentStatus = 'unpaid'
          hasUnpaid = true
        } else {
          paymentStatus = randomInt(0, 2) ? 'paid' : 'unpaid'
        }

        const createdAt = now - randomInt(1, 15) * 60 * 60 * 1000
        const orderId = randomUUID()
        insertOrder.run(
          orderId,
          `SAMPLE-${account.id.slice(0, 8).toUpperCase()}-${String(sequence).padStart(2, '0')}`,
          account.id,
          JSON.stringify(items),
          demoScheduledAt(now),
          subtotalCents,
          subtotalCents,
          paymentStatus,
          randomInt(0, 2) ? 'received' : 'confirmed',
          createdAt,
          createdAt
        )
      }
    }

    database.prepare('INSERT INTO app_seed_markers (seed_key, created_at) VALUES (?, ?)').run(seedKey, now)
    database.exec('COMMIT')
    transactionOpen = false
  } catch (error) {
    if (transactionOpen) database.exec('ROLLBACK')
    throw error
  }
  writeLocalSampleCredentials(accountSecret)
  console.log('Created or upgraded 10 login-enabled sample customer accounts with 5–10 scheduled orders each.')
}

function getApplicationConfig() {
  const cafeAddress = (process.env.CAFE_ADDRESS || '').trim()
  const mapsApiKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim()
  return {
    store: { timeZone: storeTimeZone, opensAt: '09:00', closesAt: '21:00', slotMinutes: 30 },
    delivery: {
      enabled: Boolean(cafeAddress && mapsApiKey),
      includedKm: deliveryIncludedKm,
      baseFeeCents: Math.round(deliveryBasePhp * 100),
      perKmCents: Math.round(deliveryPerKmPhp * 100),
      setupMessage: 'Delivery quotes are not available yet. Please contact the café or choose pickup.'
    },
    paymentMethods: [
      { id: 'cash', label: 'Cash on pickup/delivery' },
      ...(mayaPublicKey && mayaSecretKey ? [{ id: 'maya', label: 'Pay with Maya (Sandbox)' }] : [])
    ],
    onlinePaymentMessage: mayaPublicKey && mayaSecretKey
      ? 'Maya Checkout is enabled for sandbox testing only.'
      : 'Maya sandbox keys are not configured for exact order amount verification.',
    paypalEnabled: false
  }
}

function getManilaDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: storeTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date)
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map(({ type, value }) => [type, Number(value)]))
}

function validateScheduledAt(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw Object.assign(new Error('Choose a pickup or delivery time in Asia/Manila.'), { status: 400 })
  }
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw Object.assign(new Error('Choose a valid pickup or delivery time.'), { status: 400 })
  if (timestamp < Date.now() + 30 * 60 * 1000 || timestamp > Date.now() + 14 * 24 * 60 * 60 * 1000) {
    throw Object.assign(new Error('Choose a time at least 30 minutes from now and within the next 14 days.'), { status: 400 })
  }
  const parts = getManilaDateParts(new Date(timestamp))
  if (parts.hour < 9 || parts.hour > 20 || (parts.hour === 20 && parts.minute > 30) || ![0, 30].includes(parts.minute) || parts.second !== 0) {
    throw Object.assign(new Error('Pickup and delivery slots are available every 30 minutes from 9:00 AM to 8:30 PM, Asia/Manila time.'), { status: 400 })
  }
  return new Date(timestamp).toISOString()
}

async function getDeliveryRoute(address) {
  const origin = (process.env.CAFE_ADDRESS || '').trim()
  const apiKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim()
  if (!origin || !apiKey) {
    throw Object.assign(new Error('Delivery quotes are not configured yet. Please choose pickup or contact the café.'), { status: 503 })
  }
  let response
  try {
    response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'routes.distanceMeters'
      },
      body: JSON.stringify({
        origin: { address: origin },
        destination: { address },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
        units: 'METRIC',
        regionCode: 'ph'
      }),
      signal: AbortSignal.timeout(10000)
    })
  } catch (error) {
    console.error('Google Routes request failed:', error.message)
    throw Object.assign(new Error('Could not calculate the delivery route. Check the delivery address and try again.'), { status: 502 })
  }
  if (!response.ok) {
    console.error(`Google Routes returned HTTP ${response.status}.`)
    throw Object.assign(new Error('Could not calculate the delivery route. Check the delivery address and try again.'), { status: 502 })
  }
  const result = await response.json()
  const distanceMeters = result.routes?.[0]?.distanceMeters
  if (!Number.isSafeInteger(distanceMeters) || distanceMeters <= 0) {
    throw Object.assign(new Error('No driving route was found for that delivery address.'), { status: 400 })
  }
  return distanceMeters
}

function calculateDeliveryFeeCents(distanceMeters) {
  const distanceKm = distanceMeters / 1000
  return Math.round((deliveryBasePhp + Math.max(0, distanceKm - deliveryIncludedKm) * deliveryPerKmPhp) * 100)
}

function serializeOrder(row) {
  return {
    id: row.id,
    orderNumber: row.order_number,
    customerId: row.customer_id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    items: JSON.parse(row.items_json),
    fulfillment: row.fulfillment,
    scheduledAt: row.scheduled_at,
    contactPhone: row.contact_phone,
    deliveryAddress: row.delivery_address,
    deliveryDistanceMeters: row.delivery_distance_meters,
    subtotalCents: row.subtotal_cents,
    deliveryFeeCents: row.delivery_fee_cents,
    totalCents: row.total_cents,
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    status: row.status,
    isDemo: Boolean(row.is_demo),
    requests: statements.findOrderRequests.all(row.id).map((request) => ({
      id: request.id,
      type: request.type,
      reason: request.reason,
      status: request.status,
      staffNote: request.staff_note,
      createdAt: request.created_at,
      updatedAt: request.updated_at
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function mayaBasicAuth(key) {
  return `Basic ${Buffer.from(`${key}:`).toString('base64')}`
}

function getPublicAppBaseUrl(request) {
  if (appBaseUrl) return appBaseUrl
  const forwardedProto = (request.headers['x-forwarded-proto'] || '').split(',')[0].trim()
  const proto = forwardedProto || (production ? 'https' : 'http')
  return `${proto}://${request.headers.host}`
}

function mayaAmount(valueCents) {
  return {
    value: (valueCents / 100).toFixed(2),
    currency: 'PHP',
    details: {
      subtotal: (valueCents / 100).toFixed(2),
      shippingFee: '0.00',
      tax: '0.00',
      discount: '0.00',
      serviceCharge: '0.00'
    }
  }
}

async function createMayaCheckout(request, order, customer) {
  if (!mayaPublicKey || !mayaSecretKey) {
    throw Object.assign(new Error('Maya sandbox is not configured on the server.'), { status: 503 })
  }
  if (!/^https:/.test(mayaBaseUrl) && mayaBaseUrl !== 'http://localhost') {
    throw Object.assign(new Error('Maya sandbox base URL must use HTTPS.'), { status: 500 })
  }

  const requestReferenceNumber = `GB-${order.orderNumber}-${randomBytes(4).toString('hex').toUpperCase()}`
  const baseUrl = getPublicAppBaseUrl(request)
  const paymentRow = database.prepare('SELECT * FROM maya_payments WHERE order_id = ?').get(order.id)
  if (order.paymentStatus === 'paid' || paymentRow?.payment_status === 'PAID') {
    throw Object.assign(new Error('This order has already been paid.'), { status: 409 })
  }

  const payload = {
    totalAmount: mayaAmount(order.totalCents),
    buyer: customer ? {
      firstName: customer.name?.trim().slice(0, 50) || 'Customer',
      contact: { phone: order.contactPhone }
    } : undefined,
    items: order.items.map((item) => ({
      name: item.name,
      quantity: String(item.quantity),
      code: String(item.id),
      amount: {
        value: (item.unitPriceCents / 100).toFixed(2),
        currency: 'PHP',
        details: {
          subtotal: (item.lineTotalCents / 100).toFixed(2),
          discount: '0.00'
        }
      },
      totalAmount: {
        value: (item.lineTotalCents / 100).toFixed(2),
        currency: 'PHP',
        details: {
          subtotal: (item.lineTotalCents / 100).toFixed(2),
          discount: '0.00'
        }
      }
    })),
    requestReferenceNumber,
    redirectUrl: {
      success: `${baseUrl}/maya/success?orderId=${encodeURIComponent(order.id)}`,
      failure: `${baseUrl}/maya/failure?orderId=${encodeURIComponent(order.id)}`,
      cancel: `${baseUrl}/maya/cancel?orderId=${encodeURIComponent(order.id)}`
    }
  }

  let mayaResponse
  try {
    mayaResponse = await fetch(`${mayaBaseUrl}/checkout/v1/checkouts`, {
      method: 'POST',
      headers: {
        Authorization: mayaBasicAuth(mayaPublicKey),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    })
  } catch (error) {
    console.error('Maya checkout request failed:', error.message)
    throw Object.assign(new Error('Could not contact Maya. Please try again.'), { status: 502 })
  }

  const result = await mayaResponse.json().catch(() => null)
  if (!mayaResponse.ok) {
    console.error(`Maya checkout returned HTTP ${mayaResponse.status}.`)
    throw Object.assign(new Error(result?.message || 'Maya could not create the sandbox checkout.'), { status: 502 })
  }
  const checkoutId = result?.checkoutId
  const redirectUrl = result?.redirectUrl
  if (!checkoutId || typeof redirectUrl !== 'string') {
    throw Object.assign(new Error('Maya returned an incomplete checkout session.'), { status: 502 })
  }

  const now = Date.now()
  database.prepare(`
    INSERT INTO maya_payments (
      id, order_id, maya_checkout_id, payment_id, request_reference_number,
      payment_amount_cents, currency, payment_method, payment_status, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, ?, 'PHP', 'maya', 'PENDING', ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET
      maya_checkout_id = excluded.maya_checkout_id,
      payment_id = NULL,
      request_reference_number = excluded.request_reference_number,
      payment_amount_cents = excluded.payment_amount_cents,
      currency = excluded.currency,
      payment_method = excluded.payment_method,
      payment_status = 'PENDING',
      transaction_date = NULL,
      updated_at = excluded.updated_at
  `).run(randomUUID(), order.id, checkoutId, requestReferenceNumber, order.totalCents, now, now)
  return { maya_checkout_id: checkoutId, request_reference_number: requestReferenceNumber, redirectUrl }
}

function mayaStatusToInternal(value) {
  const status = String(value || '').trim().toUpperCase()
  if (['SUCCESS', 'SUCCEEDED', 'PAID', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCEEDED'].includes(status)) return 'PAID'
  if (['FAILED', 'PAYMENT_FAILED', 'FAILURE', 'DECLINED'].includes(status)) return 'FAILED'
  if (['CANCELLED', 'CANCELED', 'PAYMENT_CANCELLED', 'PAYMENT_CANCELED'].includes(status)) return 'CANCELLED'
  if (['EXPIRED', 'PAYMENT_EXPIRED'].includes(status)) return 'EXPIRED'
  return 'PENDING'
}

async function verifyMayaPayment(orderRow, paymentRow, source) {
  if (!paymentRow.payment_id) {
    throw Object.assign(new Error('Maya has not issued a payment ID for this checkout yet.'), { status: 409 })
  }
  let mayaResponse
  try {
    mayaResponse = await fetch(`${mayaBaseUrl}/payments/v1/payments/${encodeURIComponent(paymentRow.payment_id)}`, {
      method: 'GET',
      headers: {
        Authorization: mayaBasicAuth(mayaSecretKey),
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15000)
    })
  } catch (error) {
    console.error(`Maya payment verification failed (${source}):`, error.message)
    throw Object.assign(new Error('Could not verify the Maya payment.'), { status: 502 })
  }
  const result = await mayaResponse.json().catch(() => null)
  if (!mayaResponse.ok) {
    console.error(`Maya payment retrieval returned HTTP ${mayaResponse.status}.`)
    throw Object.assign(new Error('Maya could not verify this payment ID.'), { status: 502 })
  }

  const returnedId = result?.id || result?.paymentId || result?.payment?.id
  if (!returnedId || String(returnedId) !== String(paymentRow.payment_id)) {
    throw Object.assign(new Error('The returned Maya payment ID does not match the recorded payment.'), { status: 409 })
  }
  const returnedReference = result?.requestReferenceNumber
    || result?.requestReference
    || result?.paymentRequestReference
    || result?.payment?.requestReferenceNumber
  if (returnedReference && String(returnedReference) !== String(paymentRow.request_reference_number)) {
    throw Object.assign(new Error('The Maya transaction does not match this order reference.'), { status: 409 })
  }

  const amountNode = result?.amount || result?.totalAmount || result?.paymentAmount
  const rawAmount = typeof amountNode === 'object' ? amountNode?.value : amountNode
  const numericAmount = Number(rawAmount)
  const currency = typeof amountNode === 'object'
    ? (amountNode.currency || result?.currency || 'PHP')
    : (result?.currency || 'PHP')
  const amountCents = Number.isFinite(numericAmount) ? Math.round(numericAmount * 100) : NaN
  if (!Number.isSafeInteger(amountCents) || amountCents !== paymentRow.payment_amount_cents) {
    throw Object.assign(new Error('The Maya transaction amount does not match this order.'), { status: 409 })
  }
  if (String(currency).toUpperCase() !== 'PHP') {
    throw Object.assign(new Error('The Maya transaction currency is not PHP.'), { status: 409 })
  }

  const rawStatus = result?.status || result?.paymentStatus || result?.payment?.status
  const status = mayaStatusToInternal(rawStatus)
  const transactionDate = result?.transactionDate || result?.paidAt || result?.createdAt || null
  const now = Date.now()
  database.prepare(`
    UPDATE maya_payments
    SET payment_status = ?, transaction_date = ?, updated_at = ?
    WHERE id = ?
  `).run(status, transactionDate ? String(transactionDate) : null, now, paymentRow.id)
  if (status === 'PAID') {
    database.prepare('UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?').run('paid', now, orderRow.id)
  }
  if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(status)) {
    database.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(now, orderRow.id)
  }
  return { status, paymentId: returnedId }
}

function requireUser(request, response) {
  const user = getSignedInUser(request)
  if (!user) sendJson(response, 401, { error: 'Please sign in to continue.' })
  return user
}

function requireStaff(request, response, adminOnly = false) {
  const user = requireUser(request, response)
  if (!user) return null
  if (user.role !== 'admin' && !(user.role === 'staff' && !adminOnly)) {
    sendJson(response, 403, { error: 'You do not have permission to access this area.' })
    return null
  }
  return user
}

async function handleOrders(request, response, pathname) {
  if (pathname === '/api/config' && request.method === 'GET') {
    return sendJson(response, 200, getApplicationConfig())
  }

  if (pathname === '/api/orders' && request.method === 'GET') {
    const user = requireUser(request, response)
    if (!user) return
    return sendJson(response, 200, { orders: statements.findCustomerOrders.all(user.id).map(serializeOrder) })
  }

  if (pathname === '/api/delivery/quote' && request.method === 'POST') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin delivery quote requests are not allowed.' })
    const user = requireUser(request, response)
    if (!user) return
    if (!allowBusinessAction(`quote:${user.id}`, 10, 10 * 60 * 1000, response, 'Too many delivery quote requests. Please wait and try again.')) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Delivery quote requests must be submitted as JSON.' })
    }
    const body = await readJsonBody(request)
    const address = typeof body.address === 'string' ? body.address.trim() : ''
    if (address.length < 8 || address.length > 500) {
      throw Object.assign(new Error('Enter a complete delivery address (8–500 characters).'), { status: 400 })
    }
    const distanceMeters = await getDeliveryRoute(address)
    const quote = {
      id: randomUUID(),
      distanceMeters,
      feeCents: calculateDeliveryFeeCents(distanceMeters),
      expiresAt: Date.now() + 10 * 60 * 1000
    }
    statements.insertDeliveryQuote.run(quote.id, user.id, address, quote.distanceMeters, quote.feeCents, quote.expiresAt)
    return sendJson(response, 200, { quote })
  }

  if (pathname === '/api/orders' && request.method === 'POST') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin order requests are not allowed.' })
    const user = requireUser(request, response)
    if (!user) return
    if (!allowBusinessAction(`order:${user.id}`, 20, 60 * 60 * 1000, response, 'Too many orders were submitted. Please try again later.')) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Order forms must be submitted as JSON.' })
    }
    const body = await readJsonBody(request)
    const fulfillment = body.fulfillment
    if (!['pickup', 'delivery'].includes(fulfillment)) throw Object.assign(new Error('Choose pickup or delivery.'), { status: 400 })
    const scheduledAt = validateScheduledAt(body.scheduledAt)
    const contactPhone = typeof body.contactPhone === 'string' ? body.contactPhone.trim() : ''
    if (!/^[+0-9()\s.-]{7,25}$/.test(contactPhone)) {
      throw Object.assign(new Error('Enter a valid contact phone number.'), { status: 400 })
    }
    const deliveryAddress = typeof body.deliveryAddress === 'string' ? body.deliveryAddress.trim() : ''
    if (fulfillment === 'delivery' && (deliveryAddress.length < 8 || deliveryAddress.length > 500)) {
      throw Object.assign(new Error('Enter a complete delivery address (8–500 characters).'), { status: 400 })
    }
    const paymentMethod = body.paymentMethod
    if (!orderMethods.has(paymentMethod)) {
      throw Object.assign(new Error('That payment method is not available. Refresh checkout and choose an available option.'), { status: 400 })
    }
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > maxOrderItems) {
      throw Object.assign(new Error(`Your order must contain between 1 and ${maxOrderItems} different items.`), { status: 400 })
    }

    const itemIds = new Set()
    const items = []
    let subtotalCents = 0
    for (const line of body.items) {
      const id = Number(line.id)
      const quantity = Number(line.quantity)
      const product = orderCatalog.get(id)
      if (!Number.isSafeInteger(id) || !product || product.soldOut) {
        throw Object.assign(new Error('One or more items are unavailable. Refresh the menu and try again.'), { status: 400 })
      }
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20 || itemIds.has(id)) {
        throw Object.assign(new Error('Each item quantity must be between 1 and 20.'), { status: 400 })
      }
      itemIds.add(id)
      const lineTotalCents = product.priceCents * quantity
      subtotalCents += lineTotalCents
      items.push({ id, name: product.name, quantity, unitPriceCents: product.priceCents, lineTotalCents })
    }

    let deliveryQuote = null
    let deliveryFeeCents = 0
    if (fulfillment === 'delivery') {
      deliveryQuote = statements.findDeliveryQuote.get(body.deliveryQuoteId, user.id, deliveryAddress, Date.now())
      if (!deliveryQuote) {
        throw Object.assign(new Error('Calculate a new delivery quote before placing your order.'), { status: 400 })
      }
      deliveryFeeCents = deliveryQuote.fee_cents
    }

    const now = Date.now()
    const order = {
      id: randomUUID(),
      orderNumber: `GB-${now.toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`,
      customerId: user.id,
      items,
      fulfillment,
      scheduledAt,
      contactPhone,
      deliveryAddress: fulfillment === 'delivery' ? deliveryAddress : null,
      deliveryDistanceMeters: deliveryQuote?.distance_meters ?? null,
      subtotalCents,
      deliveryFeeCents,
      totalCents: subtotalCents + deliveryFeeCents,
      paymentMethod,
      paymentStatus: 'unpaid',
      status: 'received',
      createdAt: now,
      updatedAt: now
    }
    database.exec('BEGIN IMMEDIATE')
    try {
      statements.insertOrder.run(
        order.id,
        order.orderNumber,
        order.customerId,
        JSON.stringify(order.items),
        order.fulfillment,
        order.scheduledAt,
        order.contactPhone,
        order.deliveryAddress,
        order.deliveryDistanceMeters,
        order.subtotalCents,
        order.deliveryFeeCents,
        order.totalCents,
        order.paymentMethod,
        now,
        now
      )
      if (deliveryQuote) statements.useDeliveryQuote.run(now, deliveryQuote.id)
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
    if (paymentMethod === 'maya') {
      const mayaCheckout = await createMayaCheckout(request, order, user)
      return sendJson(response, 201, { order, mayaCheckout })
    }
    return sendJson(response, 201, { order })
  }

  const customerOrderRequestMatch = /^\/api\/orders\/([0-9a-f-]+)\/requests$/.exec(pathname)
  if (customerOrderRequestMatch && request.method === 'POST') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin order requests are not allowed.' })
    const user = requireUser(request, response)
    if (!user) return
    if (!allowBusinessAction(`order-request:${user.id}`, 10, 60 * 60 * 1000, response, 'Too many order requests were submitted. Please try again later.')) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Order requests must be submitted as JSON.' })
    }

    const body = await readJsonBody(request)
    const type = body.type
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (!['cancellation', 'refund'].includes(type)) {
      throw Object.assign(new Error('Choose a cancellation or refund request.'), { status: 400 })
    }
    if (reason.length > 500) {
      throw Object.assign(new Error('The request reason must be 500 characters or fewer.'), { status: 400 })
    }

    const order = database.prepare('SELECT * FROM orders WHERE id = ?').get(customerOrderRequestMatch[1])
    if (!order) return sendJson(response, 404, { error: 'Order not found.' })
    if (order.customer_id !== user.id) return sendJson(response, 403, { error: 'You do not have permission to access this order.' })

    if (type === 'cancellation' && ['completed', 'cancelled'].includes(order.status)) {
      throw Object.assign(new Error('This order can no longer be submitted for cancellation review.'), { status: 409 })
    }
    if (type === 'refund' && order.payment_status !== 'paid') {
      throw Object.assign(new Error('Only paid orders can be submitted for refund review.'), { status: 409 })
    }
    if (statements.findPendingOrderRequest.get(order.id, type)) {
      throw Object.assign(new Error('A request of this type is already awaiting staff review.'), { status: 409 })
    }
    const latestRequest = statements.findLatestOrderRequest.get(order.id, type)
    if (latestRequest && ['approved', 'completed'].includes(latestRequest.status)) {
      throw Object.assign(new Error('This request has already been approved or completed.'), { status: 409 })
    }

    const now = Date.now()
    statements.insertOrderRequest.run(randomUUID(), order.id, type, reason, now, now)
    const updatedOrder = database.prepare('SELECT * FROM orders WHERE id = ?').get(order.id)
    return sendJson(response, 201, { order: serializeOrder(updatedOrder) })
  }

  const mayaRetryMatch = /^\/api\/orders\/([0-9a-f-]+)\/maya\/checkout$/.exec(pathname)
  if (mayaRetryMatch && request.method === 'POST') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin payment requests are not allowed.' })
    const user = requireUser(request, response)
    if (!user) return
    const orderRow = database.prepare('SELECT * FROM orders WHERE id = ?').get(mayaRetryMatch[1])
    if (!orderRow) return sendJson(response, 404, { error: 'Order not found.' })
    if (orderRow.customer_id !== user.id) return sendJson(response, 403, { error: 'You do not have permission to access this order.' })
    if (orderRow.payment_method !== 'maya') return sendJson(response, 400, { error: 'This order is not configured for Maya.' })
    const order = serializeOrder(orderRow)
    const mayaCheckout = await createMayaCheckout(request, order, user)
    return sendJson(response, 200, { order, mayaCheckout })
  }

  const mayaStatusMatch = /^\/api\/orders\/([0-9a-f-]+)\/maya\/status$/.exec(pathname)
  if (mayaStatusMatch && request.method === 'GET') {
    const user = requireUser(request, response)
    if (!user) return
    const orderRow = database.prepare('SELECT * FROM orders WHERE id = ?').get(mayaStatusMatch[1])
    if (!orderRow) return sendJson(response, 404, { error: 'Order not found.' })
    if (orderRow.customer_id !== user.id && !['staff', 'admin'].includes(user.role)) {
      return sendJson(response, 403, { error: 'You do not have permission to access this payment.' })
    }
    const payment = database.prepare('SELECT * FROM maya_payments WHERE order_id = ?').get(orderRow.id)
    if (!payment) return sendJson(response, 404, { error: 'Maya payment record not found.' })
    const url = new URL(request.url, 'http://localhost')
    const successPaymentId = url.searchParams.get('paymentId')
    const currentPayment = successPaymentId && !payment.payment_id
      ? (() => {
          database.prepare('UPDATE maya_payments SET payment_id = ?, updated_at = ? WHERE id = ?')
            .run(successPaymentId, Date.now(), payment.id)
          return database.prepare('SELECT * FROM maya_payments WHERE id = ?').get(payment.id)
        })()
      : payment
    if (currentPayment.payment_id) {
      await verifyMayaPayment(orderRow, currentPayment, 'STATUS')
    }
    const updated = database.prepare('SELECT * FROM maya_payments WHERE order_id = ?').get(orderRow.id)
    return sendJson(response, 200, {
      orderId: orderRow.id,
      orderReference: orderRow.order_number,
      requestReferenceNumber: updated.request_reference_number,
      mayaCheckoutId: updated.maya_checkout_id,
      paymentId: updated.payment_id,
      amountCents: updated.payment_amount_cents,
      currency: updated.currency,
      paymentStatus: updated.payment_status
    })
  }

  if (pathname === '/api/payments/maya/webhook' && request.method === 'POST') {
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Webhook requests must be submitted as JSON.' })
    }
    const rawBody = await readJsonBody(request, 64 * 1024)
    const payloadHash = createHash('sha256').update(JSON.stringify(rawBody)).digest('hex')
    const existingEvent = database.prepare('SELECT id FROM maya_payment_events WHERE payload_hash = ?').get(payloadHash)
    if (existingEvent) return sendJson(response, 200, { received: true, duplicate: true })

    const paymentId = rawBody.paymentId || rawBody.payment?.id || rawBody.id || rawBody.payment?.paymentId || null
    const checkoutId = rawBody.checkoutId || rawBody.checkout?.id || rawBody.checkoutId
    const requestReference = rawBody.requestReferenceNumber || rawBody.requestReference || rawBody.checkout?.requestReferenceNumber || rawBody.orderReference
    let payment = null
    if (paymentId) payment = database.prepare('SELECT * FROM maya_payments WHERE payment_id = ?').get(paymentId)
    if (!payment && checkoutId) payment = database.prepare('SELECT * FROM maya_payments WHERE maya_checkout_id = ?').get(checkoutId)
    if (!payment && requestReference) payment = database.prepare('SELECT * FROM maya_payments WHERE request_reference_number = ?').get(requestReference)

    if (!payment) {
      database.prepare(`
        INSERT INTO maya_payment_events (id, payment_id, order_id, event_type, payload_hash, processed_at)
        VALUES (?, ?, NULL, ?, ?, ?)
      `).run(randomUUID(), paymentId, String(rawBody.status || rawBody.event || 'UNKNOWN'), payloadHash, Date.now())
      return sendJson(response, 200, { received: true })
    }

    const orderRow = database.prepare('SELECT * FROM orders WHERE id = ?').get(payment.order_id)
    if (!orderRow) return sendJson(response, 200, { received: true })
    if (paymentId && !payment.payment_id) {
      database.prepare('UPDATE maya_payments SET payment_id = ?, updated_at = ? WHERE id = ?')
        .run(paymentId, Date.now(), payment.id)
      payment = database.prepare('SELECT * FROM maya_payments WHERE id = ?').get(payment.id)
    }
    try {
      await verifyMayaPayment(orderRow, payment, rawBody.status || rawBody.event || 'WEBHOOK')
    } catch (error) {
      console.error(`Maya webhook verification could not be completed: ${error.message}`)
    }
    database.prepare(`
      INSERT OR IGNORE INTO maya_payment_events (id, payment_id, order_id, event_type, payload_hash, processed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), paymentId || payment.payment_id, orderRow.id, String(rawBody.status || rawBody.event || 'WEBHOOK'), payloadHash, Date.now())
    return sendJson(response, 200, { received: true })
  }

  if (pathname === '/api/staff/orders' && request.method === 'GET') {
    if (!requireStaff(request, response)) return
    return sendJson(response, 200, { orders: statements.findStaffOrders.all().map(serializeOrder) })
  }

  const orderMatch = /^\/api\/staff\/orders\/([0-9a-f-]+)$/.exec(pathname)
  if (orderMatch && request.method === 'PATCH') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin order updates are not allowed.' })
    if (!requireStaff(request, response)) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Order updates must be submitted as JSON.' })
    }
    const body = await readJsonBody(request)
    const current = database.prepare('SELECT status, payment_status, fulfillment FROM orders WHERE id = ?').get(orderMatch[1])
    if (!current) return sendJson(response, 404, { error: 'Order not found.' })
    const nextStatus = body.status ?? current.status
    const nextPaymentStatus = body.paymentStatus ?? current.payment_status
    if (!orderStatuses.includes(nextStatus) || !paymentStatuses.includes(nextPaymentStatus)) {
      throw Object.assign(new Error('Choose a valid order or payment status.'), { status: 400 })
    }
    if (nextStatus !== current.status) {
      const transitions = {
        received: ['confirmed', 'cancelled'],
        confirmed: ['preparing', 'cancelled'],
        preparing: [current.fulfillment === 'delivery' ? 'out_for_delivery' : 'ready', 'cancelled'],
        ready: ['completed', 'cancelled'],
        out_for_delivery: ['completed', 'cancelled'],
        completed: [],
        cancelled: []
      }
      if (!transitions[current.status].includes(nextStatus)) {
        throw Object.assign(new Error('That order status transition is not allowed.'), { status: 409 })
      }
      if ((nextStatus === 'ready' && current.fulfillment !== 'pickup') ||
          (nextStatus === 'out_for_delivery' && current.fulfillment !== 'delivery')) {
        throw Object.assign(new Error('That status does not match the order fulfillment method.'), { status: 409 })
      }
    }
    const paymentTransitions = { unpaid: ['paid'], paid: ['refunded'], refunded: [] }
    if (nextPaymentStatus !== current.payment_status && !paymentTransitions[current.payment_status].includes(nextPaymentStatus)) {
      throw Object.assign(new Error('That payment status transition is not allowed.'), { status: 409 })
    }
    statements.updateOrder.run(nextStatus, nextPaymentStatus, Date.now(), orderMatch[1])
    if (nextPaymentStatus === 'refunded' && nextPaymentStatus !== current.payment_status) {
      statements.completeOpenRefundRequests.run(Date.now(), orderMatch[1])
    }
    const updated = database.prepare('SELECT orders.*, users.display_name AS customer_name, users.email AS customer_email FROM orders JOIN users ON users.id = orders.customer_id WHERE orders.id = ?').get(orderMatch[1])
    return sendJson(response, 200, { order: serializeOrder(updated) })
  }

  const orderRequestReviewMatch = /^\/api\/staff\/orders\/([0-9a-f-]+)\/requests\/([0-9a-f-]+)$/.exec(pathname)
  if (orderRequestReviewMatch && request.method === 'PATCH') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin order request updates are not allowed.' })
    if (!requireStaff(request, response)) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Order request decisions must be submitted as JSON.' })
    }

    const body = await readJsonBody(request)
    const status = body.status
    const staffNote = typeof body.staffNote === 'string' ? body.staffNote.trim() : ''
    if (!['approved', 'denied', 'completed'].includes(status)) {
      throw Object.assign(new Error('Choose an approved, denied, or completed request status.'), { status: 400 })
    }
    if (staffNote.length > 500) {
      throw Object.assign(new Error('The staff note must be 500 characters or fewer.'), { status: 400 })
    }

    const orderId = orderRequestReviewMatch[1]
    const requestId = orderRequestReviewMatch[2]
    const orderRequest = statements.findOrderRequest.get(requestId, orderId)
    if (!orderRequest) return sendJson(response, 404, { error: 'Order request not found.' })
    const order = database.prepare('SELECT * FROM orders WHERE id = ?').get(orderId)
    if (!order) return sendJson(response, 404, { error: 'Order not found.' })

    const completesRefund = orderRequest.type === 'refund'
      && orderRequest.status === 'approved'
      && status === 'completed'
    if (orderRequest.status !== 'pending' && !completesRefund) {
      throw Object.assign(new Error('This order request has already been reviewed.'), { status: 409 })
    }
    if (status === 'completed' && !completesRefund) {
      throw Object.assign(new Error('Only an approved refund request can be marked completed.'), { status: 409 })
    }
    if (orderRequest.status === 'pending' && status === 'approved' && orderRequest.type === 'cancellation'
      && order.status === 'completed') {
      throw Object.assign(new Error('A completed order cannot be cancelled.'), { status: 409 })
    }
    if (completesRefund && order.payment_status !== 'paid') {
      throw Object.assign(new Error('The order must still be paid before a refund can be marked processed.'), { status: 409 })
    }

    const now = Date.now()
    database.exec('BEGIN IMMEDIATE')
    try {
      if (orderRequest.type === 'cancellation' && status === 'approved' && order.status !== 'cancelled') {
        statements.updateOrder.run('cancelled', order.payment_status, now, orderId)
      } else if (completesRefund) {
        statements.updateOrder.run(order.status, 'refunded', now, orderId)
      }
      statements.updateOrderRequest.run(status, staffNote, now, requestId)
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }

    const updated = database.prepare(`
      SELECT orders.*, users.display_name AS customer_name, users.email AS customer_email
      FROM orders JOIN users ON users.id = orders.customer_id WHERE orders.id = ?
    `).get(orderId)
    return sendJson(response, 200, { order: serializeOrder(updated) })
  }

  if (pathname === '/api/staff/users' && request.method === 'GET') {
    if (!requireStaff(request, response, true)) return
    return sendJson(response, 200, { users: statements.listUsers.all() })
  }

  const passwordResetMatch = /^\/api\/staff\/users\/([0-9a-f-]+)\/password$/.exec(pathname)
  if (passwordResetMatch && request.method === 'POST') {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin password resets are not allowed.' })
    const actor = requireStaff(request, response, true)
    if (!actor) return
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Password resets must be submitted as JSON.' })
    }
    const target = database.prepare("SELECT id, account_status FROM users WHERE id = ? AND account_status != 'deleted'").get(passwordResetMatch[1])
    if (!target) return sendJson(response, 404, { error: 'Account not found.' })
    if (target.id === actor.id) {
      return sendJson(response, 409, { error: 'Use My profile to change your own password.' })
    }
    const body = await readJsonBody(request)
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
    if (newPassword.length < 8 || newPassword.length > 128) {
      return sendJson(response, 400, { error: 'The new password must be between 8 and 128 characters.' })
    }
    const salt = randomBytes(16)
    const passwordHash = await scrypt(newPassword, salt, 64)
    database.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
      .run(passwordHash.toString('base64url'), salt.toString('base64url'), target.id)
    statements.deleteUserSessions.run(target.id)
    return sendJson(response, 200, { ok: true, message: 'Password updated. The account must sign in again.' })
  }

  const userMatch = /^\/api\/staff\/users\/([0-9a-f-]+)$/.exec(pathname)
  if (userMatch && ['PATCH', 'DELETE'].includes(request.method)) {
    if (!isSameOrigin(request)) return sendJson(response, 403, { error: 'Cross-origin account changes are not allowed.' })
    const actor = requireStaff(request, response, true)
    if (!actor) return
    const target = database.prepare('SELECT id, role, account_status FROM users WHERE id = ?').get(userMatch[1])
    if (!target || target.account_status === 'deleted') {
      return sendJson(response, 404, { error: 'Account not found.' })
    }
    if (target.id === actor.id) return sendJson(response, 409, { error: 'Use My profile to change your own account.' })

    if (request.method === 'DELETE') {
      if (target.role === 'admin') {
        return sendJson(response, 403, { error: 'Administrator accounts cannot be deleted from this dashboard.' })
      }
      const salt = randomBytes(16)
      const passwordHash = randomBytes(64)
      database.exec('BEGIN')
      try {
        statements.deleteUserSessions.run(target.id)
        statements.deleteUserQuotes.run(target.id)
        statements.anonymizeUserOrders.run(target.id)
        statements.anonymizeUserOrderRequests.run(target.id)
        statements.anonymizeUser.run(passwordHash.toString('base64url'), salt.toString('base64url'), target.id)
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
      return sendJson(response, 200, { ok: true })
    }

    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return sendJson(response, 415, { error: 'Account updates must be submitted as JSON.' })
    }
    const body = await readJsonBody(request)
    if (body.role !== undefined && !['customer', 'staff', 'admin'].includes(body.role)) {
      throw Object.assign(new Error('Choose customer, staff, or admin access.'), { status: 400 })
    }
    if (body.active !== undefined && typeof body.active !== 'boolean') {
      throw Object.assign(new Error('Choose whether this account should be active.'), { status: 400 })
    }
    if (body.role === undefined && body.active === undefined) {
      throw Object.assign(new Error('Choose an account role or active status to update.'), { status: 400 })
    }
    const role = body.role ?? target.role
    const accountStatus = body.active === undefined
      ? target.account_status
      : body.active ? 'active' : 'deactivated'
    if (target.role === 'admin' && target.account_status === 'active' &&
        (role !== 'admin' || accountStatus !== 'active') &&
        statements.countActiveAdmins.get().count <= 1) {
      return sendJson(response, 409, { error: 'At least one active administrator account must remain.' })
    }
    statements.updateUserAccess.run(role, accountStatus, target.id)
    if (accountStatus !== 'active') statements.deleteUserSessions.run(target.id)
    const updated = database.prepare("SELECT id, display_name, email, role, account_status, created_at, CASE WHEN length(password_hash) > 0 AND length(password_salt) > 0 THEN 1 ELSE 0 END AS password_protected FROM users WHERE id = ?").get(target.id)
    return sendJson(response, 200, { user: updated })
  }

  return sendJson(response, 404, { error: 'Order endpoint not found.' })
}

const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp'
}

function serveStatic(request, response) {
  const url = new URL(request.url, 'http://localhost')
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    response.writeHead(400).end('Bad request')
    return
  }
  const distDir = path.join(rootDir, 'dist')
  let requestedPath = pathname === '/' ? '/index.html' : pathname
  let filePath = path.resolve(distDir, `.${requestedPath}`)
  const relativePath = path.relative(distDir, filePath)
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    response.writeHead(403).end('Forbidden')
    return
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    if (request.headers.accept?.includes('text/html')) {
      filePath = path.join(distDir, 'index.html')
    } else {
      response.writeHead(404).end('Not found')
      return
    }
  }

  const stat = statSync(filePath)
  const contentType = mimeTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
  const range = request.headers.range
  if (range && contentType === 'video/mp4') {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (!match || (!match[1] && !match[2])) {
      response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end()
      return
    }
    let start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]))
    let end = match[2] && match[1] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1
    if (!match[1]) start = Math.max(0, stat.size - Number(match[2]))
    if (start >= stat.size || start > end) {
      response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end()
      return
    }
    response.writeHead(206, {
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Type': contentType
    })
    if (request.method === 'HEAD') return response.end()
    createReadStream(filePath, { start, end }).pipe(response)
    return
  }

  response.writeHead(200, {
    'Accept-Ranges': contentType === 'video/mp4' ? 'bytes' : 'none',
    'Content-Length': stat.size,
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff'
  })
  if (request.method === 'HEAD') return response.end()
  createReadStream(filePath).pipe(response)
}

async function start() {
  await bootstrapAdmin()
  await seedDemoData()
  const vite = production ? null : await (await import('vite')).createServer({
    appType: 'spa',
    server: { middlewareMode: true }
  })
  const server = createHttpServer(async (request, response) => {
    try {
      const origin = request.headers.origin
      if (allowedOrigin && origin?.replace(/\/$/, '') === allowedOrigin) {
        response.setHeader('Access-Control-Allow-Origin', origin)
        response.setHeader('Access-Control-Allow-Credentials', 'true')
        response.setHeader('Vary', 'Origin')
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
        response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
      }
      if (request.method === 'OPTIONS' && origin?.replace(/\/$/, '') === allowedOrigin) {
        response.writeHead(204).end()
        return
      }
      const pathname = new URL(request.url, 'http://localhost').pathname
      if (pathname.startsWith('/api/')) {
        if (pathname.startsWith('/api/auth/')) {
          await handleAuth(request, response, pathname)
        } else {
          await handleOrders(request, response, pathname)
        }
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed')
        return
      }
      if (vite) {
        vite.middlewares(request, response, (error) => {
          if (error) {
            console.error('Vite request failed:', error)
            if (!response.headersSent) response.writeHead(500).end('Internal server error')
          }
        })
      } else {
        serveStatic(request, response)
      }
    } catch (error) {
      if (error.status) {
        sendJson(response, error.status, { error: error.message })
        return
      }
      console.error('Request failed:', error)
      if (!response.headersSent) sendJson(response, 500, { error: 'An unexpected server error occurred.' })
      else response.destroy(error)
    }
  })

  server.listen(port, host, () => {
    console.log(`Grounded Brew Café listening on http://${host}:${port}${production ? '' : ' (development)'}`)
    console.log(`Accounts database: ${databasePath}`)
  })

  const shutdown = async () => {
    const closed = new Promise((resolve) => server.close(resolve))
    server.closeAllConnections()
    if (vite) await vite.close()
    await closed
    database.close()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

start().catch((error) => {
  console.error('Could not start Grounded Brew Café:', error)
  process.exitCode = 1
})