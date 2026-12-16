// System administration: service categories (REQ-10.1), SLA rules (REQ-4.1), priority rules
// (REQ-10.2, stored only), settings (REQ-10.3) and audit logs (REQ-10.4).
import { cleanText } from '../lib/clean.js'
import { AppError, assertValid, invalid, notFound } from '../lib/errors.js'
import { AUDIT_TYPES, compact, escapeRegExp, isEmail, maxLength, PRIORITIES, required, SKILLS, text, URGENCIES } from '../lib/validation.js'
import { Category, Ticket } from '../models/tickets.js'
import { Article, AuditLog, nextNumber, PriorityRule, Setting, SlaRule } from '../models/system.js'
import { audit } from './audit.js'
import { DEFAULT_SLA_HOURS } from './sla.js'

// --- Settings ----------------------------------------------------------------------------
const SETTING_KEYS = ['autoAssignment', 'autoClassification', 'systemName', 'supportEmail', 'uploadLimitMb', 'sessionTimeoutMinutes']

export async function loadSettings() {
  return Setting.findOneAndUpdate({ key: 'system' }, { $setOnInsert: { key: 'system' } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true })
}
const settingsView = (s) => Object.fromEntries(SETTING_KEYS.map((key) => [key, s[key]]))

export const getSettings = async () => settingsView(await loadSettings())

// Applied: autoAssignment and autoClassification. Saved, not applied yet (SRS REQ-10.3): the others.
export async function updateSettings(admin, body) {
  const settings = await loadSettings()
  const next = { ...settingsView(settings) }
  for (const key of SETTING_KEYS) if (body[key] !== undefined) next[key] = body[key]
  const errors = compact({
    autoAssignment: typeof next.autoAssignment === 'boolean' ? '' : 'Choose on or off.',
    autoClassification: typeof next.autoClassification === 'boolean' ? '' : 'Choose on or off.',
    systemName: typeof next.systemName !== 'string' ? 'System name is required.' : required(next.systemName, 'System name') || maxLength(next.systemName.trim(), 80, 'System name'),
    supportEmail: typeof next.supportEmail === 'string' && isEmail(next.supportEmail) ? '' : 'Enter a valid email address.',
    uploadLimitMb: Number.isInteger(next.uploadLimitMb) && next.uploadLimitMb >= 1 && next.uploadLimitMb <= 100 ? '' : 'Enter a whole number from 1 to 100.',
    sessionTimeoutMinutes:
      Number.isInteger(next.sessionTimeoutMinutes) && next.sessionTimeoutMinutes >= 5 && next.sessionTimeoutMinutes <= 1440 ? '' : 'Enter a whole number from 5 to 1440.',
  })
  assertValid(errors)
  next.systemName = cleanText(next.systemName)
  next.supportEmail = next.supportEmail.trim().toLowerCase()
  const changed = SETTING_KEYS.filter((key) => next[key] !== settings[key])
  Object.assign(settings, next)
  await settings.save()
  if (changed.length) await audit(admin, 'Settings', 'Settings changed', changed.join(', '))
  return settingsView(settings)
}

// --- Service categories ------------------------------------------------------------------
async function ticketCounts() {
  const rows = await Ticket.aggregate([{ $match: { 'deleted.at': null } }, { $group: { _id: '$category', count: { $sum: 1 } } }])
  return new Map(rows.map((row) => [row._id, row.count]))
}
const categoryView = (c, counts) => ({ id: c.key, name: c.name, needsEventDetails: c.needsEventDetails, skill: c.skill, tickets: counts.get(c.key) ?? 0 })

// For the ticket form of the customer (any signed-in person).
export async function publicCategories() {
  const categories = await Category.find().sort({ createdAt: 1 }).lean()
  return categories.map((c) => ({ id: c.key, name: c.name, needsEventDetails: c.needsEventDetails }))
}

export async function listCategories() {
  const [categories, counts] = await Promise.all([Category.find().sort({ createdAt: 1 }).lean(), ticketCounts()])
  return categories.map((c) => categoryView(c, counts))
}

