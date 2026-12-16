// Messages (REQ-6.1, 6.2, 6.4). Conversation ids:
//   "ticket:<number>"                 the customer and the technician of a ticket (Managers and
//                                     Admins may read and moderate it from the ticket page);
//   "team:<technicianId>:<managerId>" a technician and a manager;
//   "direct:<adminId>:<staffId>"      an Admin and a manager or a technician.
// Only the people of a conversation get its messages and live events (IT-06).
import mongoose from 'mongoose'
import { cleanText } from '../lib/clean.js'
import { AppError, notFound } from '../lib/errors.js'
import { text } from '../lib/validation.js'
import { User } from '../models/accounts.js'
import { ConversationRead, Message, StoredFile, Ticket } from '../models/tickets.js'
import { emitToUsers, emitToViewers, isOnline, isTyping, isViewing, presence, setJoinCheck, setTyping } from '../realtime/hub.js'
import { audit } from './audit.js'
import { ATTACHMENT_RULES, fileUrl, fileView, removeFiles, storeFiles } from './files.js'
import { notifyUser } from './notifications.js'

const MANAGERS = ['Manager', 'Admin']
const ROLE_LABEL = { 'End-User': 'Customer' }
const MAX_FILES = 10
const MAX_TEXT = 5000
const roleLabel = (role) => ROLE_LABEL[role] ?? role ?? ''
const idOf = (user) => String(user._id ?? user.id)
const isObjectId = (value) => /^[a-f0-9]{24}$/i.test(value ?? '')
const EPOCH = new Date(0)

export const teamChatId = (technicianId, managerId) => `team:${technicianId}:${managerId}`
export const directChatId = (adminId, staffId) => `direct:${adminId}:${staffId}`
export const ticketChatOpen = (ticket) => Boolean(ticket.technician) && ticket.status !== 'Closed'

// { kind: 'ticket', ticketNumber } or { kind: 'team' | 'direct', members: [id, id] }, or null.
export function parseConversation(id) {
  if (typeof id !== 'string' || id.length > 120) return null
  const [kind, first, second, extra] = id.split(':')
  if (extra !== undefined) return null
  if (kind === 'ticket' && /^TK-\d{1,12}$/.test(first ?? '') && second === undefined) return { kind, ticketNumber: first }
  if (['team', 'direct'].includes(kind) && isObjectId(first) && isObjectId(second) && first !== second) return { kind, members: [first, second] }
  return null
}

// --- Access ---------------------------------------------------------------------------
// A ticket chat: the customer (own ticket), the technician (assigned), Managers and Admins.
export async function findChatTicket(user, ticketNumber) {
  const ticket = await Ticket.findOne({ number: text(ticketNumber, { field: 'ticketNumber' }), 'deleted.at': null })
  const id = idOf(user)
  const allowed =
    ticket &&
    ((user.role === 'End-User' && String(ticket.owner) === id) ||
      (user.role === 'Technician' && String(ticket.technician) === id) ||
      MANAGERS.includes(user.role))
  if (!allowed) throw notFound('TICKET_NOT_FOUND', 'This request was not found.')
  return ticket
}

// The two members of a team or direct chat, with the roles each place needs.
async function pairOf(ref, user) {
  const [first, second] = ref.members
  const id = idOf(user)
  if (id !== first && id !== second) return null
  const people = await User.find({ _id: { $in: [first, second] }, status: 'Active' }).select('fullName role photo').lean()
  const a = people.find((p) => String(p._id) === first)
  const b = people.find((p) => String(p._id) === second)
  if (!a || !b) return null
  const fits = ref.kind === 'team' ? a.role === 'Technician' && b.role === 'Manager' : a.role === 'Admin' && ['Manager', 'Technician'].includes(b.role)
  return fits ? { peerId: id === first ? second : first } : null
}

