// Sign-in, sessions, passwords and account requests (REQ-1.1, 1.5, 1.6).
import { Router } from 'express'
import { AppError } from '../lib/errors.js'
import { clientIp, createLimiter } from '../lib/rateLimit.js'
import { auth } from '../middleware/auth.js'
import { User } from '../models/accounts.js'
import { submitRequest } from '../services/accountRequests.js'
import * as authService from '../services/auth.js'
import { ACCESS_COOKIE, REFRESH_COOKIE, clearSessionCookies, endSession, renewSession, startSession, verifyAccessToken } from '../services/tokens.js'
import { config } from '../config/env.js'

const router = Router()
const requestLimit = createLimiter({ windowMs: 3600_000, max: 20, message: 'Too many account requests from this network. Please try again later.' })
const codeLimit = createLimiter({ windowMs: 15 * 60_000, max: 60, message: 'Too many attempts. Please wait a few minutes and try again.' })

router.post('/auth/login', async (req, res) => {
  res.json(await authService.login(req.body ?? {}, clientIp(req)))
})

router.post('/auth/verify-code', async (req, res) => {
  if (!config.test) codeLimit.take(clientIp(req))
  const user = await authService.verifyCode(req.body ?? {})
  await startSession(res, user, req)
  res.json({ user: authService.publicUser(user) })
})

router.post('/auth/resend-code', async (req, res) => {
  res.json(await authService.resendCode(req.body ?? {}))
})

// Who is signed in? Called when the website opens. Nobody: { user: null }. An expired access
// token with a refresh cookie: 401 TOKEN_EXPIRED, so the website renews and asks again.
router.get('/auth/session', async (req, res) => {
  const token = req.cookies?.[ACCESS_COOKIE]
  if (!token) {
    if (req.cookies?.[REFRESH_COOKIE]) throw new AppError(401, 'TOKEN_EXPIRED', 'Your session needs to be renewed.')
    return res.json({ user: null })
  }
  let claims
  try {
    claims = verifyAccessToken(token)
  } catch (error) {
    if (error.code === 'TOKEN_EXPIRED') throw error
    clearSessionCookies(res)
    return res.json({ user: null })
  }
  const user = await User.findById(claims.userId)
  if (!user || user.status !== 'Active' || (user.sessionVersion ?? 0) !== claims.sessionVersion) {
    clearSessionCookies(res)
    return res.json({ user: null })
  }
  res.json({ user: authService.publicUser(user) })
})

// Silent renewal (IT-03): the refresh token is used once and replaced.
router.post('/auth/refresh', async (req, res) => {
  await renewSession(req, res, async (id) => {
    const user = await User.findById(id)
    return user && user.status === 'Active' ? user : null
  })
  res.json({ ok: true })
})

router.post('/auth/logout', async (req, res) => {
  await endSession(req, res)
  res.json({ ok: true })
})

router.post('/auth/forgot-password', async (req, res) => {
  res.json(await authService.forgotPassword(req.body ?? {}, clientIp(req)))
})

router.post('/auth/reset-password', async (req, res) => {
  res.json(await authService.resetPassword(req.body ?? {}))
})

router.post('/auth/change-temporary-password', auth({ allowTemporaryPassword: true }), async (req, res) => {
  const user = await authService.changeTemporaryPassword(req.user, req.body ?? {})
  res.json({ user: authService.publicUser(user) })
})

// A visitor asks for an account (REQ-1.1).
router.post('/account-requests', async (req, res) => {
  if (!config.test) requestLimit.take(clientIp(req))
  res.status(201).json(await submitRequest(req.body ?? {}))
})

export default router
