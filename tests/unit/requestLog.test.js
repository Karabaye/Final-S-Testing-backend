// The request log stays quiet for routine requests: they are debug lines, while server errors,
// rate limits and slow answers are warnings that show at the default level (info).
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mock, test } from 'node:test'

process.env.NODE_ENV = 'test'
process.env.SKIP_ENV_FILE = '1'
process.env.LOG_LEVEL = 'debug'

const { logger } = await import('../../src/lib/logger.js')
const { requestLog } = await import('../../src/middleware/security.js')

// Runs one request through requestLog and returns the level and message it was logged with.
function logOf(status, { ms = 5 } = {}) {
  const calls = []
  for (const level of ['debug', 'info', 'warn', 'error']) mock.method(logger, level, (message, fields) => calls.push({ level, message, fields }))
  const times = mock.method(process.hrtime, 'bigint', () => 0n)
  const res = Object.assign(new EventEmitter(), { statusCode: status, setHeader() {} })
  requestLog({ method: 'GET', originalUrl: '/api/tickets?page=2' }, res, () => {})
  times.mock.mockImplementation(() => BigInt(ms) * 1_000_000n)
  res.emit('finish')
  mock.restoreAll()
  assert.equal(calls.length, 1)
  return calls[0]
}

test('a routine request is a debug line (hidden at the default level)', () => {
  for (const status of [200, 201, 204, 304, 400, 401, 403, 404]) {
    const { level, message, fields } = logOf(status)
    assert.equal(level, 'debug', `status ${status}`)
    assert.equal(message, 'request')
    assert.equal(fields.path, '/api/tickets')
    assert.equal(fields.status, status)
  }
})

test('server errors, rate limits and slow requests are warnings', () => {
  assert.deepEqual(pick(logOf(500)), ['warn', 'Request failed'])
  assert.deepEqual(pick(logOf(503)), ['warn', 'Request failed'])
  assert.deepEqual(pick(logOf(429)), ['warn', 'Too many requests'])
  assert.deepEqual(pick(logOf(200, { ms: 2500 })), ['warn', 'Slow request'])
  assert.equal(logOf(200, { ms: 2500 }).fields.ms, 2500)
  assert.deepEqual(pick(logOf(200, { ms: 1999 })), ['debug', 'request'])
})

const pick = ({ level, message }) => [level, message]
