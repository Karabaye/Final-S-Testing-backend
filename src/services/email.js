// Email (REQ-6.5): sign-in codes, welcome messages with a temporary password, reset links,
// admin reset notices and request rejections. Every delivery is recorded (IT-02); a failed
// delivery is tried twice more, logged, and reported to the caller (IT-16).
import nodemailer from 'nodemailer'
import { config } from '../config/env.js'
import { AppError } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { EmailDelivery } from '../models/system.js'

const RETRIES = 2
const SYSTEM = 'Isaiah IT Support'

// Emails sent while the tests run (EMAIL_MODE=memory).
export const outbox = []

let transport = null
function getTransport() {
  if (transport) return transport
  if (config.email.mode === 'smtp') {
    const { host, port, secure, user, pass } = config.email.smtp
    transport = nodemailer.createTransport({ host, port, secure, auth: user ? { user, pass } : undefined, connectionTimeout: 10_000, greetingTimeout: 10_000 })
  } else {
    transport = nodemailer.createTransport({ jsonTransport: true })
  }
  return transport
}

// For the tests: replace the transport (for example one that fails).
export function setTransportForTests(replacement) {
  transport = replacement
}

const line = (text) => `${text}\n`
const TEMPLATES = {
  signInCode: ({ name, code, minutes }) => ({
    subject: `Your ${SYSTEM} sign-in code`,
    text:
      line(`Hello ${name},`) +
      line('') +
      line(`Your sign-in code is ${code}.`) +
      line(`It works once, for ${minutes} minutes. If you did not try to sign in, change your password.`),
  }),
  welcome: ({ name, email, password, url }) => ({
    subject: `Your ${SYSTEM} account`,
    text:
      line(`Hello ${name},`) +
      line('') +
      line(`An account was created for you at ${SYSTEM}.`) +
      line(`Email: ${email}`) +
      line(`Temporary password: ${password}`) +
      line('') +
      // The link stands alone on its line: a full stop after it would become part of it (BUG-03).
      line('Sign in here. You will be asked to choose your own password first:') +
      line(url),
  }),
  passwordReset: ({ name, url, minutes }) => ({
    subject: `Reset your ${SYSTEM} password`,
    text:
      line(`Hello ${name},`) +
      line('') +
      line(`Open this link to choose a new password: ${url}`) +
      line(`The link works once, for ${minutes} minutes. If you did not ask for it, you can ignore this email.`),
  }),
  adminReset: ({ name, password, url }) => ({
    subject: `Your ${SYSTEM} password was reset`,
    text:
      line(`Hello ${name},`) +
      line('') +
      line(`An administrator reset your password. Your temporary password is: ${password}`) +
      line('Sign in here and choose a new password:') +
      line(url),
  }),
  requestRejected: ({ name, reason }) => ({
    subject: `Your ${SYSTEM} account request`,
    text:
      line(`Hello ${name},`) +
      line('') +
      line('We are sorry: your account request was not approved.') +
      line(`Reason: ${reason}`),
  }),
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Sends one email. Returns { ok, attempts }. With { required: true } a failure throws 503,
// for emails the person is waiting for (the sign-in code).
export async function sendEmail(template, to, data, { required = false } = {}) {
  const { subject, text } = TEMPLATES[template](data)
  let attempts = 0
  let lastError = null
  for (; attempts <= RETRIES; ) {
    attempts += 1
    try {
      const info = await getTransport().sendMail({ from: config.email.from, to, subject, text })
      if (config.email.mode === 'memory') outbox.push({ to, template, subject, text, data })
      if (config.email.mode === 'log') logger.info('Email sent (log mode)', { to, template, subject })
      await record({ to, template, subject, status: 'sent', attempts, messageId: info.messageId ?? null })
      return { ok: true, attempts }
    } catch (error) {
      lastError = error
      logger.warn('Email attempt failed', { to, template, attempt: attempts, reason: error.message })
      if (attempts <= RETRIES) await wait(config.email.retryDelayMs * attempts)
    }
  }
  await record({ to, template, subject, status: 'failed', attempts, error: lastError?.message ?? 'Unknown error' })
  logger.error('Email not delivered', { to, template, attempts, reason: lastError?.message })
  if (required) throw new AppError(503, 'EMAIL_FAILED', 'We could not send the email. Please try again in a few minutes.')
  return { ok: false, attempts }
}

async function record(fields) {
  try {
    await EmailDelivery.create(fields)
  } catch (error) {
    logger.error('Email record failed', { error })
  }
}
