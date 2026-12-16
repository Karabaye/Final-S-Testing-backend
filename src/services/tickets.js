// Tickets (REQ-3.1 to 3.8, 4.2, 5.6). The server decides what each person may do now (the
// `allowed` object of every ticket); any other action answers 409 (DEF-02, UT-35).
// End-Users see only their own tickets, Technicians only the tickets assigned to them,
// Managers and Admins every ticket. A ticket the person may not see answers 404.
import { withTransaction } from '../config/db.js'
import { cleanText } from '../lib/clean.js'
import { AppError, assertValid, invalid, notAllowedNow, notFound } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { compact, maxLength, OPEN_WORK, PRIORITIES, required, SLA_STATUSES, TICKET_STATUSES, text, UNASSIGNED, URGENCIES } from '../lib/validation.js'
import { User } from '../models/accounts.js'
import { Category, ConversationRead, Message, StoredFile, Ticket } from '../models/tickets.js'
import { Article, nextNumber, Notification } from '../models/system.js'
import { emitToRoles, emitToUsers } from '../realtime/hub.js'
import { loadSettings } from './administration.js'
import { autoAssignTechnician, requiredSkill, workloads } from './assignment.js'
import { audit } from './audit.js'
import { classifyTicket } from './classification/engine.js'
import { ATTACHMENT_RULES, fileViews, removeFiles, storeFiles } from './files.js'
import { notifyStaff, notifyUser } from './notifications.js'
import { calculateSlaDeadline, computeSlaStatus, loadSlaRules } from './sla.js'
import { isOnline } from '../realtime/hub.js'

export const MAX_ATTACHMENTS = 10
const MANAGERS = ['Manager', 'Admin']
export const isManager = (user) => MANAGERS.includes(user.role)
const PRIORITY_OF_URGENCY = { Low: 'Low', Medium: 'Medium', High: 'High' }

// How a person appears in histories: customers by name, staff with their role.
export const actorName = (user) => (user.role === 'End-User' ? user.fullName : `${user.fullName} (${user.role})`)
const iso = (date) => (date ? new Date(date).toISOString() : null)
const sameId = (a, b) => Boolean(a && b) && String(a) === String(b)

export function addHistory(ticket, actor, action, detail = '') {
  ticket.timeline.push({ at: new Date(), actor, action, detail })
}

const timelineView = (ticket) => ticket.timeline.map((step) => ({ id: String(step._id), at: iso(step.at), actor: step.actor, action: step.action, detail: step.detail ?? '' }))
const eventView = (event) =>
  event ? { date: event.date, time: event.time, participants: event.participants, roomSetup: event.roomSetup ?? '', equipment: event.equipment ?? '' } : null

// Tells everybody who may have the ticket open, and the menus of the staff, that it changed
// (IT-07, DEF-13). Each page then loads the ticket again with its own access rights.
export function ticketChanged(ticket, otherUserIds = []) {
  const people = [ticket.owner, ticket.technician, ...otherUserIds].filter(Boolean).map(String)
  emitToUsers(people, 'ticket:changed', { ticketNumber: ticket.number })
  emitToUsers(people, 'badges:refresh')
  emitToUsers(people, 'inbox:changed')
  emitToRoles(MANAGERS, 'ticket:changed', { ticketNumber: ticket.number })
  emitToRoles(MANAGERS, 'badges:refresh')
}

// People and categories the views need, loaded once for a list.
async function contextFor(tickets) {
  const ids = [...new Set(tickets.flatMap((t) => [t.owner, t.technician]).filter(Boolean).map(String))]
  const [users, categories] = await Promise.all([
    ids.length ? User.find({ _id: { $in: ids } }).select('fullName email phone company role').lean() : [],
    Category.find().lean(),
  ])
  return { users: new Map(users.map((u) => [String(u._id), u])), categories: new Map(categories.map((c) => [c.key, c])) }
}
const nameOf = (ctx, id) => (id ? ctx.users.get(String(id))?.fullName ?? null : null)
const categoryName = (ctx, ticket) => ctx.categories.get(ticket.category)?.name ?? 'Unknown category'

// --- What the customer sees ----------------------------------------------------------
const customerSummary = (t, ctx) => ({
  ticketNumber: t.number,
  subject: t.subject,
  category: categoryName(ctx, t),
  status: t.status,
  urgency: t.urgency,
  technicianName: nameOf(ctx, t.technician),
  createdAt: iso(t.createdAt),
  updatedAt: iso(t.updatedAt),
})

