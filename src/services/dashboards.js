// Dashboards (REQ-8.1 to 8.3), the counters of the menu (REQ-6.4) and the global search of
// Managers and Admins (REQ-10.5). Every number is computed from the database, for the tickets
// the person may see. Weeks and days follow the server's time zone.
import { escapeRegExp, OPEN, OPEN_WORK, ROLES, TICKET_STATUSES, text, UNASSIGNED } from '../lib/validation.js'
import { AccountRequest, User } from '../models/accounts.js'
import { Category, Ticket } from '../models/tickets.js'
import { Article } from '../models/system.js'
import { unreadMessagesOf } from './chat.js'
import { unreadCount } from './notifications.js'
import { computeSlaStatus } from './sla.js'
import { contextFor } from './tickets.js'

const DAY = 24 * 3600 * 1000
const WEEKS = 8 // the charts show the last 8 calendar weeks, Monday to Sunday
const PRIORITY_ORDER = ['Critical', 'High', 'Medium', 'Low']
const iso = (date) => (date ? new Date(date).toISOString() : null)
const rate = (part, whole) => (whole ? Math.round((part / whole) * 100) : null)
const within = (date, from, to) => Boolean(date) && new Date(date) >= from && new Date(date) < to
const isOpen = (t) => OPEN.includes(t.status)

function startOfDay(date) {
  const day = new Date(date)
  day.setHours(0, 0, 0, 0)
  return day
}
const addDays = (date, days) => {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

// [{ start, end }] of the last WEEKS weeks; the current week comes last.
function lastWeeks(now) {
  const today = startOfDay(now)
  const monday = addDays(today, -((today.getDay() + 6) % 7))
  return Array.from({ length: WEEKS }, (_, i) => {
    const start = addDays(monday, -7 * (WEEKS - 1 - i))
    return { start, end: addDays(start, 7) }
  })
}

// Compares the last 28 days with the 28 days before them.
function lastTwoPeriods(now, pick) {
  const middle = new Date(now.getTime() - 28 * DAY)
  const first = new Date(now.getTime() - 56 * DAY)
  return { current: pick(middle, now), previous: pick(first, middle) }
}

const liveTickets = (filter = {}) => Ticket.find({ 'deleted.at': null, ...filter }).lean()

function cardMaker(ctx, now) {
  return (t) => ({
    ticketNumber: t.number,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    slaStatus: computeSlaStatus(t, now),
    slaDeadline: iso(t.slaDeadline),
    technicianName: t.technician ? ctx.users.get(String(t.technician))?.fullName ?? null : null,
    customerName: ctx.users.get(String(t.owner))?.fullName ?? '',
    createdAt: iso(t.createdAt),
    updatedAt: iso(t.updatedAt),
  })
}

// The numbers every staff dashboard shows.
export function overview(tickets, ctx, now = new Date()) {
  const sla = (t) => computeSlaStatus(t, now)
  const onTime = (t) => sla(t) === 'On Track'
  const card = cardMaker(ctx, now)
  const newest = (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)
  const byPriority = (a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority)
  const weeks = lastWeeks(now)
  const open = tickets.filter(isOpen)
  const decided = tickets.filter((t) => t.resolvedAt || (isOpen(t) && sla(t) === 'Breached'))
  const resolvedBetween = (from, to) => tickets.filter((t) => within(t.resolvedAt, from, to))
  const today = startOfDay(now)
  return {
    total: tickets.length,
    open: open.length,
    weekly: weeks.map(({ start, end }) => ({
      start: start.toISOString(),
      created: tickets.filter((t) => within(t.createdAt, start, end)).length,
      resolved: resolvedBetween(start, end).length,
    })),
    daily: Array.from({ length: 14 }, (_, i) => {
      const start = addDays(today, i - 13)
      return { date: start.toISOString(), value: tickets.filter((t) => within(t.createdAt, start, addDays(start, 1))).length }
    }),
    created: lastTwoPeriods(now, (from, to) => tickets.filter((t) => within(t.createdAt, from, to)).length),
    // SLA compliance: deadlines met among the resolved tickets and the open ones already past
    // their deadline. `weekly` and `periods` only count the tickets resolved in that time.
    sla: {
      rate: rate(decided.filter(onTime).length, decided.length),
      met: decided.filter(onTime).length,
      decided: decided.length,
      weekly: weeks.map(({ start, end }) => {
        const done = resolvedBetween(start, end)
        return { start: start.toISOString(), value: rate(done.filter(onTime).length, done.length), resolved: done.length }
      }),
      periods: lastTwoPeriods(now, (from, to) => {
        const done = resolvedBetween(from, to)
        return rate(done.filter(onTime).length, done.length)
      }),
      byPriority: PRIORITY_ORDER.map((priority) => {
        const mine = decided.filter((t) => t.priority === priority)
        return { priority, met: mine.filter(onTime).length, decided: mine.length, rate: rate(mine.filter(onTime).length, mine.length) }
      }),
    },
    byStatus: TICKET_STATUSES.map((status) => ({ label: status, value: tickets.filter((t) => t.status === status).length })),
    openBySla: ['On Track', 'At Risk', 'Breached'].map((label) => ({ label, value: open.filter((t) => sla(t) === label).length })),
    openByPriority: PRIORITY_ORDER.map((label) => ({ label, value: open.filter((t) => t.priority === label).length })),
    highPriority: open
      .filter((t) => ['High', 'Critical'].includes(t.priority))
      .sort((a, b) => byPriority(a, b) || new Date(b.createdAt) - new Date(a.createdAt))
      .map(card),
    breached: open.filter((t) => sla(t) === 'Breached').sort(newest).map(card),
    activity: tickets
      .flatMap((t) => t.timeline.map((step) => ({ id: String(step._id), ticketNumber: t.number, subject: t.subject, action: step.action, actor: step.actor, at: iso(step.at), status: t.status })))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 6),
  }
}

