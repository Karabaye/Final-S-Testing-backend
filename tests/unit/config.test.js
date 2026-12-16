// The configuration: the database connection string (MongoDB Atlas only, never in tests) and the
// production safety checks. Each configuration case runs in its own process, because the
// configuration is read once. None of these cases connects to a database.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hasPlaceholders, hostsOf, isAtlasUri, withDatabaseName } from '../../src/lib/mongoUri.js'

const ENV_FILE = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/config/env.js')).href
const ATLAS = 'mongodb+srv://appuser:secret@cluster0.abcde.mongodb.net/?retryWrites=true&w=majority&compressors=zlib'
const KEY = 'x'.repeat(40)

function loadConfig(env) {
  const script = `import(${JSON.stringify(ENV_FILE)}).then(({ config }) => console.log(JSON.stringify({ mongoUri: config.mongoUri, devFields: config.devFields, email: config.email.mode, smtpPass: config.email.smtp.pass })), (e) => { console.error(e.message); process.exit(3) })`
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MONGODB_URI|JWT_SECRET|EMAIL_MODE|SMTP_|DEV_FIELDS|NODE_ENV)/.test(key)))
  const result = spawnSync(process.execPath, ['-e', script], { env: { ...clean, SKIP_ENV_FILE: '1', ...env }, encoding: 'utf8' })
  return result.status === 0 ? { config: JSON.parse(result.stdout) } : { error: result.stderr.trim() }
}

test('an Atlas connection string without a database name uses the application database, not "test"', () => {
  assert.equal(withDatabaseName(ATLAS), 'mongodb+srv://appuser:secret@cluster0.abcde.mongodb.net/isaiah_it_support?retryWrites=true&w=majority&compressors=zlib')
  assert.equal(withDatabaseName('mongodb+srv://u:p@cluster0.abcde.mongodb.net'), 'mongodb+srv://u:p@cluster0.abcde.mongodb.net/isaiah_it_support')
  assert.equal(withDatabaseName('mongodb+srv://u:p@cluster0.abcde.mongodb.net/other_db?w=majority'), 'mongodb+srv://u:p@cluster0.abcde.mongodb.net/other_db?w=majority')
})

test('only MongoDB Atlas hosts count as Atlas', () => {
  assert.equal(isAtlasUri(ATLAS), true)
  assert.equal(isAtlasUri('mongodb://ac-1-shard-00-00.abcde.mongodb.net:27017,ac-1-shard-00-01.abcde.mongodb.net:27017/db?ssl=true'), true)
  for (const uri of ['mongodb://127.0.0.1:27017/isaiah_it_support', 'mongodb://localhost/isaiah_it_support', 'mongodb://db.example.com/x', 'mongodb+srv://u:p@mongodb.net.evil.com/x', 'not a uri']) {
    assert.equal(isAtlasUri(uri), false, uri)
  }
})

test('the log shows the database hosts but never the user name or the password', () => {
  assert.equal(hostsOf('mongodb+srv://user:p%40ss@cluster0.abcde.mongodb.net/?x=1'), 'cluster0.abcde.mongodb.net')
  assert.equal(hasPlaceholders('mongodb+srv://<db_username>:<db_password>@cluster0.abcde.mongodb.net/'), true)
  assert.equal(hasPlaceholders(ATLAS), false)
})

test('the application refuses to start without MONGODB_URI (no local fallback)', () => {
  const { error } = loadConfig({ NODE_ENV: 'development', JWT_SECRET: KEY })
  assert.match(error, /MONGODB_URI is not set/)
})

test('the application refuses a local database', () => {
  for (const uri of ['mongodb://127.0.0.1:27017/isaiah_it_support?replicaSet=rs0', 'mongodb://localhost/isaiah_it_support']) {
    const { error } = loadConfig({ NODE_ENV: 'development', JWT_SECRET: KEY, MONGODB_URI: uri })
    assert.match(error, /not an Atlas host: local databases are not used/)
  }
})

