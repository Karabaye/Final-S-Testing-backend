// Limits on repeated attempts (REQ-11.4, FT-11.4-01). Counts are kept in memory: enough for
// one server process; several processes would share them in a store such as Redis.
import { AppError } from './errors.js'

export function createLimiter({ windowMs, max, message, code = 'TOO_MANY_ATTEMPTS' }) {
  const hits = new Map() // key -> { count, resetAt }

  const entry = (key) => {
    const now = Date.now()
    let item = hits.get(key)
    if (!item || item.resetAt <= now) {
      item = { count: 0, resetAt: now + windowMs }
      hits.set(key, item)
    }
    return item
  }

  // Removes old entries now and then, so the map does not grow without end.
  const timer = setInterval(() => {
    const now = Date.now()
    for (const [key, item] of hits) if (item.resetAt <= now) hits.delete(key)
  }, Math.min(windowMs, 60_000))
  timer.unref()

  return {
    // Refuses when the key already used all its attempts in the window.
    check(key) {
      const item = entry(key)
      if (item.count >= max) {
        const retryAfter = Math.ceil((item.resetAt - Date.now()) / 1000)
        throw new AppError(429, code, message, { retryAfter })
      }
    },
    hit(key) {
      entry(key).count += 1
    },
    // Counts the attempt and refuses it when it is over the limit.
    take(key) {
      this.check(key)
      this.hit(key)
    },
    reset(key) {
      hits.delete(key)
    },
    clear() {
      hits.clear()
    },
  }
}

export const clientIp = (req) => req.ip || req.socket?.remoteAddress || 'unknown'