// One conversation of this person: { id, kind, ticket, peerId, open }; throws 404 otherwise.
export async function resolveConversation(user, id) {
  const ref = parseConversation(id)
  const missing = () => notFound('CONVERSATION_NOT_FOUND', 'This conversation was not found.')
  if (!ref) throw missing()
  if (ref.kind === 'ticket') {
    if (!['End-User', 'Technician'].includes(user.role)) throw missing()
    const ticket = await Ticket.findOne({ number: ref.ticketNumber, 'deleted.at': null }).lean()
    const me = idOf(user)
    const mine = ticket && (user.role === 'End-User' ? String(ticket.owner) === me : String(ticket.technician) === me)
    if (!mine || !ticket.technician) throw missing()
    return { id, kind: 'ticket', ticket, peerId: String(user.role === 'End-User' ? ticket.technician : ticket.owner), open: ticketChatOpen(ticket) }
  }
  const pair = await pairOf(ref, user)
  if (!pair) throw missing()
  return { id, kind: ref.kind, ticket: null, peerId: pair.peerId, open: true }
}

// Live connections may open a conversation the person takes part in, or a ticket chat they may read.
setJoinCheck(async (socketUser, conversation) => {
  const ref = parseConversation(conversation)
  if (!ref) return false
  try {
    if (ref.kind === 'ticket') await findChatTicket(socketUser, ref.ticketNumber)
    else await resolveConversation(socketUser, conversation)
    return true
  } catch {
    return false
  }
})

// --- Conversations of a person ------------------------------------------------------------
// The customer: own tickets with a technician. The technician: assigned tickets (open chats,
// and closed ones with messages), one chat with each manager and each Admin. The manager: one
// chat with each technician and each Admin. The Admin: one with each manager and technician.
export async function conversationsOf(user) {
  const me = idOf(user)
  const list = []
  if (['End-User', 'Technician'].includes(user.role)) {
    const filter = user.role === 'End-User' ? { owner: me, technician: { $ne: null } } : { technician: me }
    const tickets = await Ticket.find({ ...filter, 'deleted.at': null }).select('number subject status priority owner technician').lean()
    const closed = tickets.filter((t) => !ticketChatOpen(t)).map((t) => `ticket:${t.number}`)
    const withMessages = new Set(closed.length ? await Message.distinct('conversation', { conversation: { $in: closed } }) : [])
    for (const ticket of tickets) {
      const id = `ticket:${ticket.number}`
      if (!ticketChatOpen(ticket) && !withMessages.has(id)) continue
      list.push({ id, kind: 'ticket', ticket, peerId: String(user.role === 'End-User' ? ticket.technician : ticket.owner), open: ticketChatOpen(ticket) })
    }
  }
  const active = (roles) => User.find({ role: { $in: roles }, status: 'Active', _id: { $ne: me } }).select('_id role').lean()
  if (user.role === 'Technician') {
    for (const manager of await active(['Manager'])) list.push({ id: teamChatId(me, manager._id), kind: 'team', ticket: null, peerId: String(manager._id), open: true })
  }
  if (user.role === 'Manager') {
    for (const technician of await active(['Technician'])) list.push({ id: teamChatId(technician._id, me), kind: 'team', ticket: null, peerId: String(technician._id), open: true })
  }
  if (user.role === 'Admin') {
    for (const staff of await active(['Manager', 'Technician'])) list.push({ id: directChatId(me, staff._id), kind: 'direct', ticket: null, peerId: String(staff._id), open: true })
  }
  if (['Technician', 'Manager'].includes(user.role)) {
    for (const admin of await active(['Admin'])) list.push({ id: directChatId(admin._id, me), kind: 'direct', ticket: null, peerId: String(admin._id), open: true })
  }
  return list
}

async function lastReads(userId, ids) {
  const reads = ids.length ? await ConversationRead.find({ user: userId, conversation: { $in: ids } }).lean() : []
  return new Map(reads.map((r) => [r.conversation, r.lastReadAt]))
}

// Unread messages per conversation: written by somebody else after the person last read it.
async function unreadCounts(userId, ids) {
  if (!ids.length) return new Map()
  const reads = await lastReads(userId, ids)
  const rows = await Message.aggregate([
    { $match: { sender: { $ne: new mongoose.Types.ObjectId(String(userId)) }, $or: ids.map((id) => ({ conversation: id, createdAt: { $gt: reads.get(id) ?? EPOCH } })) } },
    { $group: { _id: '$conversation', count: { $sum: 1 } } },
  ])
  return new Map(rows.map((row) => [row._id, row.count]))
}

export async function unreadMessagesOf(user) {
  const conversations = await conversationsOf(user)
  const counts = await unreadCounts(idOf(user), conversations.map((c) => c.id))
  return [...counts.values()].reduce((sum, n) => sum + n, 0)
}