test('the application refuses the example text of .env.example', () => {
  const { error } = loadConfig({ NODE_ENV: 'development', JWT_SECRET: KEY, MONGODB_URI: 'mongodb+srv://<db_username>:<db_password>@cluster0.abcde.mongodb.net/' })
  assert.match(error, /still contains <db_username>/)
})

test('development and production use the Atlas string, with the application database', () => {
  for (const NODE_ENV of ['development', 'production']) {
    const { config, error } = loadConfig({ NODE_ENV, JWT_SECRET: KEY, EMAIL_MODE: NODE_ENV === 'production' ? 'smtp' : 'log', SMTP_HOST: 'smtp.example.com', MONGODB_URI: ATLAS })
    assert.equal(error, undefined)
    assert.equal(config.mongoUri, withDatabaseName(ATLAS))
  }
})

test('tests can never use MongoDB Atlas', () => {
  const { error } = loadConfig({ NODE_ENV: 'test', MONGODB_URI: 'mongodb+srv://u:p@cluster0.abcde.mongodb.net/isaiah_it_support_test_1' })
  assert.match(error, /Tests never use MongoDB Atlas/)
  const named = loadConfig({ NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1:40000/isaiah_it_support?replicaSet=testset' })
  assert.match(named.error, /Test databases must be named isaiah_it_support_test_/)
})

test('production refuses to start without a signing key', () => {
  const { error } = loadConfig({ NODE_ENV: 'production', EMAIL_MODE: 'smtp', SMTP_HOST: 'smtp.example.com', MONGODB_URI: ATLAS })
  assert.match(error, /JWT_SECRET is required in production/)
})

test('production refuses a signing key shorter than 32 characters', () => {
  const { error } = loadConfig({ NODE_ENV: 'production', EMAIL_MODE: 'smtp', SMTP_HOST: 'smtp.example.com', JWT_SECRET: 'short', MONGODB_URI: ATLAS })
  assert.match(error, /at least 32 characters/)
})

test('production refuses to start without real email (SMTP)', () => {
  const { error } = loadConfig({ NODE_ENV: 'production', JWT_SECRET: KEY, EMAIL_MODE: 'log', MONGODB_URI: ATLAS })
  assert.match(error, /Production needs EMAIL_MODE=smtp/)
})

test('production never shows the development boxes, even when DEV_FIELDS=true', () => {
  const { config, error } = loadConfig({ NODE_ENV: 'production', JWT_SECRET: KEY, EMAIL_MODE: 'smtp', SMTP_HOST: 'smtp.example.com', DEV_FIELDS: 'true', MONGODB_URI: ATLAS })
  assert.equal(error, undefined)
  assert.equal(config.devFields, false)
  assert.equal(config.email, 'smtp')
})

test('real email (smtp) refuses a missing mail server or an unfinished password, instead of using localhost', () => {
  const base = { NODE_ENV: 'development', EMAIL_MODE: 'smtp', MONGODB_URI: ATLAS }
  assert.match(loadConfig(base).error, /EMAIL_MODE=smtp needs SMTP_HOST/)
  assert.match(loadConfig({ ...base, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'sender@example.com' }).error, /SMTP_PASS is empty/)
  assert.match(loadConfig({ ...base, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'sender@example.com', SMTP_PASS: '<gmail_app_password>' }).error, /SMTP_PASS still holds the example text/)
  const { config, error } = loadConfig({ ...base, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'sender@example.com', SMTP_PASS: 'abcd efgh ijkl mnop' })
  assert.equal(error, undefined)
  assert.equal(config.email, 'smtp')
  assert.equal(config.smtpPass, 'abcdefghijklmnop', 'the spaces Gmail shows in an App Password are removed')
  assert.equal(loadConfig({ ...base, SMTP_HOST: 'smtp.example.com', SMTP_USER: 'u', SMTP_PASS: 'with space' }).config.smtpPass, 'with space', 'other servers keep the password as typed')
})
