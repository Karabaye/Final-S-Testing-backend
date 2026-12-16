// One JSON line per event. Never log passwords, codes, tokens or cookies.
import { config } from '../config/env.js'

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const threshold = LEVELS[config.logLevel] ?? LEVELS.info

function write(level, message, fields = {}) {
  if (LEVELS[level] < threshold) return
  const line = { time: new Date().toISOString(), level, message, ...fields }
  if (fields.error instanceof Error) line.error = { name: fields.error.name, message: fields.error.message, stack: fields.error.stack }
  const text = JSON.stringify(line)
  if (level === 'error' || level === 'warn') process.stderr.write(`${text}\n`)
  else process.stdout.write(`${text}\n`)
}

export const logger = {
  debug: (message, fields) => write('debug', message, fields),
  info: (message, fields) => write('info', message, fields),
  warn: (message, fields) => write('warn', message, fields),
  error: (message, fields) => write('error', message, fields),
}