// A person in a conversation, with "online" and "typing".
async function peopleViews(ids, conversation) {
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select('fullName role photo').lean() : []
  return ids.map((id) => {
    const u = users.find((p) => String(p._id) === String(id))
    const online = isOnline(id)
    return { id: String(id), name: u?.fullName ?? 'Unknown', role: roleLabel(u?.role), photoUrl: fileUrl(u?.photo), online, typing: online && isTyping(conversation, id) }
  })
}

export async function listConversations(user) {
  const me = idOf(user)
  const conversations = await conversationsOf(user)
  const ids = conversations.map((c) => c.id)
  const [lastRows, unread, peers] = await Promise.all([
    ids.length
      ? Message.aggregate([{ $match: { conversation: { $in: ids } } }, { $sort: { createdAt: 1 } }, { $group: { _id: '$conversation', last: { $last: '$$ROOT' } } }])
      : [],
    unreadCounts(me, ids),
    Promise.all(conversations.map((c) => peopleViews([c.peerId], c.id).then(([p]) => p))),
  ])
  const lastOf = new Map(lastRows.map((row) => [row._id, row.last]))
  return conversations
    .map((c, index) => {
      const last = lastOf.get(c.id)
      const peer = peers[index]
      return {
        id: c.id,
        kind: c.kind,
        title: peer.name,
        peer,
        ticketNumber: c.ticket?.number ?? null,
        subject: c.ticket?.subject ?? null,
        status: c.ticket?.status ?? null,
        priority: c.ticket?.priority ?? null,
        open: c.open,
        last: last ? { text: last.text, files: last.files.length, at: last.createdAt.toISOString(), mine: String(last.sender) === me } : null,
        unread: unread.get(c.id) ?? 0,
      }
    })
    .sort((a, b) => (b.last?.at ?? '').localeCompare(a.last?.at ?? '') || a.title.localeCompare(b.title))
}

// --- Messages ---------------------------------------------------------------------------
async function messageContext(messages) {
  const fileIds = messages.flatMap((m) => m.files)
  const senderIds = [...new Set(messages.map((m) => String(m.sender)))]
  const [files, senders] = await Promise.all([
    fileIds.length ? StoredFile.find({ _id: { $in: fileIds } }).lean() : [],
    senderIds.length ? User.find({ _id: { $in: senderIds } }).select('role').lean() : [],
  ])
  return { files: new Map(files.map((f) => [String(f._id), fileView(f)])), roles: new Map(senders.map((s) => [String(s._id), s.role])) }
}
const filesOf = (message, ctx) => message.files.map((id) => ctx.files.get(String(id))).filter(Boolean)

// Ticket chat: senders delete their own messages; Managers and Admins delete any (REQ-6.1).
const mayDeleteInTicket = (user, ticket, message) => ticketChatOpen(ticket) && (String(message.sender) === idOf(user) || MANAGERS.includes(user.role))

const ticketMessageView = (user, ticket, ctx) => (m) => ({
  id: String(m._id),
  senderName: m.senderName,
  senderRole: ctx.roles.get(String(m.sender)) ?? '',
  isMine: String(m.sender) === idOf(user),
  canDelete: mayDeleteInTicket(user, ticket, m),
  text: m.text,
  files: filesOf(m, ctx),
  createdAt: m.createdAt.toISOString(),
})

export async function listTicketMessages(user, ticketNumber) {
  const ticket = await findChatTicket(user, ticketNumber)
  const messages = await Message.find({ conversation: `ticket:${ticket.number}` }).sort({ createdAt: 1 }).lean()
  const ctx = await messageContext(messages)
  return messages.map(ticketMessageView(user, ticket, ctx))
}

// Conversation view: `seen` = the other person has read it (only for your own messages).
export async function conversationMessages(user, id) {
  const conversation = await resolveConversation(user, id)
  const messages = await Message.find({ conversation: id }).sort({ createdAt: 1 }).lean()
  const [ctx, reads] = await Promise.all([messageContext(messages), lastReads(conversation.peerId, [id])])
  const readByPeer = reads.get(id) ?? EPOCH
  const me = idOf(user)
  return messages.map((m) => {
    const isMine = String(m.sender) === me
    return {
      id: String(m._id),
      senderName: m.senderName,
      senderRole: roleLabel(ctx.roles.get(String(m.sender))),
      isMine,
      canDelete: conversation.open && isMine,
      text: m.text,
      files: filesOf(m, ctx),
      createdAt: m.createdAt.toISOString(),
      seen: isMine && m.createdAt <= readByPeer,
    }
  })
}