// Open work and the results of the last 8 weeks, for each technician.
async function technicianPerformance(tickets, now) {
  const since = lastWeeks(now)[0].start
  const technicians = await User.find({ role: 'Technician' }).select('fullName status safetyStatus').lean()
  return technicians
    .map((technician) => {
      const theirs = tickets.filter((t) => String(t.technician) === String(technician._id))
      const done = theirs.filter((t) => within(t.resolvedAt, since, new Date(now.getTime() + DAY)))
      const hours = done.map((t) => (new Date(t.resolvedAt) - new Date(t.createdAt)) / 3600000)
      return {
        id: String(technician._id),
        name: technician.fullName,
        status: technician.status,
        safetyStatus: technician.safetyStatus ?? 'Normal',
        open: theirs.filter((t) => OPEN_WORK.includes(t.status)).length,
        resolved: done.length,
        onTimeRate: rate(done.filter((t) => computeSlaStatus(t, now) === 'On Track').length, done.length),
        averageHours: hours.length ? Math.round((hours.reduce((sum, h) => sum + h, 0) / hours.length) * 10) / 10 : null,
      }
    })
    .sort((a, b) => b.resolved - a.resolved || b.open - a.open || a.name.localeCompare(b.name))
}

// REQ-8.3: only the technician's own tickets.
export async function technicianDashboard(user) {
  const now = new Date()
  const mine = await liveTickets({ technician: user._id })
  const ctx = await contextFor(mine)
  const card = cardMaker(ctx, now)
  const open = mine.filter((t) => OPEN_WORK.includes(t.status))
  return {
    ...overview(mine, ctx, now),
    counts: {
      assigned: mine.filter((t) => t.status === 'Assigned').length,
      inProgress: mine.filter((t) => ['In Progress', 'Escalated'].includes(t.status)).length,
      waiting: mine.filter((t) => t.status === 'Pending Escalation').length,
      resolved: mine.filter((t) => t.status === 'Resolved').length,
      breached: open.filter((t) => computeSlaStatus(t, now) === 'Breached').length,
    },
    nextDeadlines: open
      .filter((t) => t.slaDeadline && computeSlaStatus(t, now) !== 'Breached')
      .sort((a, b) => new Date(a.slaDeadline) - new Date(b.slaDeadline))
      .slice(0, 3)
      .map(card),
    recent: [...mine].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, 6).map(card),
  }
}

