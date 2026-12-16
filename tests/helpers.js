// Test harness: the real server on a random port, with its own throwaway MongoDB (an in-memory
// replica set started for this test file and stopped at the end: nothing is kept), emails kept in
// memory, uploads in a temporary folder. The tests never read backend/.env, so they can never
// reach MongoDB Atlas or any other real database (and the configuration refuses Atlas in tests).
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server-core'

const suffix = crypto.randomBytes(4).toString('hex')
export const DATABASE = `isaiah_it_support_test_${suffix}`
export const APP_URL = 'http://localhost:5173'

process.env.NODE_ENV = 'test'
process.env.SKIP_ENV_FILE = '1'
delete process.env.MONGODB_URI
process.env.UPLOAD_DIR = path.join(os.tmpdir(), `its-uploads-${suffix}`)
process.env.SLA_SWEEP_SECONDS = '0'
process.env.APP_URL = APP_URL
process.env.EMAIL_MODE = 'memory'
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error'

// The throwaway database server of this test file (transactions need a replica set).
let memory = null
export async function startTestDatabase() {
  if (!memory) memory = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  const base = memory.getUri().replace(/\/\?.*$/, '').replace(/\/$/, '')
  const host = new URL(base.replace('mongodb://', 'http://')).hostname
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`Refusing to test on ${host}: tests only use their own in-memory database.`)
  return `${base}/${DATABASE}?replicaSet=${memory.replSetOpts.name}`
}
export async function stopTestDatabase() {
  await memory?.stop()
  memory = null
}

export const modules = async () => ({
  server: await import('../src/server.js'),
  email: await import('../src/services/email.js'),
  models: {
    ...(await import('../src/models/accounts.js')),
    ...(await import('../src/models/tickets.js')),
    ...(await import('../src/models/system.js')),
  },
  auth: await import('../src/services/auth.js'),
  limits: await import('../src/services/auth.js'),
})

let running = null

// Starts the server once per test file.
export async function startTestServer() {
  if (running) return running
  process.env.MONGODB_URI = await startTestDatabase()
  const { server, email, models, auth } = await modules()
  const started = await server.startServer({ port: 0, sweep: false, mongoUri: process.env.MONGODB_URI })
  const base = `http://127.0.0.1:${started.port}`
  running = { ...started, base, email, models, auth }
  return running
}

export async function stopTestServer() {
  if (!running) return
  const mongoose = (await import('mongoose')).default
  try {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name.startsWith('isaiah_it_support_test_')) await mongoose.connection.dropDatabase()
  } finally {
    await running.stop()
    await stopTestDatabase()
    await fs.rm(process.env.UPLOAD_DIR, { recursive: true, force: true })
    running = null
  }
}

// A browser: keeps its cookies, sends the website's Origin and the custom header.
export class Client {
  constructor(base) {
    this.base = base
    this.cookies = new Map()
  }

  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  keepCookies(response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const index = pair.indexOf('=')
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      const expired = /expires=Thu, 01 Jan 1970/i.test(line) || /max-age=0/i.test(line)
      if (!value || expired) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }

  // options: { body (JSON), form (FormData), headers, origin }
  async request(method, url, options = {}) {
    const headers = { 'X-Requested-With': 'fetch', Origin: options.origin ?? APP_URL, ...options.headers }
    if (this.cookies.size) headers.Cookie = this.cookieHeader()
    let body
    if (options.form) body = options.form
    else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    }
    for (const [key, value] of Object.entries(headers)) if (value === null) delete headers[key]
    const response = await fetch(`${this.base}${url}`, { method, headers, body, redirect: 'manual' })
    this.keepCookies(response)
    const type = response.headers.get('content-type') ?? ''
    const data = type.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer())
    return { status: response.status, data, headers: response.headers }
  }

  get(url, options) {
    return this.request('GET', url, options)
  }
  post(url, body, options = {}) {
    return this.request('POST', url, { ...options, body })
  }
  patch(url, body, options = {}) {
    return this.request('PATCH', url, { ...options, body })
  }
  put(url, body, options = {}) {
    return this.request('PUT', url, { ...options, body })
  }
  delete(url, body, options = {}) {
    return this.request('DELETE', url, { ...options, body })
  }
  upload(method, url, fields = {}, files = []) {
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
    for (const file of files) form.append(file.field, new Blob([file.content], { type: file.type ?? 'application/octet-stream' }), file.name)
    return this.request(method, url, { form })
  }
}

export const STRONG_PASSWORD = 'Strong#Pass1'

// Creates an account directly (the test arranges data; the API is what is tested).
export async function createUser(fields = {}) {
  const { models, auth } = running
  const role = fields.role ?? 'End-User'
  return models.User.create({
    fullName: fields.fullName ?? `${role} ${crypto.randomBytes(3).toString('hex')}`,
    email: fields.email ?? `${role.toLowerCase().replace(/[^a-z]/g, '')}.${crypto.randomBytes(4).toString('hex')}@example.com`,
    phone: fields.phone ?? '0781234567',
    company: fields.company ?? 'Test Company',
    role,
    status: fields.status ?? 'Active',
    passwordHash: fields.password === null ? null : await auth.hashPassword(fields.password ?? STRONG_PASSWORD),
    mustChangePassword: fields.mustChangePassword ?? false,
    ...(role === 'Technician' ? { skills: fields.skills ?? ['General IT'], safetyStatus: fields.safetyStatus ?? 'Normal' } : {}),
  })
}

// The last email sent to this address (memory mode).
export function lastEmail(to, template) {
  const { email } = running
  return [...email.outbox].reverse().find((m) => m.to === to && (!template || m.template === template))
}

// Signs a person in through the API (password, then the emailed code).
export async function signIn(user, password = STRONG_PASSWORD) {
  const client = new Client(running.base)
  const login = await client.post('/api/auth/login', { email: user.email, password })
  if (login.status !== 200) throw new Error(`Sign-in failed: ${login.status} ${JSON.stringify(login.data)}`)
  const code = lastEmail(user.email, 'signInCode').data.code
  const verified = await client.post('/api/auth/verify-code', { sessionId: login.data.sessionId, code })
  if (verified.status !== 200) throw new Error(`Code refused: ${verified.status} ${JSON.stringify(verified.data)}`)
  return client
}

// Creates a person and signs them in.
export async function signedIn(fields = {}) {
  const user = await createUser(fields)
  return { user, client: await signIn(user) }
}

// Reference data the tests use: the six service categories of the website.
export async function seedCategories() {
  const { models } = running
  const { CATEGORIES } = await import('../src/seed/reference.js')
  for (const c of CATEGORIES) await models.Category.updateOne({ key: c.key }, { $setOnInsert: { ...c, nameLower: c.name.toLowerCase() } }, { upsert: true })
}

// A small valid PNG (1 x 1 pixel).
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5a40000000049454e44ae426082', 'hex')
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n')
