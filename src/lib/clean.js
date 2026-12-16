// Cleaning of incoming data (REQ-11.4, FT-11.4-02, DEF-08).
import { AppError } from './errors.js'

// Free text is stored without HTML: script and style blocks are removed with their content,
// other tags are removed and their text is kept. "a < b" stays as it is (not a tag).
export function cleanText(value) {
  return String(value ?? '')
    .replace(/<\s*(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*\/?\s*[a-z][^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replaceAll('\u0000', '')
    .trim()
}

// Keys that MongoDB reads as operators ($gt, $where...) or paths (a.b) are refused anywhere in
// the body or the query string, so nothing a user sends can change a database query.
export function assertNoOperators(value, depth = 0) {
  if (depth > 20) throw new AppError(400, 'INVALID_INPUT', 'The request is too deeply nested.')
  if (Array.isArray(value)) {
    for (const item of value) assertNoOperators(item, depth + 1)
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new AppError(400, 'INVALID_INPUT', 'The request contains a field name that is not allowed.')
      }
      assertNoOperators(item, depth + 1)
    }
  }
}