// REQ-8.2
export async function managerDashboard() {
  const now = new Date()
  const all = await liveTickets()
  const [ctx, categories] = await Promise.all([contextFor(all), Category.find().sort({ createdAt: 1 }).lean()])
  const waiting = all.filter((t) => t.status === 'Pending Escalation')
  return {
    ...overview(all, ctx, now),
    escalationRequests: waiting.length,
    oldestEscalationAt: waiting.map((t) => iso(t.updatedAt)).sort()[0] ?? null,
    unassigned: all.filter((t) => !t.technician && UNASSIGNED.includes(t.status)).length,
    byCategory: categories.map((c) => ({ label: c.name, value: all.filter((t) => t.category === c.key).length })).sort((a, b) => b.value - a.value),
    technicians: await technicianPerformance(all, now),
  }
}

// REQ-8.1
export async function adminDashboard() {
  const now = new Date()
  const all = await liveTickets()
  const [ctx, users, pending] = await Promise.all([
    contextFor(all),
    User.find().select('role status').lean(),
    AccountRequest.find({ status: 'Pending' }).select('createdAt').sort({ createdAt: 1 }).lean(),
  ])
  return {
    ...overview(all, ctx, now),
    users: {
      total: users.length,
      active: users.filter((u) => u.status === 'Active').length,
      byRole: ROLES.map((role) => ({ label: role, value: users.filter((u) => u.role === role).length })),
    },
    pendingRequests: pending.length,
    oldestRequestAt: iso(pending[0]?.createdAt),
    technicians: await technicianPerformance(all, now),
  }
}

// --- Menu counters (REQ-6.4) -----------------------------------------------------------------
export async function menuCounts(user) {
  const counts = { unread: await unreadCount(user._id), messages: await unreadMessagesOf(user) }
  if (user.role === 'Technician') counts.newAssignments = await Ticket.countDocuments({ technician: user._id, status: 'Assigned', 'deleted.at': null })
  if (['Manager', 'Admin'].includes(user.role)) {
    const [unassigned, escalations, deleted] = await Promise.all([
      Ticket.countDocuments({ technician: null, status: { $in: UNASSIGNED }, 'deleted.at': null }),
      Ticket.countDocuments({ status: 'Pending Escalation', 'deleted.at': null }),
      Ticket.countDocuments({ 'deleted.at': { $ne: null } }),
    ])
    Object.assign(counts, { unassigned, escalations, deleted })
  }
  if (user.role === 'Admin') counts.pendingRequests = await AccountRequest.countDocuments({ status: 'Pending' })
  return counts
}

// --- Global search (REQ-10.5) ----------------------------------------------------------------
// Managers find tickets and technicians; Admins find tickets, all users and articles.
export async function globalSearch(user, query) {
  const value = text(query.q, { field: 'q' }).toLowerCase().slice(0, 100)
  if (value.length < 2) return { query: value, tickets: [], users: [], articles: [] }
  const pattern = new RegExp(escapeRegExp(value), 'i')
  const owners = await User.find({ role: 'End-User', fullName: pattern }).select('_id').limit(200).lean()
  const tickets = await Ticket.find({
    'deleted.at': null,
    $or: [{ number: pattern }, { subject: pattern }, { description: pattern }, { owner: { $in: owners.map((o) => o._id) } }],
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean()
  const ctx = await contextFor(tickets)
  const people = await User.find({ ...(user.role === 'Admin' ? {} : { role: 'Technician' }), $or: [{ fullName: pattern }, { email: pattern }, { company: pattern }] })
    .collation({ locale: 'en' })
    .sort({ fullName: 1 })
    .limit(20)
    .lean()
  const articles =
    user.role === 'Admin'
      ? await Article.find({ $or: [{ title: pattern }, { summary: pattern }, { tags: pattern }] })
          .sort({ updatedAt: -1 })
          .limit(20)
          .lean()
      : []
  return {
    query: value,
    tickets: tickets.map(cardMaker(ctx, new Date())),
    users: people.map((u) => ({ id: String(u._id), fullName: u.fullName, email: u.email, role: u.role, status: u.status })),
    articles: articles.map((a) => ({ id: String(a._id), title: a.title, status: a.published ? 'Published' : 'Draft' })),
  }
}
