// One shape for every failure: { code, message, details? } with a fitting status.
import multer from 'multer'
import { isDatabaseDown } from '../config/db.js'
import { AppError } from '../lib/errors.js'
import { logger } from '../lib/logger.js'

export function notFoundRoute(req, res) {
  res.status(404).json({ code: 'NOT_FOUND', message: 'This address does not exist.' })
}

const MULTER_MESSAGES = {
  LIMIT_FILE_COUNT: 'Too many files. Please send fewer files at once.',
  LIMIT_UNEXPECTED_FILE: 'A file was sent in a field that does not take files.',
  LIMIT_PART_COUNT: 'The form has too many parts.',
  LIMIT_FIELD_VALUE: 'A form field is too long.',
  LIMIT_FIELD_COUNT: 'The form has too many fields.',
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error)
  const send = (status, code, message, details) => res.status(status).json(details === undefined ? { code, message } : { code, message, details })

  if (error instanceof AppError) {
    if (error.status === 429 && error.details?.retryAfter) res.setHeader('Retry-After', String(error.details.retryAfter))
    return send(error.status, error.code, error.message, error.details)
  }
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') return send(413, 'FILE_TOO_LARGE', 'A file was refused: it is larger than the allowed size.')
    return send(400, 'FILE_REFUSED', MULTER_MESSAGES[error.code] ?? 'The files could not be received.')
  }
  if (error.type === 'entity.parse.failed') return send(400, 'INVALID_JSON', 'The request is not valid JSON.')
  if (error.type === 'entity.too.large') return send(413, 'TOO_LARGE', 'The request is too large.')
  if (error.name === 'CastError') return send(404, 'NOT_FOUND', 'This item was not found.')
  if (error.name === 'VersionError') return send(409, 'NOT_ALLOWED_NOW', 'Someone else changed this at the same moment. The page now shows the latest status.')
  if (error.name === 'ValidationError' && error.errors) {
    const fields = Object.fromEntries(Object.entries(error.errors).map(([key, value]) => [key, value.message]))
    return send(400, 'VALIDATION', 'Please check the form.', { fields })
  }
  if (error.code === 11000) return send(409, 'DUPLICATE', 'This item already exists.')
  if (isDatabaseDown(error)) {
    logger.error('Database unavailable', { requestId: req.id, reason: error.message })
    return send(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable. Please try again in a moment.')
  }
  logger.error('Unexpected error', { requestId: req.id, error, path: req.originalUrl })
  send(500, 'SERVER_ERROR', 'Something went wrong on our side. Please try again.')
}