async function readCategory(body, key = null) {
  const name = cleanText(text(body.name, { field: 'name' }))
  const skill = text(body.skill, { field: 'skill' })
  const errors = compact({
    name: required(name, 'Name') || maxLength(name, 120, 'Name'),
    skill: SKILLS.includes(skill) ? '' : 'Choose the skill a technician needs.',
  })
  if (!errors.name && (await Category.exists({ nameLower: name.toLowerCase(), key: { $ne: key } }))) errors.name = 'A category with this name already exists.'
  assertValid(errors)
  return { name, nameLower: name.toLowerCase(), skill, needsEventDetails: body.needsEventDetails === true }
}

export async function createCategory(admin, body) {
  const data = await readCategory(body)
  const base = data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'category'
  let key = base
  for (let n = 2; await Category.exists({ key }); n += 1) key = `${base}-${n}`
  const category = await Category.create({ key, ...data })
  await audit(admin, 'Category', 'Category created', category.name)
  return categoryView(category, new Map())
}

async function findCategory(id) {
  const category = await Category.findOne({ key: text(id, { field: 'id' }) })
  if (!category) throw notFound('CATEGORY_NOT_FOUND', 'This category was not found.')
  return category
}

export async function updateCategory(admin, id, body) {
  const category = await findCategory(id)
  Object.assign(category, await readCategory(body, category.key))
  await category.save()
  await audit(admin, 'Category', 'Category changed', category.name)
  return categoryView(category, await ticketCounts())
}

// A category used by a ticket (deleted ones included, they can be restored) or an article stays.
export async function deleteCategory(admin, id) {
  const category = await findCategory(id)
  const used = await Ticket.countDocuments({ category: category.key })
  if (used) throw new AppError(409, 'CATEGORY_IN_USE', `This category is used by ${used} ticket${used === 1 ? '' : 's'}, so it cannot be deleted.`)
  const articles = await Article.countDocuments({ category: category.key })
  if (articles) throw new AppError(409, 'CATEGORY_IN_USE', `This category is used by ${articles} article${articles === 1 ? '' : 's'}, so it cannot be deleted.`)
  await category.deleteOne()
  await PriorityRule.updateMany({ category: category.key }, { category: null })
  await audit(admin, 'Category', 'Category deleted', category.name)
  return { ok: true }
}

// --- SLA rules ---------------------------------------------------------------------------
// One row per priority; hours null means "no rule", so 72 hours are used.
export async function listSlaRules() {
  const rules = await SlaRule.find().lean()
  return { defaultHours: DEFAULT_SLA_HOURS, rules: PRIORITIES.map((priority) => ({ priority, hours: rules.find((r) => r.priority === priority)?.hours ?? null })) }
}

// Only new tickets and later priority changes use the new time (REQ-4.2).
export async function saveSlaRule(admin, priority, body) {
  if (!PRIORITIES.includes(priority)) throw new AppError(400, 'VALIDATION', 'Unknown priority.')
  const hours = body.hours
  if (hours === null) {
    await SlaRule.deleteOne({ priority })
    await audit(admin, 'SLA', 'SLA rule removed', priority, `${DEFAULT_SLA_HOURS} hours are used`)
    return { priority, hours: null }
  }
  if (!Number.isInteger(hours) || hours < 1 || hours > 2000) throw invalid({ hours: 'Enter a whole number of hours from 1 to 2000.' })
  await SlaRule.findOneAndUpdate({ priority }, { hours }, { upsert: true })
  await audit(admin, 'SLA', 'SLA rule changed', priority, `${hours} hours`)
  return { priority, hours }
}

// --- Priority rules (stored only: SRS REQ-10.2) -------------------------------------------
async function ruleViews(rules) {
  const categories = await Category.find().lean()
  return rules.map((r) => ({
    id: r.number,
    keywords: [...r.keywords],
    categoryId: r.category ?? null,
    category: categories.find((c) => c.key === r.category)?.name ?? null,
    urgency: r.urgency ?? null,
    priority: r.priority,
    active: r.active,
  }))
}

export async function listPriorityRules() {
  return ruleViews(await PriorityRule.find().sort({ createdAt: 1 }).lean())
}

