// Who may download a stored file (GET /api/files/:id). The answer for a file the person may
// not see is the same as for a file that does not exist.
import { notFound } from '../lib/errors.js'
import { StoredFile, Ticket } from '../models/tickets.js'
import { MisconductReport } from '../models/system.js'
import { parseConversation } from './chat.js'

const MANAGERS = ['Manager', 'Admin']
const isObjectId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)

async function maySeeTicket(user, ticketNumber) {
  const ticket = await Ticket.findOne({ number: ticketNumber }).select('owner technician deleted').lean()
  if (!ticket) return false
  if (MANAGERS.includes(user.role)) return true
  if (ticket.deleted?.at) return false
  const me = String(user._id)
  return (user.role === 'End-User' && String(ticket.owner) === me) || (user.role === 'Technician' && String(ticket.technician) === me)
}

async function maySeeReport(user, reportNumber) {
  if (MANAGERS.includes(user.role)) return true
  return Boolean(await MisconductReport.exists({ number: reportNumber, owner: user._id }))
}

function maySeeConversation(user, conversation) {
  const ref = parseConversation(conversation)
  return Boolean(ref && ref.kind !== 'ticket' && ref.members.includes(String(user._id)))
}

export async function findFileFor(user, id) {
  const file = isObjectId(id) ? await StoredFile.findById(id).lean() : null
  const missing = () => notFound('FILE_NOT_FOUND', 'This file was not found.')
  if (!file) throw missing()
  let allowed = false
  if (file.kind === 'photo') allowed = true // profile pictures appear in chats and lists
  if (!allowed && file.ticketNumber) allowed = await maySeeTicket(user, file.ticketNumber)
  if (!allowed && file.conversation && !file.ticketNumber) allowed = maySeeConversation(user, file.conversation)
  if (!allowed && file.reportNumber) allowed = await maySeeReport(user, file.reportNumber)
  if (!allowed) throw missing()
  return file
}
