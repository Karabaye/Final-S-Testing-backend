// Sign-in with a password and an emailed code, sessions and passwords (REQ-1.5, 1.6).
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import { config } from '../config/env.js'
import { AppError } from '../lib/errors.js'
import { createLimiter } from '../lib/rateLimit.js'
import { passwordIsStrong, text } from '../lib/validation.js'
import { LoginChallenge, PasswordReset, User } from '../models/accounts.js'
import { endLiveSessions } from '../realtime/hub.js'
import { audit } from './audit.js'
import { sendEmail } from './email.js'
import { fileUrl } from './files.js'
import { endAllSessions, randomToken, sha256 } from './tokens.js'

export const CODE_MINUTES = 10
export const RESEND_SECONDS = 60
export const MAX_TRIES = 5
export const MAX_CODES = 5
export const RESET_MINUTES = 30
const BCRYPT_ROUNDS = config.test ? 4 : 12 // fewer rounds only to keep the tests fast

// FT-11.4-01: 10 failed sign-ins for one email (30 from one address) in 15 minutes; the next
// attempt is refused until the window ends.
const LIMIT_MESSAGE = 'Too many failed sign-in attempts. Please wait 15 minutes and try again.'
export const failedByEmail = createLimiter({ windowMs: 15 * 60_000, max: 10, message: LIMIT_MESSAGE })
export const failedByIp = createLimiter({ windowMs: 15 * 60_000, max: 30, message: LIMIT_MESSAGE })
const forgotByIp = createLimiter({ windowMs: 15 * 60_000, max: 10, message: 'Too many requests. Please wait a few minutes and try again.' })

// Compared when the email is unknown, so the answer takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), BCRYPT_ROUNDS)

export const hashPassword = (password) => bcrypt.hash(password, BCRYPT_ROUNDS)
export const checkPassword = (password, hash) => bcrypt.compare(String(password ?? ''), hash || DUMMY_HASH)

// UT-20: a 6-digit code from 100000 to 999999, from a secure random source.
export const makeCode = () => String(crypto.randomInt(100000, 1000000))
export const maskEmail = (email) => `${email[0]}***${email.slice(email.indexOf('@'))}`
const secondsLeft = (date) => Math.max(0, Math.ceil((date.getTime() - Date.now()) / 1000))

// A temporary password that meets the password rules (upper, lower, digit, special).
export function makeTemporaryPassword() {
  const pick = (chars) => chars[crypto.randomInt(chars.length)]
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lower = 'abcdefghijkmnpqrstuvwxyz'
  const digits = '23456789'
  const special = '!@#$%&*?'
  const all = upper + lower + digits + special
  const chars = [pick(upper), pick(lower), pick(digits), pick(special), ...Array.from({ length: 8 }, () => pick(all))]
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

// What the browser may know about the signed-in person (never the password hash).
export const publicUser = (user) =>
  user && {
    id: String(user._id),
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
    company: user.company,
    role: user.role,
    photoUrl: fileUrl(user.photo),
    mustChangePassword: user.mustChangePassword,
  }

const assertStrong = (password) => {
  if (!passwordIsStrong(password)) throw new AppError(400, 'WEAK_PASSWORD', 'The password does not meet all the rules.')
}

async function issueCode(challenge, user) {
  const code = makeCode()
  challenge.codeHash = sha256(`${challenge.publicId}:${code}`)
  challenge.expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000)
  challenge.resendAt = new Date(Date.now() + RESEND_SECONDS * 1000)
  challenge.tries = 0
  challenge.removeAt = new Date(Date.now() + 60 * 60_000)
  await challenge.save()
  // The person is waiting for this email: if it cannot be sent, the sign-in says so (IT-16).
  await sendEmail('signInCode', user.email, { name: user.fullName, code, minutes: CODE_MINUTES }, { required: true })
  return code
}

const loginInfo = (challenge, user, code) => ({
  sessionId: challenge.publicId,
  maskedEmail: maskEmail(user.email),
  expiresInSeconds: secondsLeft(challenge.expiresAt),
  resendInSeconds: secondsLeft(challenge.resendAt),
  ...(config.devFields ? { devCode: code } : {}),
})