async function readRule(body, current = {}) {
  const merged = { ...current, ...body }
  if (merged.keywords !== undefined && !Array.isArray(merged.keywords)) throw invalid({ keywords: 'Enter at least one keyword.' })
  const keywords = [...new Set((merged.keywords ?? []).map((k) => cleanText(text(k, { field: 'keywords' })).toLowerCase()).filter(Boolean))].slice(0, 30)
  const categoryId = text(merged.categoryId, { field: 'categoryId' }) || null
  const urgency = text(merged.urgency, { field: 'urgency' }) || null
  const priority = text(merged.priority, { field: 'priority' })
  const errors = compact({
    keywords: keywords.length ? (keywords.some((k) => k.length > 60) ? 'Each keyword must be 60 characters or fewer.' : '') : 'Enter at least one keyword.',
    priority: PRIORITIES.includes(priority) ? '' : 'Choose the resulting priority.',
    categoryId: categoryId && !(await Category.exists({ key: categoryId })) ? 'Unknown category.' : '',
    urgency: urgency && !URGENCIES.includes(urgency) ? 'Unknown urgency.' : '',
  })
  assertValid(errors)
  return { keywords, category: categoryId, urgency, priority, active: merged.active !== false }
}

export async function createPriorityRule(admin, body) {
  const data = await readRule(body)
  const rule = await PriorityRule.create({ number: await nextNumber('priorityRule', 'PR', 0), ...data })
  await audit(admin, 'Priority rule', 'Priority rule created', rule.keywords.join(', '))
  return (await ruleViews([rule]))[0]
}

async function findRule(id) {
  const rule = await PriorityRule.findOne({ number: text(id, { field: 'id' }) })
  if (!rule) throw notFound('RULE_NOT_FOUND', 'This rule was not found.')
  return rule
}

export async function updatePriorityRule(admin, id, body) {
  const rule = await findRule(id)
  const current = { keywords: rule.keywords, categoryId: rule.category, urgency: rule.urgency, priority: rule.priority, active: rule.active }
  Object.assign(rule, await readRule(body, current))
  await rule.save()
  await audit(admin, 'Priority rule', 'Priority rule changed', rule.keywords.join(', '), rule.active ? 'On' : 'Off')
  return (await ruleViews([rule]))[0]
}

export async function deletePriorityRule(admin, id) {
  const rule = await findRule(id)
  await rule.deleteOne()
  await audit(admin, 'Priority rule', 'Priority rule deleted', rule.keywords.join(', '))
  return { ok: true }
}

// --- Audit logs (Admin and Manager, read-only) ------------------------------------------
// from / to: an ISO time (the website sends the start and the end of the chosen days in the
// user's time zone) or a date YYYY-MM-DD (the server's day).
function readTime(value, field, endOfDay) {
  const raw = text(value, { field })
  if (!raw) return null
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00'}`) : new Date(raw)
  if (Number.isNaN(date.getTime())) throw invalid({ [field]: 'Enter a valid date.' })
  return date
}

export async function listAuditLogs(query) {
  const type = text(query.type, { field: 'type' })
  const user = text(query.user, { field: 'user' })
  const search = text(query.search, { field: 'search' })
  const from = readTime(query.from, 'from', false)
  const to = readTime(query.to, 'to', true)
  if (from && to && from > to) throw invalid({ to: 'The end date must be after the start date.' })
  const filter = {}
  if (AUDIT_TYPES.includes(type)) filter.type = type
  if (user) filter.actorName = new RegExp(escapeRegExp(user.slice(0, 100)), 'i')
  if (from || to) filter.at = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) }
  if (search) {
    const pattern = new RegExp(escapeRegExp(search.slice(0, 100)), 'i')
    filter.$or = [{ action: pattern }, { target: pattern }, { detail: pattern }]
  }
  const logs = await AuditLog.find(filter).sort({ at: -1 }).limit(2000).lean()
  return logs.map((l) => ({ id: String(l._id), at: l.at.toISOString(), type: l.type, action: l.action, actorName: l.actorName, actorRole: l.actorRole, target: l.target, detail: l.detail }))
}