const chatOpen = (t) => Boolean(t.technician) && t.status !== 'Closed'

export const customerAllowed = (t) => ({
  delete: UNASSIGNED.includes(t.status),
  confirm: t.status === 'Resolved',
  reopen: t.status === 'Resolved',
  chat: chatOpen(t),
  report: Boolean(t.technician),
})

async function customerDetails(t) {
  const ctx = await contextFor([t])
  return {
    ...customerSummary(t, ctx),
    description: t.description,
    event: eventView(t.event),
    attachments: await fileViews(t.attachments),
    resolution: t.resolution ?? null,
    timeline: timelineView(t),
    allowed: customerAllowed(t),
  }
}

async function findOwn(user, ticketNumber) {
  const ticket = await Ticket.findOne({ number: text(ticketNumber, { field: 'ticketNumber' }), owner: user._id, 'deleted.at': null })
  if (!ticket) throw notFound('TICKET_NOT_FOUND', 'This request was not found.')
  return ticket
}

export async function listOwnTickets(user, query) {
  const status = text(query.status, { field: 'status' })
  const search = text(query.search, { field: 'search' }).toLowerCase()
  const filter = { owner: user._id, 'deleted.at': null }
  if (TICKET_STATUSES.includes(status)) filter.status = status
  const tickets = await Ticket.find(filter).sort({ createdAt: -1 }).lean()
  const ctx = await contextFor(tickets)
  return tickets
    .map((t) => customerSummary(t, ctx))
    .filter((t) => !search || `${t.ticketNumber} ${t.subject} ${t.category}`.toLowerCase().includes(search))
}

export async function ownTicketCounts(user) {
  const rows = await Ticket.aggregate([{ $match: { owner: user._id, 'deleted.at': null } }, { $group: { _id: '$status', count: { $sum: 1 } } }])
  const byStatus = Object.fromEntries(TICKET_STATUSES.map((status) => [status, rows.find((r) => r._id === status)?.count ?? 0]))
  return { total: rows.reduce((sum, r) => sum + r.count, 0), byStatus }
}

export const getOwnTicket = async (user, ticketNumber) => customerDetails(await findOwn(user, ticketNumber))