// Step 1: email and password. The same message for an unknown email and a wrong password.
export async function login(body, ip) {
  const email = text(body.email, { field: 'email' }).toLowerCase()
  const password = typeof body.password === 'string' ? body.password : ''
  failedByIp.check(ip)
  failedByEmail.check(email)
  const user = email ? await User.findOne({ email }) : null
  const ok = await checkPassword(password, user?.passwordHash)
  if (!user || !ok) {
    failedByIp.hit(ip)
    failedByEmail.hit(email)
    await audit(null, 'Sign-in', 'Failed sign-in', email.slice(0, 254), 'Wrong email or password')
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.')
  }
  // Only after a correct password: a suspended or deactivated account cannot sign in (REQ-1.4).
  if (user.status !== 'Active') throw new AppError(403, 'ACCOUNT_INACTIVE', 'This account is not active. Please contact Isaiah IT Support.')
  failedByEmail.reset(email)
  await LoginChallenge.deleteMany({ user: user._id })
  const challenge = new LoginChallenge({ publicId: randomToken(24), user: user._id, codeHash: 'pending', expiresAt: new Date(), resendAt: new Date(), removeAt: new Date() })
  const code = await issueCode(challenge, user)
  return loginInfo(challenge, user, code)
}

async function findChallenge(sessionId) {
  const publicId = text(sessionId, { field: 'sessionId' })
  const challenge = publicId ? await LoginChallenge.findOne({ publicId }) : null
  if (!challenge) throw new AppError(401, 'SESSION_ENDED', 'This sign-in has ended. Please sign in again.')
  return challenge
}

// Step 2: the 6-digit code. 5 tries per code (UT-17); the code works once (UT-21).
export async function verifyCode(body) {
  const challenge = await findChallenge(body.sessionId)
  const code = text(body.code, { field: 'code' })
  if (Date.now() >= challenge.expiresAt.getTime()) throw new AppError(400, 'CODE_EXPIRED', 'This code has expired. Please request a new code.')
  const expected = Buffer.from(challenge.codeHash, 'hex')
  const given = Buffer.from(sha256(`${challenge.publicId}:${code}`), 'hex')
  if (!/^\d{6}$/.test(code) || !crypto.timingSafeEqual(expected, given)) {
    // Counted atomically, so tries sent at the same moment cannot pass the limit.
    const updated = await LoginChallenge.findOneAndUpdate({ _id: challenge._id }, { $inc: { tries: 1 } }, { returnDocument: 'after' })
    if (!updated || updated.tries >= MAX_TRIES) {
      await LoginChallenge.deleteOne({ _id: challenge._id })
      throw new AppError(401, 'SESSION_ENDED', 'Too many wrong codes. Please sign in again.')
    }
    const left = MAX_TRIES - updated.tries
    throw new AppError(400, 'CODE_WRONG', `That code is not correct. You have ${left} ${left === 1 ? 'try' : 'tries'} left.`)
  }
  // Single use: only the request that removes the challenge signs in.
  const removed = await LoginChallenge.findOneAndDelete({ _id: challenge._id, codeHash: challenge.codeHash })
  if (!removed) throw new AppError(401, 'SESSION_ENDED', 'This sign-in has ended. Please sign in again.')
  const user = await User.findById(challenge.user)
  if (!user || user.status !== 'Active') throw new AppError(403, 'ACCOUNT_INACTIVE', 'This account is not active. Please contact Isaiah IT Support.')
  user.lastSignInAt = new Date()
  await user.save()
  await audit(user, 'Sign-in', 'Signed in', user.email)
  return user
}

export async function resendCode(body) {
  const challenge = await findChallenge(body.sessionId)
  if (Date.now() < challenge.resendAt.getTime()) throw new AppError(429, 'TOO_SOON', 'Please wait before you ask for another code.', { retryAfter: secondsLeft(challenge.resendAt) })
  if (challenge.issuedCount >= MAX_CODES) {
    await LoginChallenge.deleteOne({ _id: challenge._id })
    throw new AppError(401, 'SESSION_ENDED', 'Too many codes were requested. Please sign in again.')
  }
  const user = await User.findById(challenge.user)
  if (!user || user.status !== 'Active') {
    await LoginChallenge.deleteOne({ _id: challenge._id })
    throw new AppError(401, 'SESSION_ENDED', 'This sign-in has ended. Please sign in again.')
  }
  challenge.issuedCount += 1
  const code = await issueCode(challenge, user)
  return loginInfo(challenge, user, code)
}