function readMessage(body, files) {
  const value = cleanText(text(body.text, { field: 'text' }))
  if (!value && !files.length) throw new AppError(400, 'EMPTY_MESSAGE', 'Write a message or add a file.')
  if (value.length > MAX_TEXT) throw new AppError(400, 'VALIDATION', `A message must be ${MAX_TEXT} characters or fewer.`, { fields: { text: `A message must be ${MAX_TEXT} characters or fewer.` } })
  if (files.length > MAX_FILES) throw new AppError(400, 'FILE_REFUSED', `You can add up to ${MAX_FILES} files.`)
  return value
}

async function saveMessage(user, conversation, ticketNumber, value, files) {
  const stored = await storeFiles(files, ATTACHMENT_RULES, { kind: 'message', uploadedBy: user._id, ticketNumber, conversation })
  try {
    const message = await Message.create({ conversation, ticketNumber, sender: user._id, senderName: user.fullName, text: value, files: stored.map((f) => f._id) })
    await markRead(user, conversation)
    return message
  } catch (error) {
    await removeFiles(stored.map((f) => f._id))
    throw error
  }
}

const participantsOfTicket = (ticket) => [ticket.owner, ticket.technician].filter(Boolean).map(String)

// Every browser that shows this ticket chat gets the message shaped for its user.
async function publishTicketMessage(ticket, message) {
  const ctx = await messageContext([message])
  await emitToViewers(`ticket:${ticket.number}`, 'chat:message', async (viewer) => {
    const viewerUser = { _id: viewer.id, role: viewer.role }
    return { conversation: `ticket:${ticket.number}`, message: ticketMessageView(viewerUser, ticket, ctx)(message) }
  })
  emitToUsers(participantsOfTicket(ticket), 'inbox:changed')
  emitToUsers(participantsOfTicket(ticket), 'badges:refresh')
}

export async function sendTicketMessage(user, ticketNumber, body, files = []) {
  const ticket = await findChatTicket(user, ticketNumber)
  if (!ticketChatOpen(ticket)) throw new AppError(409, 'CHAT_CLOSED', 'The chat of this request is closed.')
  const value = readMessage(body, files)
  const conversation = `ticket:${ticket.number}`
  const message = await saveMessage(user, conversation, ticket.number, value, files)
  await publishTicketMessage(ticket, message)
  // A person gets a notification only when they do not have this chat open.
  if (user.role === 'End-User') {
    if (!isViewing(conversation, ticket.technician)) await notifyUser(ticket.technician, 'message', 'New message', `${user.fullName} wrote about ${ticket.number}.`, ticket.number)
  } else if (String(ticket.owner) !== idOf(user) && !isViewing(conversation, ticket.owner)) {
    await notifyUser(ticket.owner, 'message', 'New message', `${user.fullName} wrote to you about "${ticket.subject}".`, ticket.number)
  }
  const ctx = await messageContext([message])
  return ticketMessageView(user, ticket, ctx)(message.toObject())
}

async function removeMessage(conversation, message) {
  await Message.deleteOne({ _id: message._id })
  // Files kept in a misconduct report snapshot stay (REQ-5.2).
  const files = message.files.length ? await StoredFile.find({ _id: { $in: message.files }, reportNumber: null }).select('_id').lean() : []
  await removeFiles(files.map((f) => f._id))
  await emitToViewers(conversation, 'chat:deleted', () => ({ conversation, messageId: String(message._id) }))
}

export async function deleteTicketMessage(user, ticketNumber, messageId) {
  const ticket = await findChatTicket(user, ticketNumber)
  const conversation = `ticket:${ticket.number}`
  const message = isObjectId(messageId) ? await Message.findOne({ _id: messageId, conversation }).lean() : null
  if (!message) throw notFound('MESSAGE_NOT_FOUND', 'This message does not exist any more.')
  if (!mayDeleteInTicket(user, ticket, message)) throw new AppError(403, 'FORBIDDEN', 'You can delete only your own messages.')
  await removeMessage(conversation, message)
  emitToUsers(participantsOfTicket(ticket), 'inbox:changed')
  emitToUsers(participantsOfTicket(ticket), 'badges:refresh')
  if (String(message.sender) !== idOf(user)) await audit(user, 'Ticket', 'Chat message deleted', ticket.number, `Message of ${message.senderName}`)
  return { ok: true }
}

