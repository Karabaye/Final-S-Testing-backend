// npm run setup: prepares the MongoDB Atlas database (MONGODB_URI) for use. Creates the reference
// data the SRS defines (the six service categories, the default settings) and the first Admin
// account, from the SETUP_ADMIN_* values in .env or from answers typed in. No account or password
// is written in the code. It only adds what is missing: existing records are never changed,
// replaced or deleted, so running it again is safe.
import readline from 'node:readline/promises'
import { config } from '../config/env.js'
import { connectDatabase, disconnectDatabase } from '../config/db.js'
import { databaseOf, hostsOf } from '../lib/mongoUri.js'
import { compact, emailError, passwordIsStrong, phoneError, required } from '../lib/validation.js'
import { User } from '../models/accounts.js'
import { Category } from '../models/tickets.js'
import { loadSettings } from '../services/administration.js'
import { audit } from '../services/audit.js'
import { hashPassword } from '../services/auth.js'
import { CATEGORIES } from './reference.js'

async function ask(questions) {
  if (!process.stdin.isTTY) return {}
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answers = {}
  try {
    for (const [key, label] of questions) answers[key] = (await rl.question(`${label}: `)).trim()
  } finally {
    rl.close()
  }
  return answers
}

async function firstAdmin() {
  if (await User.exists({ role: 'Admin' })) {
    console.log('An Admin account already exists: none is created.')
    return
  }
  const env = process.env
  let data = { fullName: env.SETUP_ADMIN_NAME, email: env.SETUP_ADMIN_EMAIL, phone: env.SETUP_ADMIN_PHONE, password: env.SETUP_ADMIN_PASSWORD }
  if (!data.fullName || !data.email || !data.phone || !data.password) {
    if (!process.stdin.isTTY) {
      console.error('No Admin account was created: run "npm run setup" in a terminal to type the details, or set SETUP_ADMIN_NAME, SETUP_ADMIN_EMAIL, SETUP_ADMIN_PHONE and SETUP_ADMIN_PASSWORD in .env.')
      process.exitCode = 1
      return
    }
    console.log('The first Admin account (password: 8+ characters with upper and lower case, a digit and a special character).')
    data = await ask([
      ['fullName', 'Full name'],
      ['email', 'Email'],
      ['phone', 'Phone'],
      ['password', 'Password'],
    ])
  }
  const errors = compact({
    fullName: required(data.fullName, 'Full name'),
    email: emailError(data.email),
    phone: phoneError(data.phone),
    password: passwordIsStrong(data.password ?? '') ? '' : 'The password does not meet the rules.',
  })
  if (Object.keys(errors).length) {
    console.error('The Admin account was not created:', Object.values(errors).join(' '))
    process.exitCode = 1
    return
  }
  const admin = await User.create({
    fullName: data.fullName.trim(),
    email: data.email.trim().toLowerCase(),
    phone: data.phone.trim(),
    company: 'Isaiah IT Support',
    role: 'Admin',
    status: 'Active',
    passwordHash: await hashPassword(data.password),
    passwordSetAt: new Date(),
    mustChangePassword: false,
  })
  await audit(null, 'User', 'First Admin created', admin.email)
  console.log(`Admin account created for ${admin.email}.`)
}

async function main() {
  console.log(`Database: ${config.test ? 'test server' : 'MongoDB Atlas'} ${hostsOf(config.mongoUri)}, database "${databaseOf(config.mongoUri)}".`)
  await connectDatabase(config.mongoUri)
  try {
    let added = 0
    for (const c of CATEGORIES) {
      const result = await Category.updateOne({ key: c.key }, { $setOnInsert: { ...c, nameLower: c.name.toLowerCase() } }, { upsert: true })
      added += result.upsertedCount
    }
    console.log(`Service categories: ${added} added, ${CATEGORIES.length - added} already there.`)
    await loadSettings()
    console.log('Settings: ready (automatic assignment and classification on).')
    console.log('SLA rules: none yet, so every priority uses 72 hours until the Admin sets them (SRS REQ-4.1).')
    await firstAdmin()
  } finally {
    await disconnectDatabase()
  }
}

main().catch((error) => {
  console.error('Setup failed:', error.message)
  process.exit(1)
})
