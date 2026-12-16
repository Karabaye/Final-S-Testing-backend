// The checks of the website (frontend/src/utils/validators.js), repeated on the server with the
// same messages, plus the rules of the domain (statuses, roles, skills...).
import { AppError } from './errors.js'

export const TICKET_STATUSES = ['New', 'Pending Assignment', 'Assigned', 'In Progress', 'Pending Escalation', 'Escalated', 'Resolved', 'Closed']
export const UNASSIGNED = ['New', 'Pending Assignment']
export const OPEN_WORK = ['Assigned', 'In Progress', 'Pending Escalation', 'Escalated']
export const OPEN = [...UNASSIGNED, ...OPEN_WORK]
export const URGENCIES = ['Low', 'Medium', 'High']
export const PRIORITIES = ['Low', 'Medium', 'High', 'Critical']
export const SEVERITIES = ['Low', 'Medium', 'High', 'Critical']
export const SLA_STATUSES = ['On Track', 'At Risk', 'Breached']
export const ROLES = ['End-User', 'Technician', 'Manager', 'Admin']
export const STAFF_ROLES = ['Technician', 'Manager', 'Admin']
export const ACCOUNT_STATUSES = ['Active', 'Suspended', 'Deactivated']
export const SAFETY_STATUSES = ['Normal', 'Flagged', 'Under Review', 'Suspended']
export const SKILLS = ['Web Development', 'Software Setup', 'Digital Business', 'Event Support', 'General IT', 'Networking', 'Security']
export const REQUEST_STATUSES = ['Pending', 'Approved', 'Rejected']
export const REPORT_STATUSES = ['Submitted', 'Investigation', 'Warning Issued', 'Resolved', 'Rejected', 'Suspended']
export const REPORT_REASONS = [
  'Unprofessional behaviour',
  'Late or did not come',
  'Poor quality of work',
  'Did not answer messages',
  'Asked for extra money',
  'Shared private information',
  'Other',
]
export const AUDIT_TYPES = ['Sign-in', 'User', 'Account request', 'Ticket', 'Trust Center', 'Knowledge Base', 'Category', 'SLA', 'Priority rule', 'Settings', 'Report']

// A text field: a string (numbers are accepted and turned into text). Anything else
// (an object, an array) is refused, so {"$gt": ""} can never reach a query.
export function text(value, { field = 'value' } = {}) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  throw new AppError(400, 'VALIDATION', 'Please check the form.', { fields: { [field]: 'This value is not valid.' } })
}

export const required = (value, label) => (String(value ?? '').trim() ? '' : `${label} is required.`)

const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/
export function emailError(value) {
  const email = String(value ?? '').trim()
  if (!email) return 'Email is required.'
  if (email.length > 254) return 'Enter a valid email address, for example name@example.com.'
  return EMAIL.test(email) ? '' : 'Enter a valid email address, for example name@example.com.'
}
export const isEmail = (value) => !emailError(value)

// Rwandan mobile (078 123 4567 / +250 78 123 4567) or another country in + format.
// Spaces, brackets, dots and dashes are allowed (DEF-06).
export const normalizePhone = (value) => String(value ?? '').trim().replace(/[\s().-]/g, '')
export function phoneError(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return 'Phone is required.'
  const phone = normalizePhone(raw)
  const isRwandan = /^(\+?250|0)7[2389]\d{7}$/.test(phone)
  const isForeign = /^\+(?!250)[1-9]\d{7,14}$/.test(phone)
  return isRwandan || isForeign ? '' : 'Enter a valid phone number, for example 078 123 4567 or +250 78 123 4567.'
}

// FT-1.6-03, UT-37: 8 characters or more, upper, lower, digit and special character.
export const PASSWORD_RULES = [
  (p) => p.length >= 8,
  (p) => /[A-Z]/.test(p),
  (p) => /[a-z]/.test(p),
  (p) => /\d/.test(p),
  (p) => /[^A-Za-z0-9\s]/.test(p),
]
export const passwordIsStrong = (password) => typeof password === 'string' && password.length <= 128 && PASSWORD_RULES.every((rule) => rule(password))

export function maxLength(value, max, label) {
  return String(value ?? '').length > max ? `${label} must be ${max} characters or fewer.` : ''
}

// Removes the empty messages: an empty object means the form is valid.
export const compact = (errors) => Object.fromEntries(Object.entries(errors).filter(([, message]) => message))

export const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