export async function ticketTyping(user, ticketNumber) {
  const ticket = await findChatTicket(user, ticketNumber)
  setTyping(`ticket:${ticket.number}`, idOf(user))
  return { ok: true }
}

// Team and direct chats; ticket chats go through the ticket functions above.
export async function sendConversationMessage(user, id, body, files = []) {
  const ref = parseConversation(id)
  if (ref?.kind === 'ticket') {
    await resolveConversation(user, id)
    return sendTicketMessage(user, ref.ticketNumber, body, files)
  }
  const conversation = await resolveConversation(user, id)
  const value = readMessage(body, files)
  const message = await saveMessage(user, id, null, value, files)
  await emitToViewers(id, 'chat:message', () => ({ conversation: id, message: { id: String(message._id) } }))
  emitToUsers([idOf(user), conversation.peerId], 'inbox:changed')
  emitToUsers([conversation.peerId], 'badges:refresh')
  if (!isViewing(id, conversation.peerId)) await notifyUser(conversation.peerId, 'message', 'New message', `${user.fullName} sent you a message.`)
  return { id: String(message._id) }
}

export async function deleteConversationMessage(user, id, messageId) {
  const ref = parseConversation(id)
  if (ref?.kind === 'ticket') {
    await resolveConversation(user, id)
    return deleteTicketMessage(user, ref.ticketNumber, messageId)
  }
  const conversation = await resolveConversation(user, id)
  const message = isObjectId(messageId) ? await Message.findOne({ _id: messageId, conversation: id }).lean() : null
  if (!message) throw notFound('MESSAGE_NOT_FOUND', 'This message does not exist any more.')
  if (String(message.sender) !== idOf(user)) throw new AppError(403, 'FORBIDDEN', 'You can delete only your own messages.')
  await removeMessage(id, message)
  emitToUsers([idOf(user), conversation.peerId], 'inbox:changed')
  emitToUsers([conversation.peerId], 'badges:refresh')
  return { ok: true }
}

export async function conversationTyping(user, id) {
  const ref = parseConversation(id)
  if (ref?.kind === 'ticket') return ticketTyping(user, ref.ticketNumber)
  await resolveConversation(user, id)
  setTyping(id, idOf(user))
  return { ok: true }
}

async function markRead(user, conversation) {
  await ConversationRead.findOneAndUpdate({ user: user._id, conversation }, { lastReadAt: new Date() }, { upsert: true })
}

// The person has read the conversation up to now. Nothing happens for a chat the person does
// not take part in (a Manager on a ticket page).
export async function markConversationRead(user, id) {
  try {
    await resolveConversation(user, id)
  } catch {
    return { ok: true }
  }
  await markRead(user, id)
  emitToUsers([idOf(user)], 'badges:refresh')
  emitToUsers([idOf(user)], 'inbox:changed')
  await emitToViewers(id, 'chat:read', (viewer) => (viewer.id === idOf(user) ? null : { conversation: id }))
  return { ok: true }
}

// --- Presence -----------------------------------------------------------------------------
// Everybody in the conversation except the person looking at it.
async function peopleFor(viewer, conversation) {
  const ref = parseConversation(conversation)
  if (!ref) return []
  let ids
  if (ref.kind === 'ticket') {
    const ticket = await Ticket.findOne({ number: ref.ticketNumber }).select('owner technician').lean()
    if (!ticket) return []
    const staff = await User.find({ role: { $in: MANAGERS }, status: 'Active' }).select('_id').lean()
    ids = [...new Set([ticket.owner, ticket.technician, ...staff.map((s) => s._id)].filter(Boolean).map(String))]
  } else ids = ref.members
  return peopleViews(
    ids.filter((id) => id !== viewer.id),
    conversation,
  )
}

presence.on('change', (conversation) => {
  emitToViewers(conversation, 'chat:presence', async (viewer) => ({ conversation, people: await peopleFor(viewer, conversation) })).catch(() => {})
})

// The first list of people when a chat opens (the live updates follow).
export const presenceOf = (user, conversation) => peopleFor({ id: idOf(user) }, conversation)
