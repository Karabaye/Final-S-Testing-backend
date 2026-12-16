// Protections on every request (REQ-11.4).
import crypto from 'node:crypto'
import { config } from '../config/env.js'
import { assertNoOperators } from '../lib/clean.js'
import { AppError } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { clientIp, createLimiter } from '../lib/rateLimit.js'

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])
// Slower than this, a request is logged as a warning (a sign-in takes about 1.6 s over Atlas).
const SLOW_REQUEST_MS = 2000

// Changes must come from the website: the session cookies are SameSite=Strict, the Origin
// (when the browser sends it) must be the website's, and a custom header must be present,
// which a form or a link from another site cannot add (CSRF).
export function sameOrigin(req, res, next) {
  if (SAFE.has(req.method)) return next()
  const origin = req.get('origin')
  if (origin && !config.allowedOrigins.includes(origin)) throw new AppError(403, 'FORBIDDEN_ORIGIN', 'This request is not allowed from another website.')
  if (req.get('x-requested-with') !== 'fetch') throw new AppError(403, 'FORBIDDEN_ORIGIN', 'This request is not allowed.')
  next()
}

// MongoDB operators ($gt, $where...) and dotted keys are refused in the body and the
// query string (FT-11.4-02).
export function rejectOperators(req, res, next) {
  assertNoOperators(req.body)
  assertNoOperators(req.query)
  assertNoOperators(req.params)
  next()
}

// A general limit per address, against floods of requests.
const general = createLimiter({ windowMs: 60_000, max: 600, message: 'Too many requests. Please slow down and try again in a minute.', code: 'TOO_MANY_REQUESTS' })
export function generalLimit(req, res, next) {
  if (!config.test) general.take(clientIp(req))
  next()
}

// A short id for each request (in the logs and in the answer header) and one log line.
export function requestLog(req, res, next) {
  const started = process.hrtime.bigint()
  req.id = crypto.randomBytes(6).toString('hex')
  res.setHeader('X-Request-Id', req.id)
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    // Routine requests are debug lines (shown with LOG_LEVEL=debug). Server errors, rate limits
    // and slow answers are warnings, so they still show at the default level.
    const status = res.statusCode
    let level = 'debug'
    let message = 'request'
    if (status >= 500) [level, message] = ['warn', 'Request failed']
    else if (status === 429) [level, message] = ['warn', 'Too many requests']
    else if (ms >= SLOW_REQUEST_MS) [level, message] = ['warn', 'Slow request']
    logger[level](message, {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status,
      ms: Math.round(ms),
      userId: req.user ? String(req.user._id) : undefined,
    })
  })
  next()
}