// Always the same answer, so nobody can find out which emails have an account.
export async function forgotPassword(body, ip) {
  forgotByIp.take(ip)
  const email = text(body.email, { field: 'email' }).toLowerCase()
  const user = email ? await User.findOne({ email, status: 'Active' }) : null
  let token = null
  if (user) {
    token = randomToken(32)
    await PasswordReset.create({
      tokenHash: sha256(token),
      user: user._id,
      expiresAt: new Date(Date.now() + RESET_MINUTES * 60_000),
      removeAt: new Date(Date.now() + 24 * 3600_000),
    })
    const url = `${config.appUrl}/reset-password#token=${encodeURIComponent(token)}`
    await sendEmail('passwordReset', user.email, { name: user.fullName, url, minutes: RESET_MINUTES })
    await audit(user, 'User', 'Password reset link sent', user.email)
  }
  return { ok: true, ...(config.devFields && token ? { devResetToken: token } : {}) }
}

// The link works once, for 30 minutes. Every other link, unfinished sign-in and session of the
// person ends.
export async function resetPassword(body) {
  const token = text(body.token, { field: 'token' })
  const reset = token ? await PasswordReset.findOne({ tokenHash: sha256(token) }) : null
  if (!reset || reset.usedAt || reset.expiresAt <= new Date()) {
    throw new AppError(400, 'INVALID_TOKEN', 'This reset link is not valid any more. Please ask for a new one.')
  }
  assertStrong(body.newPassword)
  const user = await User.findById(reset.user)
  if (!user || user.status !== 'Active') throw new AppError(400, 'INVALID_TOKEN', 'This reset link is not valid any more. Please ask for a new one.')
  const used = await PasswordReset.findOneAndUpdate({ _id: reset._id, usedAt: null }, { usedAt: new Date() })
  if (!used) throw new AppError(400, 'INVALID_TOKEN', 'This reset link is not valid any more. Please ask for a new one.')
  user.passwordHash = await hashPassword(body.newPassword)
  user.passwordSetAt = new Date()
  user.mustChangePassword = false
  user.sessionVersion = (user.sessionVersion ?? 0) + 1
  await user.save()
  await Promise.all([PasswordReset.deleteMany({ user: user._id }), LoginChallenge.deleteMany({ user: user._id }), endAllSessions(user._id)])
  endLiveSessions(user._id)
  failedByEmail.reset(user.email)
  await audit(user, 'User', 'Password reset with a link', user.email)
  // The account is named so the page can say whose password changed, even when someone
  // else is signed in in the same browser (BUG-04). Only the holder of the emailed link sees it.
  return { ok: true, email: user.email }
}

// First sign-in with a temporary password (FT-1.6-02).
export async function changeTemporaryPassword(user, body) {
  if (!user.mustChangePassword) throw new AppError(400, 'NOT_TEMPORARY', 'Your password was already changed. Use the Profile page to change it again.')
  assertStrong(body.newPassword)
  if (await checkPassword(body.newPassword, user.passwordHash)) {
    throw new AppError(400, 'SAME_PASSWORD', 'The new password must be different from the temporary password.')
  }
  user.passwordHash = await hashPassword(body.newPassword)
  user.passwordSetAt = new Date()
  user.mustChangePassword = false
  await user.save()
  await audit(user, 'User', 'Temporary password changed', user.email)
  return user
}

// Profile page: the current password is needed (REQ-1.6).
export async function changePassword(user, body) {
  if (!(await checkPassword(body.currentPassword, user.passwordHash))) throw new AppError(400, 'WRONG_PASSWORD', 'Your current password is not correct.')
  assertStrong(body.newPassword)
  if (await checkPassword(body.newPassword, user.passwordHash)) {
    throw new AppError(400, 'SAME_PASSWORD', 'The new password must be different from the current password.')
  }
  user.passwordHash = await hashPassword(body.newPassword)
  user.passwordSetAt = new Date()
  await user.save()
  await audit(user, 'User', 'Password changed', user.email)
}