// The event details come as an object (JSON) or as a JSON text (multipart form).
function readEvent(value) {
  if (value === undefined || value === null || value === '' || value === 'null') return null
  let event = value
  if (typeof value === 'string') {
    try {
      event = JSON.parse(value)
    } catch {
      throw invalid({ eventDate: 'The event details are not valid.' })
    }
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw invalid({ eventDate: 'The event details are not valid.' })
  const participants = Number(event.participants)
  return {
    date: text(event.date, { field: 'eventDate' }),
    time: text(event.time, { field: 'eventTime' }),
    participants: Number.isInteger(participants) ? participants : NaN,
    roomSetup: cleanText(text(event.roomSetup, { field: 'roomSetup' })),
    equipment: cleanText(text(event.equipment, { field: 'equipment' })),
  }
}

// A new request (REQ-3.1), then what the system does by itself: classification, priority,
// SLA deadline and automatic assignment, when the Admin switched them on (REQ-3.2 to 3.4, 4.2).
export async function createTicket(user, body, files = []) {
  const categoryKey = text(body.categoryId, { field: 'categoryId' })
  const category = categoryKey ? await Category.findOne({ key: categoryKey }).lean() : null
  const subject = cleanText(text(body.subject, { field: 'subject' }))
  const description = cleanText(text(body.description, { field: 'description' }))
  const urgency = text(body.urgency, { field: 'urgency' })
  const event = category?.needsEventDetails ? readEvent(body.event) : null
  const needsEvent = Boolean(category?.needsEventDetails)
  assertValid(
    compact({
      category: category ? '' : 'Please choose a category.',
      subject: required(subject, 'Subject') || maxLength(subject, 200, 'Subject'),
      description: required(description, 'Description') || maxLength(description, 10000, 'Description'),
      urgency: URGENCIES.includes(urgency) ? '' : 'Please choose the urgency.',
      eventDate: needsEvent ? required(event?.date, 'Event date') || (/^\d{4}-\d{2}-\d{2}$/.test(event.date) ? '' : 'Enter a valid date.') : '',
      eventTime: needsEvent ? required(event?.time, 'Event time') || (/^\d{2}:\d{2}$/.test(event.time) ? '' : 'Enter a valid time.') : '',
      participants: needsEvent && !(event?.participants >= 1 && event.participants <= 100000) ? 'Enter the number of participants (1 or more).' : '',
      roomSetup: needsEvent ? maxLength(event?.roomSetup, 500, 'Room setup') : '',
      equipment: needsEvent ? maxLength(event?.equipment, 500, 'Equipment') : '',
    }),
  )
  if (files.length > MAX_ATTACHMENTS) throw new AppError(400, 'FILE_REFUSED', `You can add up to ${MAX_ATTACHMENTS} files.`)

  const number = await nextNumber('ticket', 'TK')
  const stored = await storeFiles(files, ATTACHMENT_RULES, { kind: 'attachment', uploadedBy: user._id, ticketNumber: number })
  const now = new Date()
  const ticket = new Ticket({
    number,
    owner: user._id,
    category: category.key,
    subject,
    description,
    urgency,
    priority: PRIORITY_OF_URGENCY[urgency],
    status: 'New',
    event,
    attachments: stored.map((f) => f._id),
    createdAt: now,
  })
  addHistory(ticket, user.fullName, 'Request created')
  let technician = null
  try {
    technician = await runSystemSteps(ticket)
    await ticket.save()
  } catch (error) {
    await removeFiles(stored.map((f) => f._id))
    throw error
  }
  await audit(user, 'Ticket', 'Ticket created', ticket.number, ticket.subject)
  await notifyUser(user._id, 'ticket', 'Request received', `We received your request "${ticket.subject}".`, ticket.number)
  if (technician) {
    await notifyUser(technician._id, 'assignment', 'New assignment', `${ticket.number} "${ticket.subject}" was assigned to you.`, ticket.number)
    await audit(null, 'Ticket', 'Technician assigned automatically', ticket.number, technician.fullName)
  } else {
    await notifyStaff('ticket', 'New ticket to assign', `${ticket.number} "${ticket.subject}" waits for a technician.`, ticket.number)
  }
  ticketChanged(ticket)
  const ctx = await contextFor([ticket])
  return customerSummary(ticket, ctx)
}

async function runSystemSteps(ticket) {
  const [settings, rules] = await Promise.all([loadSettings(), loadSlaRules()])
  if (settings.autoClassification) {
    ticket.classification = await classifyTicket(ticket)
    ticket.priority = ticket.classification.priority
    addHistory(ticket, 'System', 'Classified', `${ticket.classification.category}, priority ${ticket.priority}`)
  }
  ticket.slaDeadline = calculateSlaDeadline(ticket.createdAt, ticket.priority, rules)
  ticket.slaStatus = computeSlaStatus(ticket)
  ticket.status = 'Pending Assignment'
  addHistory(ticket, 'System', 'Sent for assignment', 'Status: Pending Assignment')
  const technician = settings.autoAssignment ? await autoAssignTechnician(ticket) : null
  if (technician) {
    ticket.technician = technician._id
    ticket.status = 'Assigned'
    ticket.assignedBy = 'System'
    ticket.assignmentConfirmed = false
    addHistory(ticket, 'System', 'Technician assigned automatically', technician.fullName)
  }
  return technician
}

// Soft delete before a technician is assigned (REQ-3.8): hidden from the customer, kept for
// staff who can restore it.
export async function deleteOwnTicket(user, ticketNumber) {
  const ticket = await findOwn(user, ticketNumber)
  if (!UNASSIGNED.includes(ticket.status)) throw new AppError(409, 'ALREADY_ASSIGNED', 'This request is already assigned to a technician, so it cannot be deleted.')
  ticket.deleted = { at: new Date(), by: user.fullName, byRole: user.role, byUser: user._id, reason: '' }
  addHistory(ticket, user.fullName, 'Request deleted')
  await ticket.save()
  await audit(user, 'Ticket', 'Ticket deleted by the customer', ticket.number)
  ticketChanged(ticket)
  return { ok: true }
}

async function answerResolution(user, ticketNumber, change) {
  const ticket = await findOwn(user, ticketNumber)
  if (ticket.status !== 'Resolved') throw new AppError(409, 'WRONG_STATUS', 'This request is not resolved, so it cannot be confirmed or reopened.')
  const after = change(ticket)
  await ticket.save()
  await after()
  ticketChanged(ticket)
  return customerDetails(ticket)
}

// REQ-3.7: the customer confirms the fix (Closed) or reopens the request.
export const confirmOwnTicket = (user, ticketNumber) =>
  answerResolution(user, ticketNumber, (ticket) => {
    ticket.status = 'Closed'
    addHistory(ticket, user.fullName, 'Fix confirmed')
    addHistory(ticket, 'System', 'Request closed')
    return async () => {
      await audit(user, 'Ticket', 'Fix confirmed', ticket.number)
      await notifyUser(user._id, 'ticket', 'Request closed', `"${ticket.subject}" is closed. Thank you for confirming.`, ticket.number)
    }
  })

export const reopenOwnTicket = (user, ticketNumber) =>
  answerResolution(user, ticketNumber, (ticket) => {
    ticket.status = 'In Progress' // the same technician stays assigned
    ticket.resolution = null // the notes stay in the history (REQ-3.6)
    ticket.resolvedAt = null
    ticket.slaStatus = computeSlaStatus(ticket)
    addHistory(ticket, user.fullName, 'Reopened', 'The problem is not resolved. Status: In Progress')
    return async () => {
      await audit(user, 'Ticket', 'Ticket reopened', ticket.number)
      await notifyUser(user._id, 'ticket', 'Request reopened', `"${ticket.subject}" was reopened and sent back to your technician.`, ticket.number)
      await notifyUser(ticket.technician, 'ticket', 'Ticket reopened', `The customer reopened ${ticket.number}.`, ticket.number)
    }
  })

// --- What the staff see ----------------------------------------------------------------
const staffSummary = (t, ctx, now = Date.now()) => ({
  ticketNumber: t.number,
  subject: t.subject,
  category: categoryName(ctx, t),
  categoryId: t.category,
  status: t.status,
  priority: t.priority,
  urgency: t.urgency,
  technicianId: t.technician ? String(t.technician) : null,
  technicianName: nameOf(ctx, t.technician),
  customerName: nameOf(ctx, t.owner) ?? 'Unknown',
  slaDeadline: iso(t.slaDeadline),
  slaStatus: computeSlaStatus(t, now),
  flaggedForReassignment: Boolean(t.flaggedForReassignment),
  createdAt: iso(t.createdAt),
  updatedAt: iso(t.updatedAt),
})

// What this person may do now: the state machine of REQ-3.4 to 3.8 (UT-35).
export function allowedFor(user, t) {
  const mine = user.role === 'Technician' && sameId(t.technician, user._id)
  const manager = isManager(user)
  const working = ['In Progress', 'Escalated'].includes(t.status)
  return {
    accept: mine && t.status === 'Assigned',
    reject: mine && t.status === 'Assigned',
    requestEscalation: mine && working,
    resolve: mine && working,
    rerunClassification: mine && t.status !== 'Closed',
    assign: manager && !t.technician && UNASSIGNED.includes(t.status),
    reassign: manager && Boolean(t.technician) && OPEN_WORK.includes(t.status),
    unassign: manager && Boolean(t.technician) && OPEN_WORK.includes(t.status),
    confirmAssignment: manager && t.status === 'Assigned' && !t.assignmentConfirmed,
    changePriority: manager && t.status !== 'Closed',
    decideEscalation: manager && t.status === 'Pending Escalation',
    close: manager && t.status !== 'Closed',
    delete: manager,
    chat: chatOpen(t),
  }
}

async function classificationView(c) {
  if (!c) return null
  const ids = (c.relatedArticleIds ?? []).filter((id) => /^[a-f0-9]{24}$/i.test(id))
  const articles = ids.length ? await Article.find({ _id: { $in: ids }, published: true }).select('title').lean() : []
  return {
    engine: c.engine,
    category: c.category,
    priority: c.priority,
    urgencyScore: c.urgencyScore,
    estimatedHours: c.estimatedHours,
    confidence: c.confidence,
    checklist: [...(c.checklist ?? [])],
    suggestedReplies: [...(c.suggestedReplies ?? [])],
    relatedArticleIds: [...(c.relatedArticleIds ?? [])],
    classifiedAt: iso(c.classifiedAt),
    relatedArticles: ids.map((id) => articles.find((a) => String(a._id) === id)).filter(Boolean).map((a) => ({ id: String(a._id), title: a.title })),
  }
}

async function staffDetails(t, user) {
  const ctx = await contextFor([t])
  const owner = ctx.users.get(String(t.owner))
  const technician = t.technician ? ctx.users.get(String(t.technician)) : null
  return {
    ...staffSummary(t, ctx),
    description: t.description,
    event: eventView(t.event),
    attachments: await fileViews(t.attachments),
    resolution: t.resolution ?? null,
    resolvedAt: iso(t.resolvedAt),
    timeline: timelineView(t),
    customer: owner ? { id: String(owner._id), name: owner.fullName, email: owner.email, phone: owner.phone, company: owner.company } : null,
    technician: technician ? { id: String(technician._id), name: technician.fullName } : null,
    assignedBy: t.assignedBy ?? null,
    assignmentConfirmed: t.assignmentConfirmed,
    classification: await classificationView(t.classification),
    allowed: allowedFor(user, t),
  }
}

async function findForStaff(user, ticketNumber) {
  const ticket = await Ticket.findOne({ number: text(ticketNumber, { field: 'ticketNumber' }), 'deleted.at': null })
  if (!ticket || !(isManager(user) || sameId(ticket.technician, user._id))) throw notFound('TICKET_NOT_FOUND', 'This ticket was not found.')
  return ticket
}

// filters: { scope: all|unassigned|escalations|flagged, status, priority, categoryId,
// technicianId ('none' = without a technician), sla, search }
export async function listStaffTickets(user, query) {
  const scope = text(query.scope, { field: 'scope' }) || 'all'
  const status = text(query.status, { field: 'status' })
  const priority = text(query.priority, { field: 'priority' })
  const categoryId = text(query.categoryId, { field: 'categoryId' })
  const technicianId = text(query.technicianId, { field: 'technicianId' })
  const sla = text(query.sla, { field: 'sla' })
  const search = text(query.search, { field: 'search' }).toLowerCase()
  const filter = { 'deleted.at': null }
  const and = []
  if (user.role === 'Technician') filter.technician = user._id
  if (scope === 'unassigned') and.push({ technician: null, status: { $in: UNASSIGNED } })
  if (scope === 'escalations') and.push({ status: 'Pending Escalation' })
  if (scope === 'flagged') and.push({ flaggedForReassignment: true, status: { $in: OPEN_WORK } })
  if (TICKET_STATUSES.includes(status)) and.push({ status })
  if (PRIORITIES.includes(priority)) filter.priority = priority
  if (categoryId) filter.category = categoryId
  if (technicianId === 'none') and.push({ technician: null })
  else if (/^[a-f0-9]{24}$/i.test(technicianId)) and.push({ technician: technicianId })
  if (and.length) filter.$and = and
  const tickets = await Ticket.find(filter).sort({ createdAt: -1 }).limit(5000).lean()
  const ctx = await contextFor(tickets)
  const now = Date.now()
  return tickets
    .map((t) => ({ ...staffSummary(t, ctx, now), allowed: allowedFor(user, t) }))
    .filter((t) => !SLA_STATUSES.includes(sla) || t.slaStatus === sla)
    .filter((t) => !search || `${t.ticketNumber} ${t.subject} ${t.category} ${t.customerName} ${t.technicianName ?? ''}`.toLowerCase().includes(search))
}

export const getStaffTicket = async (user, ticketNumber) => staffDetails(await findForStaff(user, ticketNumber), user)

// One action: check it is allowed now, change the ticket, save it, then tell people.
// change(ticket) returns { after?: async function, others?: [userIds that must refresh] }.
async function act(user, ticketNumber, check, change) {
  const ticket = await findForStaff(user, ticketNumber)
  if (!allowedFor(user, ticket)[check]) throw notAllowedNow()
  const { after, others = [] } = (await change(ticket)) ?? {}
  await ticket.save()
  if (after) {
    try {
      await after()
    } catch (error) {
      logger.error('Follow-up of a ticket action failed', { error, ticketNumber: ticket.number })
    }
  }
  ticketChanged(ticket, others)
  return staffDetails(ticket, user)
}

function needReason(value, label = 'A reason', max = 2000) {
  const reason = cleanText(text(value, { field: 'reason' }))
  if (!reason) throw new AppError(400, 'VALIDATION', `${label} is required.`, { fields: { reason: `${label} is required.` } })
  if (reason.length > max) throw new AppError(400, 'VALIDATION', `${label} must be ${max} characters or fewer.`, { fields: { reason: `${label} must be ${max} characters or fewer.` } })
  return reason
}

// --- Technician (REQ-3.4, 3.5, 3.7, 3.2) ---------------------------------------------
export const acceptTicket = (user, n) =>
  act(user, n, 'accept', (ticket) => {
    ticket.status = 'In Progress'
    ticket.assignmentConfirmed = true
    addHistory(ticket, actorName(user), 'Assignment accepted', 'Status: In Progress')
    return {
      after: async () => {
        await notifyUser(ticket.owner, 'ticket', 'Work started', `${user.fullName} started working on "${ticket.subject}".`, ticket.number)
        await audit(user, 'Ticket', 'Assignment accepted', ticket.number)
      },
    }
  })

export const rejectTicket = (user, n) =>
  act(user, n, 'reject', (ticket) => {
    ticket.technician = null
    ticket.assignedBy = null
    ticket.assignmentConfirmed = true
    ticket.status = 'Pending Assignment'
    addHistory(ticket, actorName(user), 'Assignment rejected', 'Back in the unassigned queue')
    return {
      others: [user._id],
      after: async () => {
        await notifyStaff('assignment', 'Assignment rejected', `${user.fullName} rejected ${ticket.number}. It needs another technician.`, ticket.number)
        await audit(user, 'Ticket', 'Assignment rejected', ticket.number)
      },
    }
  })

export const requestEscalation = (user, n, body) =>
  act(user, n, 'requestEscalation', (ticket) => {
    const reason = needReason(body.reason)
    ticket.status = 'Pending Escalation'
    addHistory(ticket, actorName(user), 'Escalation requested', `Reason: ${reason}`)
    return {
      after: async () => {
        await notifyStaff('escalation', 'Escalation requested', `${user.fullName} asks to escalate ${ticket.number}.`, ticket.number)
        await audit(user, 'Ticket', 'Escalation requested', ticket.number, reason)
      },
    }
  })

export const resolveTicket = (user, n, body) =>
  act(user, n, 'resolve', (ticket) => {
    const notes = needReason(body.notes, 'What fixed it', 5000)
    ticket.status = 'Resolved'
    ticket.resolution = notes
    ticket.resolvedAt = new Date()
    ticket.flaggedForReassignment = false
    ticket.slaStatus = computeSlaStatus(ticket)
    addHistory(ticket, actorName(user), 'Resolved', `What fixed it: ${notes}`)
    return {
      after: async () => {
        await notifyUser(ticket.owner, 'ticket', 'Please confirm the fix', `Your technician has fixed "${ticket.subject}".`, ticket.number)
        await audit(user, 'Ticket', 'Ticket resolved', ticket.number)
      },
    }
  })

// The technician runs the classification again; it suggests, it does not change the priority.
export const rerunClassification = (user, n) =>
  act(user, n, 'rerunClassification', async (ticket) => {
    ticket.classification = await classifyTicket(ticket)
    addHistory(ticket, actorName(user), 'Classification re-run', `${ticket.classification.category}, suggested priority ${ticket.classification.priority}`)
  })

// --- Manager and Admin (REQ-3.3, 3.4, 3.5, 3.7, 3.8) -----------------------------------
export async function assignTicket(user, ticketNumber, body) {
  const ticket = await findForStaff(user, ticketNumber)
  const allowed = allowedFor(user, ticket)
  if (!allowed.assign && !allowed.reassign) throw new AppError(409, 'NOT_ALLOWED_NOW', 'This ticket cannot be assigned in its current status.')
  const technicianId = text(body.technicianId, { field: 'technicianId' })
  const technician = /^[a-f0-9]{24}$/i.test(technicianId) ? await User.findOne({ _id: technicianId, role: 'Technician' }) : null
  if (!technician) throw new AppError(400, 'VALIDATION', 'Choose a technician.', { fields: { technicianId: 'Choose a technician.' } })
  if (technician.status !== 'Active' || technician.safetyStatus === 'Suspended') {
    throw new AppError(409, 'TECHNICIAN_UNAVAILABLE', `${technician.fullName} is suspended or not active and cannot get tickets.`)
  }
  if (sameId(technician._id, ticket.technician)) throw new AppError(409, 'SAME_TECHNICIAN', `${technician.fullName} already has this ticket.`)
  const previous = ticket.technician ? await User.findById(ticket.technician).select('fullName').lean() : null
  ticket.technician = technician._id
  ticket.status = 'Assigned'
  ticket.assignedBy = actorName(user)
  ticket.assignmentConfirmed = true
  ticket.flaggedForReassignment = false
  const action = previous ? 'Technician reassigned' : 'Technician assigned'
  addHistory(ticket, actorName(user), action, previous ? `${previous.fullName} to ${technician.fullName}` : technician.fullName)
  await ticket.save()
  await notifyUser(technician._id, 'assignment', 'New assignment', `${ticket.number} "${ticket.subject}" was assigned to you.`, ticket.number)
  // DEF-11: the technician who had the ticket is told.
  if (previous) await notifyUser(previous._id, 'assignment', 'Ticket reassigned', `${ticket.number} was given to another technician.`, ticket.number)
  await notifyUser(ticket.owner, 'ticket', 'Technician assigned', `${technician.fullName} will work on "${ticket.subject}".`, ticket.number)
  await audit(user, 'Ticket', action, ticket.number, technician.fullName)
  ticketChanged(ticket, previous ? [previous._id] : [])
  return staffDetails(ticket, user)
}

export const unassignTicket = (user, n) =>
  act(user, n, 'unassign', async (ticket) => {
    const previous = await User.findById(ticket.technician).select('fullName').lean()
    ticket.technician = null
    ticket.assignedBy = null
    ticket.assignmentConfirmed = true
    ticket.status = 'Pending Assignment'
    ticket.flaggedForReassignment = false
    addHistory(ticket, actorName(user), 'Technician unassigned', previous?.fullName ?? '')
    return {
      others: previous ? [previous._id] : [],
      after: async () => {
        if (previous) await notifyUser(previous._id, 'assignment', 'Ticket unassigned', `${ticket.number} is no longer assigned to you.`, ticket.number)
        await audit(user, 'Ticket', 'Technician unassigned', ticket.number, previous?.fullName ?? '')
      },
    }
  })

export const confirmAssignment = (user, n) =>
  act(user, n, 'confirmAssignment', async (ticket) => {
    const technician = await User.findById(ticket.technician).select('fullName').lean()
    ticket.assignmentConfirmed = true
    addHistory(ticket, actorName(user), 'Assignment confirmed', technician?.fullName ?? '')
    return { after: () => audit(user, 'Ticket', 'Assignment confirmed', ticket.number) }
  })

// A new priority needs a reason (DEF-04); the SLA deadline is calculated again (REQ-4.2).
export const changePriority = (user, n, body) =>
  act(user, n, 'changePriority', async (ticket) => {
    const priority = text(body.priority, { field: 'priority' })
    if (!PRIORITIES.includes(priority)) throw new AppError(400, 'VALIDATION', 'Choose a priority.', { fields: { priority: 'Choose a priority.' } })
    if (priority === ticket.priority) throw new AppError(400, 'VALIDATION', 'Choose a different priority.', { fields: { priority: 'Choose a different priority.' } })
    const reason = needReason(body.reason)
    const before = ticket.priority
    ticket.priority = priority
    ticket.slaDeadline = calculateSlaDeadline(ticket.createdAt, priority, await loadSlaRules())
    ticket.slaStatus = computeSlaStatus(ticket)
    ticket.slaAlerts = { atRisk: null, breached: null } // the new deadline gets its own alerts
    addHistory(ticket, actorName(user), 'Priority changed', `${before} to ${priority}. Reason: ${reason}`)
    return { after: () => audit(user, 'Ticket', 'Priority changed', ticket.number, `${before} to ${priority}. Reason: ${reason}`) }
  })

export const decideEscalation = (user, n, body) =>
  act(user, n, 'decideEscalation', (ticket) => {
    if (typeof body.approve !== 'boolean') throw new AppError(400, 'VALIDATION', 'Choose to approve or reject the escalation.')
    ticket.status = body.approve ? 'Escalated' : 'In Progress'
    const action = body.approve ? 'Escalation approved' : 'Escalation rejected'
    addHistory(ticket, actorName(user), action, `Status: ${ticket.status}`)
    return {
      after: async () => {
        await notifyUser(ticket.technician, 'escalation', action, `${action} for ${ticket.number}.`, ticket.number)
        await audit(user, 'Ticket', action, ticket.number)
      },
    }
  })

export const closeTicket = (user, n) =>
  act(user, n, 'close', (ticket) => {
    ticket.status = 'Closed'
    ticket.flaggedForReassignment = false
    ticket.slaStatus = computeSlaStatus(ticket)
    addHistory(ticket, actorName(user), 'Ticket closed by staff')
    return {
      after: async () => {
        await notifyUser(ticket.owner, 'ticket', 'Request closed', `"${ticket.subject}" was closed by our staff.`, ticket.number)
        await audit(user, 'Ticket', 'Ticket closed', ticket.number)
      },
    }
  })

// A staff deletion needs a reason and tells the people involved (REQ-3.8).
export async function deleteStaffTicket(user, ticketNumber, body) {
  const ticket = await findForStaff(user, ticketNumber)
  const reason = needReason(body?.reason)
  ticket.deleted = { at: new Date(), by: user.fullName, byRole: user.role, byUser: user._id, reason }
  addHistory(ticket, actorName(user), 'Ticket deleted', `Reason: ${reason}`)
  await ticket.save()
  await notifyUser(ticket.owner, 'ticket', 'Request deleted', `Your request "${ticket.subject}" was deleted by our staff. Reason: ${reason}`, null)
  await notifyUser(ticket.technician, 'ticket', 'Ticket deleted', `${ticket.number} was deleted. Reason: ${reason}`, null)
  await audit(user, 'Ticket', 'Ticket deleted', ticket.number, reason)
  ticketChanged(ticket)
  return { ok: true }
}

export async function listDeletedTickets() {
  const tickets = await Ticket.find({ 'deleted.at': { $ne: null } }).sort({ 'deleted.at': -1 }).limit(5000).lean()
  const ctx = await contextFor(tickets)
  return tickets.map((t) => ({
    ...staffSummary(t, ctx),
    deletedAt: iso(t.deleted.at),
    deletedBy: t.deleted.by,
    deletedByRole: t.deleted.byRole,
    deleteReason: t.deleted.reason ?? '',
  }))
}

export async function restoreTicket(user, ticketNumber) {
  const ticket = await Ticket.findOne({ number: text(ticketNumber, { field: 'ticketNumber' }), 'deleted.at': { $ne: null } })
  if (!ticket) throw notFound('TICKET_NOT_FOUND', 'This deleted ticket was not found.')
  ticket.deleted = { at: null, by: null, byRole: null, byUser: null, reason: '' }
  addHistory(ticket, actorName(user), 'Ticket restored')
  await ticket.save()
  await notifyUser(ticket.owner, 'ticket', 'Request restored', `Your request "${ticket.subject}" is back.`, ticket.number)
  await audit(user, 'Ticket', 'Ticket restored', ticket.number)
  ticketChanged(ticket)
  return { ok: true }
}

// Removes a deleted ticket for good, with its chat and files, in one transaction (IT-10).
// Misconduct reports keep their own snapshot and evidence.
export async function removeTicketPermanently(user, ticketNumber) {
  const number = text(ticketNumber, { field: 'ticketNumber' })
  const ticket = await Ticket.findOne({ number })
  if (!ticket) throw notFound('TICKET_NOT_FOUND', 'This ticket was not found.')
  if (!ticket.deleted?.at) throw new AppError(409, 'NOT_DELETED', 'Only a deleted ticket can be removed permanently.')
  const conversation = `ticket:${number}`
  const files = await StoredFile.find({ ticketNumber: number, reportNumber: null }).select('_id').lean()
  await withTransaction(async (session) => {
    const removed = await Ticket.deleteOne({ _id: ticket._id, 'deleted.at': { $ne: null } }, { session })
    if (!removed.deletedCount) throw new AppError(409, 'NOT_DELETED', 'Only a deleted ticket can be removed permanently.')
    await Message.deleteMany({ conversation }, { session })
    await ConversationRead.deleteMany({ conversation }, { session })
    await Notification.updateMany({ ticketNumber: number }, { ticketNumber: null }, { session })
    await audit(user, 'Ticket', 'Ticket removed permanently', number, '', { session })
  })
  await removeFiles(files.map((f) => f._id))
  ticketChanged(ticket)
  return { ok: true }
}

// Technicians to choose from, with skills, workload and safety status (REQ-3.4, 5.1).
// `suitable` is false for suspended or inactive technicians: they cannot get tickets.
export async function listAssignableTechnicians(user, ticketNumber) {
  const ticket = await findForStaff(user, ticketNumber)
  const categories = await Category.find().lean()
  const skill = requiredSkill(ticket, categories)
  const technicians = await User.find({ role: 'Technician' }).lean()
  const load = await workloads(technicians.map((t) => t._id))
  return technicians
    .map((t) => ({
      id: String(t._id),
      fullName: t.fullName,
      skills: [...(t.skills ?? [])],
      workload: load.get(String(t._id)) ?? 0,
      safetyStatus: t.safetyStatus ?? 'Normal',
      status: t.status,
      online: isOnline(t._id),
      hasSkill: (t.skills ?? []).includes(skill),
      suitable: t.status === 'Active' && t.safetyStatus !== 'Suspended',
      current: sameId(t._id, ticket.technician),
    }))
    .sort((a, b) => b.suitable - a.suitable || b.hasSkill - a.hasSkill || a.workload - b.workload || a.fullName.localeCompare(b.fullName))
}

export { contextFor, staffSummary }
