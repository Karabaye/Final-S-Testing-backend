// Sessions: a short access token and a refresh token, both in httpOnly cookies that page
// scripts cannot read (REQ-11.4, FT-11.4-03, IT-03).
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { config } from '../config/env.js'
import { AppError } from '../lib/errors.js'
import { RefreshSession } from '../models/accounts.js'

export const ACCESS_COOKIE = 'its_at'
export const REFRESH_COOKIE = 'its_rt'
const REFRESH_PATH = '/api/auth'
// Two calls of the website can renew at the same moment with the same refresh token; the
// second one within this time is not treated as a stolen token.
const REUSE_GRACE_MS = 30_000

export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url')

export function signAccessToken(user) {
  return jwt.sign({ sv: user.sessionVersion ?? 0 }, config.jwtSecret, {
    subject: String(user._id),
    expiresIn: `${config.accessTokenMinutes}m`,
    issuer: 'isaiah-it-support',
    audience: 'website',
    algorithm: 'HS256',
  })
}

// Returns { userId, sessionVersion }, or throws 401 TOKEN_EXPIRED / NOT_SIGNED_IN.
export function verifyAccessToken(token) {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { issuer: 'isaiah-it-support', audience: 'website', algorithms: ['HS256'] })
    return { userId: payload.sub, sessionVersion: payload.sv ?? 0 }
  } catch (error) {
    if (error.name === 'TokenExpiredError') throw new AppError(401, 'TOKEN_EXPIRED', 'Your session needs to be renewed.')
    throw new AppError(401, 'NOT_SIGNED_IN', 'Please sign in to continue.')
  }
}

const cookieBase = () => ({ httpOnly: true, sameSite: 'strict', secure: config.production || config.appUrl.startsWith('https:') })

export async function startSession(res, user, req, family = randomToken(12)) {
  const refreshToken = randomToken(48)
  await RefreshSession.create({
    tokenHash: sha256(refreshToken),
    user: user._id,
    family,
    expiresAt: new Date(Date.now() + config.refreshDays * 86400_000),
    userAgent: String(req.get('user-agent') ?? '').slice(0, 200),
    ip: req.ip ?? '',
  })
  setCookies(res, signAccessToken(user), refreshToken)
}

// The access token itself is valid for ACCESS_TOKEN_MINUTES, but its cookie is kept as long as
// the refresh cookie. If the browser deleted it when the token expired, every call after that
// would look "not signed in" (the refresh cookie is only sent to /api/auth) and the user would
// have to sign in again. Kept, an expired token answers 401 TOKEN_EXPIRED and the website renews
// the session silently, for page calls and the live connection alike (IT-03, FT-11.4-03).
function setCookies(res, accessToken, refreshToken) {
  res.cookie(ACCESS_COOKIE, accessToken, { ...cookieBase(), path: '/', maxAge: config.refreshDays * 86400_000 })
  if (refreshToken) res.cookie(REFRESH_COOKIE, refreshToken, { ...cookieBase(), path: REFRESH_PATH, maxAge: config.refreshDays * 86400_000 })
}

export function clearSessionCookies(res) {
  res.clearCookie(ACCESS_COOKIE, { ...cookieBase(), path: '/' })
  res.clearCookie(REFRESH_COOKIE, { ...cookieBase(), path: REFRESH_PATH })
}

// Renews the session: the refresh token is used once and replaced. Using a replaced token
// again (after the grace time) ends every session of that family: it was probably stolen.
// loadUser(userId) returns the active user or null.
export async function renewSession(req, res, loadUser) {
  const token = req.cookies?.[REFRESH_COOKIE]
  const ended = () => {
    clearSessionCookies(res)
    return new AppError(401, 'NOT_SIGNED_IN', 'Your session has ended. Please sign in again.')
  }
  if (!token) throw ended()
  const session = await RefreshSession.findOne({ tokenHash: sha256(token) })
  if (!session || session.expiresAt <= new Date()) throw ended()
  const user = await loadUser(session.user)
  if (!user) {
    await RefreshSession.deleteMany({ user: session.user })
    throw ended()
  }
  if (session.revokedAt) {
    if (session.replacedAt && Date.now() - session.replacedAt.getTime() < REUSE_GRACE_MS) {
      setCookies(res, signAccessToken(user)) // the newer refresh token is already in the browser
      return user
    }
    await RefreshSession.deleteMany({ family: session.family })
    throw ended()
  }
  const now = new Date()
  session.revokedAt = now
  session.replacedAt = now
  await session.save()
  await startSession(res, user, req, session.family)
  return user
}

export async function endSession(req, res) {
  const token = req.cookies?.[REFRESH_COOKIE]
  if (token) await RefreshSession.deleteOne({ tokenHash: sha256(token) })
  clearSessionCookies(res)
}

// Ends every session of a person (password reset, account stopped or deleted).
export async function endAllSessions(userId) {
  await RefreshSession.deleteMany({ user: userId })
}
