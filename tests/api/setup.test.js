// npm run setup, run as a real process against the throwaway test database (never Atlas):
// it creates the six categories, the settings and the first Admin, and changes nothing that
// already exists when it runs again.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import mongoose from 'mongoose'
import { startTestDatabase, stopTestDatabase } from '../helpers.js'

const SETUP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/seed/setup.js')
const ADMIN = { SETUP_ADMIN_NAME: 'First Admin', SETUP_ADMIN_EMAIL: 'first.admin@example.com', SETUP_ADMIN_PHONE: '+250 788 100 200', SETUP_ADMIN_PASSWORD: 'Setup#Pass1' }
let uri

before(async () => {
  uri = await startTestDatabase()
  await mongoose.connect(uri)
})
after(async () => {
  await mongoose.disconnect()
  await stopTestDatabase()
})

// Asynchronous on purpose: this process runs the test database and must keep reading its output
// while setup works (spawnSync would block it, the database would stall and setup would hang).
const runSetup = (extra = {}) => new Promise((resolve, reject) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SETUP_ADMIN_')))
  const child = spawn(process.execPath, [SETUP], { env: { ...env, NODE_ENV: 'test', SKIP_ENV_FILE: '1', MONGODB_URI: uri, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const timer = setTimeout(() => child.kill(), 60_000)
  child.on('error', reject)
  child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
})
const count = (collection, filter = {}) => mongoose.connection.db.collection(collection).countDocuments(filter)

test('without Admin details (no terminal), setup adds the configuration and explains how to create the Admin', async () => {
  const result = await runSetup()
  assert.equal(result.status, 1)
  assert.match(result.stdout, /Database: test server 127\.0\.0\.1:\d+, database "isaiah_it_support_test_/)
  assert.match(result.stderr, /No Admin account was created: run "npm run setup" in a terminal/)
  assert.equal(await count('categories'), 6)
  assert.equal(await count('settings'), 1)
  assert.equal(await count('users'), 0)
})

test('setup creates the first Admin, who can sign in with the chosen password', async () => {
  const result = await runSetup(ADMIN)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Admin account created for first\.admin@example\.com/)
  const admin = await mongoose.connection.db.collection('users').findOne({ email: 'first.admin@example.com' })
  assert.equal(admin.role, 'Admin')
  assert.equal(admin.status, 'Active')
  assert.equal(admin.mustChangePassword, false)
  assert.notEqual(admin.passwordHash, ADMIN.SETUP_ADMIN_PASSWORD)
  const bcrypt = (await import('bcryptjs')).default
  assert.equal(await bcrypt.compare(ADMIN.SETUP_ADMIN_PASSWORD, admin.passwordHash), true)
})

test('running setup again never changes or duplicates existing records', async () => {
  const categories = mongoose.connection.db.collection('categories')
  await categories.updateOne({ key: 'general-support' }, { $set: { name: 'General Support (renamed by the Admin)' } })
  await mongoose.connection.db.collection('settings').updateOne({}, { $set: { autoAssignment: false } })
  const result = await runSetup({ ...ADMIN, SETUP_ADMIN_EMAIL: 'second.admin@example.com' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /An Admin account already exists: none is created/)
  assert.equal(await count('users'), 1)
  assert.equal(await count('categories'), 6)
  assert.equal((await categories.findOne({ key: 'general-support' })).name, 'General Support (renamed by the Admin)')
  assert.equal((await mongoose.connection.db.collection('settings').findOne({})).autoAssignment, false)
})

test('setup refuses weak Admin details and creates nothing', async () => {
  await mongoose.connection.db.collection('users').deleteMany({})
  const result = await runSetup({ ...ADMIN, SETUP_ADMIN_PASSWORD: 'weak' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /The Admin account was not created/)
  assert.equal(await count('users'), 0)
})
