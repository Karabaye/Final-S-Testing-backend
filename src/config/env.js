// The configuration of the server, read once from the environment (and backend/.env).
// Secrets live only in .env, which is never committed (see .env.example).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { databaseOf, hasPlaceholders, hostsOf, isAtlasUri, withDatabaseName } from '../lib/mongoUri.js'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const envFile = path.join(ROOT, '.env')
if (fs.existsSync(envFile) && !process.env.SKIP_ENV_FILE) process.loadEnvFile(envFile)

const env = process.env
const production = env.NODE_ENV === 'production'
const test = env.NODE_ENV === 'test'

const integer = (name, fallback, min, max) => {
  const value = env[name] === undefined || env[name] === '' ? fallback : Number(env[name])
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`)
  return value
}

// In development the signing key is created once and kept in a local file (not committed),
// so sessions survive a restart. In production it must be given.
function jwtSecret() {
  if (env.JWT_SECRET) {
    if (env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 characters long.')
    return env.JWT_SECRET
  }
  if (production) throw new Error('JWT_SECRET is required in production.')
  if (test) return crypto.randomBytes(48).toString('hex')
  const file = path.join(ROOT, '.secrets', 'jwt-dev.key')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, crypto.randomBytes(48).toString('hex'), { mode: 0o600 })
  }
  return fs.readFileSync(file, 'utf8').trim()
}

// The database is MongoDB Atlas, given by MONGODB_URI. There is no local default and no
// fallback: a missing or non-Atlas address stops the start with a clear message.
// Tests are the opposite: they run on their own throwaway server and may never use Atlas.
function databaseUri() {
  const uri = (env.MONGODB_URI ?? '').trim()
  if (test) {
    if (!uri) return null // unit tests do not connect
    if (isAtlasUri(uri)) throw new Error('Tests never use MongoDB Atlas: they start their own throwaway database.')
    if (!databaseOf(uri).startsWith('isaiah_it_support_test_')) throw new Error('Test databases must be named isaiah_it_support_test_<random>.')
    return uri
  }
  if (!uri) throw new Error('MONGODB_URI is not set. Put the MongoDB Atlas connection string in backend/.env (see .env.example).')
  if (hasPlaceholders(uri)) throw new Error('MONGODB_URI still contains <db_username>, <db_password> or <cluster>: put the Atlas database user, password and cluster there.')
  if (!isAtlasUri(uri)) throw new Error(`MONGODB_URI must be a MongoDB Atlas connection string (mongodb+srv://...mongodb.net). "${hostsOf(uri)}" is not an Atlas host: local databases are not used.`)
  return withDatabaseName(uri)
}

const emailMode = env.EMAIL_MODE || (test ? 'memory' : env.SMTP_HOST ? 'smtp' : 'log')
if (!['smtp', 'log', 'memory'].includes(emailMode)) throw new Error('EMAIL_MODE must be smtp, log or memory.')
if (production && emailMode !== 'smtp') throw new Error('Production needs EMAIL_MODE=smtp and the SMTP settings.')
// Real email needs a real mail server: never a silent localhost default, never the example text.
if (emailMode === 'smtp') {
  if (!env.SMTP_HOST) throw new Error('EMAIL_MODE=smtp needs SMTP_HOST, the mail server (for Gmail: smtp.gmail.com).')
  if (env.SMTP_USER && !env.SMTP_PASS) throw new Error('SMTP_USER is set but SMTP_PASS is empty: put the mail account\'s password there (for Gmail, an App Password).')
  if (/^<.*>$/.test(env.SMTP_PASS ?? '')) throw new Error('SMTP_PASS still holds the example text <...>: put the mail account\'s password there (for Gmail, an App Password).')
}
// Gmail shows an App Password in groups of four letters; the spaces are not part of it.
const smtpPass = env.SMTP_HOST === 'smtp.gmail.com' ? env.SMTP_PASS?.replace(/\s+/g, '') : env.SMTP_PASS

const appUrl = (env.APP_URL || 'http://localhost:5173').replace(/\/$/, '')

export const config = Object.freeze({
  production,
  test,
  port: integer('PORT', 5001, 1, 65535),
  // MongoDB Atlas (tests: their own throwaway server).
  mongoUri: databaseUri(),
  appUrl,
  // Origins allowed to change data (the website). Requests from anywhere else are refused.
  allowedOrigins: [appUrl, ...(env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean)],
  trustProxy: env.TRUST_PROXY === 'true',
  jwtSecret: jwtSecret(),
  accessTokenMinutes: integer('ACCESS_TOKEN_MINUTES', 15, 1, 60),
  refreshDays: integer('REFRESH_DAYS', 7, 1, 30),
  // Development boxes in the website (sign-in code, reset link, temporary password).
  // Never in production.
  devFields: !production && env.DEV_FIELDS !== 'false',
  email: {
    mode: emailMode,
    from: env.MAIL_FROM || 'Isaiah IT Support <no-reply@isaiahitsupport.local>',
    smtp: {
      host: env.SMTP_HOST,
      port: integer('SMTP_PORT', 587, 1, 65535),
      secure: env.SMTP_SECURE === 'true',
      user: env.SMTP_USER,
      pass: smtpPass,
    },
    retryDelayMs: integer('EMAIL_RETRY_DELAY_MS', test ? 5 : 500, 0, 60000),
  },
  uploadDir: path.resolve(ROOT, env.UPLOAD_DIR || 'uploads'),
  slaSweepSeconds: integer('SLA_SWEEP_SECONDS', 300, 0, 86400),
  aiEngine: (env.AI_ENGINE || 'keyword').toLowerCase(),
  logLevel: env.LOG_LEVEL || (test ? 'error' : 'info'),
})
