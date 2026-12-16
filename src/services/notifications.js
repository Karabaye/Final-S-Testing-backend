// In-app notifications (REQ-6.3) and the refresh of the menu badges (REQ-6.4).
import { AppError } from '../lib/errors.js'
import { User } from '../models/accounts.js'
import { Ticket } from '../models/tickets.js'
import { Notification } from '../models/system.js'
import { emitToRoles, emitToUser, emitToUsers } from '../realtime/hub.js'

export const unreadCount = (userId) => Notification.countDocuments({ user: userId, isRead: false })

// What the person sees. The link to a ticket is hidden while that ticket is deleted, and
// comes back if staff restore it.
export async function publicNotifications(items) {
  const numbers = [...new Set(items.map((n) => n.ticketNumber).filter(Boolean))]
  const deleted = numbers.length
    ? new Set((await Ticket.find({ number: { $in: numbers }, 'deleted.at': { $ne: null } }).select('number').lean()).map((t) => t.number))
    : new Set()
  return items.map((n) => ({
    id: String(n._id),
    type: n.type,
    title: n.title,
    message: n.message,
    ticketNumber: n.ticketNumber && !deleted.has(n.ticketNumber) ? n.ticketNumber : null,
    isRead: n.isRead,
    createdAt: n.createdAt.toISOString(),
  }))
}

export async function notify(userId, type, title, message, ticketNumber = null) {
  if (!userId) return
  const item = await Notification.create({ user: userId, type, title, message, ticketNumber })
  const [notification] = await publicNotifications([item])
  emitToUser(String(userId), 'notification:new', { notification, count: await unreadCount(userId) })
  emitToUser(String(userId), 'badges:refresh')
}

// Only people whose account exists and is active get it.
export async function notifyUser(userId, type, title, message, ticketNumber = null) {
  if (!userId) return
  const exists = await User.exists({ _id: userId, status: 'Active' })
  if (exists) await notify(userId, type, title, message, ticketNumber)
}

export async function notifyStaff(type, title, message, ticketNumber = null, roles = ['Manager', 'Admin']) {
  const staff = await User.find({ role: { $in: roles }, status: 'Active' }).select('_id').lean()
  await Promise.all(staff.map((person) => notify(person._id, type, title, message, ticketNumber)))
}

export async function sendUnreadCount(userId) {
  emitToUser(String(userId), 'notification:count', { count: await unreadCount(userId) })
  emitToUser(String(userId), 'badges:refresh')
}

// The counters of the menu may have changed for these people (and for the staff).
export function refreshBadges(userIds = [], { staff = true } = {}) {
  emitToUsers(userIds.map(String), 'badges:refresh')
  if (staff) emitToRoles(['Manager', 'Admin'], 'badges:refresh')
}

// --- The notification list of the signed-in person ------------------------------------------
const NOT_FOUND = { status: 404, code: 'NOTIFICATION_NOT_FOUND', message: 'This notification does not exist any more.' }
const isObjectId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)

export async function listNotifications(user) {
  const items = await Notification.find({ user: user._id }).sort({ createdAt: -1 }).limit(500).lean()
  return publicNotifications(items)
}

async function own(user, id) {
  const item = isObjectId(id) ? await Notification.findOne({ _id: id, user: user._id }) : null
  if (!item) throw new AppError(NOT_FOUND.status, NOT_FOUND.code, NOT_FOUND.message)
  return item
}

export async function markNotificationRead(user, id) {
  const item = await own(user, id)
  if (!item.isRead) {
    item.isRead = true
    await item.save()
  }
  await sendUnreadCount(user._id)
  return { ok: true }
}

export async function markAllRead(user) {
  await Notification.updateMany({ user: user._id, isRead: false }, { isRead: true })
  await sendUnreadCount(user._id)
  return { ok: true }
}

export async function deleteNotification(user, id) {
  const item = await own(user, id)
  await item.deleteOne()
  await sendUnreadCount(user._id)
  return { ok: true }
}
