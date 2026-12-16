// Trust Center (REQ-5.2 to 5.7): customers report the technician of their ticket; Managers and
// Admins review the reports; serious reports change the technician's safety status, which
// stops automatic assignment (REQ-5.4, DEF-01).
import { cleanText } from '../lib/clean.js'
import { AppError, assertValid, notFound } from '../lib/errors.js'
import { compact, maxLength, OPEN_WORK, REPORT_REASONS, REPORT_STATUSES, required, SEVERITIES, text } from '../lib/validation.js'
import { User } from '../models/accounts.js'
import { Message, StoredFile, Ticket } from '../models/tickets.js'
import { MisconductReport, nextNumber } from '../models/system.js'
import { audit } from './audit.js'
import { ATTACHMENT_RULES, fileView, fileViews, removeFiles, storeFiles } from './files.js'
import { notifyStaff, notifyUser, refreshBadges } from './notifications.js'
import { actorName, addHistory, ticketChanged } from './tickets.js'

const MANAGER_STATUSES = ['Investigation', 'Warning Issued', 'Resolved', 'Rejected']
const MAX_EVIDENCE = 10
const iso = (date) => (date ? new Date(date).toISOString() : null)

export const reportReasons = () => [...REPORT_REASONS]

// REQ-5.4 (UT-38): a High or Critical report flags a Normal technician; another one puts a
// flagged technician under review. Under Review and Suspended do not change here.
export const nextSafetyStatus = (current, severity) =>
  ['High', 'Critical'].includes(severity) ? ({ Normal: 'Flagged', Flagged: 'Under Review' }[current ?? 'Normal'] ?? null) : null

async function flagAfterSeriousReport(technician, severity) {
  const next = nextSafetyStatus(technician.safetyStatus, severity)
  if (!next) return
  // Only if nobody changed it in the meantime.
  const updated = await User.findOneAndUpdate({ _id: technician._id, safetyStatus: technician.safetyStatus ?? 'Normal' }, { safetyStatus: next })
  if (updated) await audit(null, 'User', 'Safety status changed', technician.email, next)
}

// Reasons come as an array (JSON) or as a JSON text (multipart form).
function readReasons(value) {
  let list = value
  if (typeof value === 'string') {
    try {
      list = value.trim().startsWith('[') ? JSON.parse(value) : [value]
    } catch {
      list = null
    }
  }
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter((r) => typeof r === 'string').map((r) => r.trim()))]
}

const customerView = (r, technicianName, evidence) => ({
  id: r.number,
  ticketNumber: r.ticketNumber,
  technicianName: technicianName ?? r.technicianName,
  reasons: [...r.reasons],
  severity: r.severity,
  description: r.description,
  evidence,
  status: r.status,
  createdAt: iso(r.createdAt),
})

export async function listMyReports(user) {
  const reports = await MisconductReport.find({ owner: user._id }).sort({ createdAt: -1 }).lean()
  const technicians = await User.find({ _id: { $in: reports.map((r) => r.technician) } }).select('fullName').lean()
  const names = new Map(technicians.map((t) => [String(t._id), t.fullName]))
  return Promise.all(reports.map(async (r) => customerView(r, names.get(String(r.technician)), await fileViews(r.evidence))))
}

// REQ-5.2: reasons, severity, a description and at least one evidence file. The chat and the
// history of the ticket are saved with the report as they are now.
export async function createReport(user, ticketNumber, body, files = []) {
  const ticket = await Ticket.findOne({ number: text(ticketNumber, { field: 'ticketNumber' }), owner: user._id, 'deleted.at': null })
  if (!ticket) throw notFound('TICKET_NOT_FOUND', 'This request was not found.')
  const technician = ticket.technician ? await User.findById(ticket.technician) : null
  if (!technician) throw new AppError(409, 'NO_TECHNICIAN', 'No technician is assigned to this request yet.')
  const reasons = readReasons(body.reasons)
  const severity = text(body.severity, { field: 'severity' })
  const description = cleanText(text(body.description, { field: 'description' }))
  assertValid(
    compact({
      reasons: reasons.length && reasons.every((r) => REPORT_REASONS.includes(r)) ? '' : 'Choose at least one reason.',
      severity: SEVERITIES.includes(severity) ? '' : 'Choose how serious it is.',
      description: required(description, 'Description') || maxLength(description, 5000, 'Description'),
      evidence: files.length ? (files.length > MAX_EVIDENCE ? `You can add up to ${MAX_EVIDENCE} files.` : '') : 'At least one evidence file is required.',
    }),
  )
  const number = await nextNumber('report', 'RP')
  const evidence = await storeFiles(files, ATTACHMENT_RULES, { kind: 'evidence', uploadedBy: user._id, reportNumber: number })
  try {
    const conversation = `ticket:${ticket.number}`
    const messages = await Message.find({ conversation }).sort({ createdAt: 1 }).lean()
    const messageFileIds = messages.flatMap((m) => m.files)
    const messageFiles = messageFileIds.length ? await StoredFile.find({ _id: { $in: messageFileIds } }).lean() : []
    const fileById = new Map(messageFiles.map((f) => [String(f._id), fileView(f)]))
    const now = new Date()
    const report = await MisconductReport.create({
      number,
      owner: user._id,
      ticketNumber: ticket.number,
      technician: technician._id,
      technicianName: technician.fullName,
      reasons,
      severity,
      description,
      evidence: evidence.map((f) => f._id),
      status: 'Submitted',
      snapshot: {
        messages: messages.map((m) => ({
          id: String(m._id),
          senderName: m.senderName,
          text: m.text,
          files: m.files.map((id) => fileById.get(String(id))).filter(Boolean),
          createdAt: m.createdAt.toISOString(),
        })),
        timeline: ticket.timeline.map((s) => ({ id: String(s._id), at: s.at.toISOString(), actor: s.actor, action: s.action, detail: s.detail ?? '' })),
      },
      history: [{ status: 'Submitted', at: now, by: user.fullName, note: 'Report sent.' }],
    })
    // The files of the saved chat stay even if the messages or the ticket are removed later.
    if (messageFileIds.length) await StoredFile.updateMany({ _id: { $in: messageFileIds }, reportNumber: null }, { reportNumber: number })
    await flagAfterSeriousReport(technician, severity)
    await notifyStaff('report', 'New misconduct report', `${report.number} about ${technician.fullName} (${severity}).`)
    await audit(user, 'Trust Center', 'Report received', report.number, `About ${technician.fullName}`)
    await notifyUser(user._id, 'report', 'Report received', `We received your report ${report.number}.`, ticket.number)
    refreshBadges([], { staff: true })
    return customerView(report, technician.fullName, await fileViews(report.evidence))
  } catch (error) {
    await removeFiles(evidence.map((f) => f._id))
    throw error
  }
}

// --- Review by Managers and Admins ------------------------------------------------------
// A Manager never gets "Suspended", and only an Admin can change a report already Suspended.
export function statusesFor(user, report) {
  if (report.status === 'Suspended' && user.role !== 'Admin') return []
  const all = user.role === 'Admin' ? [...MANAGER_STATUSES, 'Suspended'] : MANAGER_STATUSES
  return all.filter((status) => status !== report.status)
}

async function namesOf(reports) {
  const ids = [...new Set(reports.flatMap((r) => [String(r.owner), String(r.technician)]))]
  const users = await User.find({ _id: { $in: ids } }).select('fullName safetyStatus').lean()
  return new Map(users.map((u) => [String(u._id), u]))
}

const listView = (r, people) => ({
  id: r.number,
  ticketNumber: r.ticketNumber,
  technicianId: String(r.technician),
  technicianName: people.get(String(r.technician))?.fullName ?? r.technicianName,
  customerName: people.get(String(r.owner))?.fullName ?? 'Unknown',
  reasons: [...r.reasons],
  severity: r.severity,
  status: r.status,
  createdAt: iso(r.createdAt),
})

export async function listReports(query) {
  const status = text(query.status, { field: 'status' })
  const severity = text(query.severity, { field: 'severity' })
  const technicianId = text(query.technicianId, { field: 'technicianId' })
  const search = text(query.search, { field: 'search' }).toLowerCase()
  const filter = {}
  if (REPORT_STATUSES.includes(status)) filter.status = status
  if (SEVERITIES.includes(severity)) filter.severity = severity
  if (/^[a-f0-9]{24}$/i.test(technicianId)) filter.technician = technicianId
  const reports = await MisconductReport.find(filter).sort({ createdAt: -1 }).limit(2000).lean()
  const people = await namesOf(reports)
  return reports
    .map((r) => listView(r, people))
    .filter((r) => !search || `${r.id} ${r.ticketNumber} ${r.technicianName} ${r.customerName}`.toLowerCase().includes(search))
}

async function findReport(id) {
  const report = await MisconductReport.findOne({ number: text(id, { field: 'id' }) })
  if (!report) throw notFound('REPORT_NOT_FOUND', 'This report was not found.')
  return report
}

async function fullView(user, report) {
  const people = await namesOf([report])
  const technician = people.get(String(report.technician))
  return {
    ...listView(report, people),
    description: report.description,
    evidence: await fileViews(report.evidence),
    snapshot: { messages: report.snapshot?.messages ?? [], timeline: report.snapshot?.timeline ?? [] },
    history: report.history.map((h) => ({ status: h.status, at: iso(h.at), by: h.by, note: h.note ?? '' })),
    technician: technician ? { id: String(technician._id), name: technician.fullName, safetyStatus: technician.safetyStatus ?? 'Normal' } : null,
    technicianResponse: report.technicianResponse?.text ? { text: report.technicianResponse.text, at: iso(report.technicianResponse.at) } : null,
    allowedStatuses: statusesFor(user, report),
  }
}

export const getReport = async (user, id) => fullView(user, await findReport(id))

export async function updateReportStatus(user, id, body) {
  const report = await findReport(id)
  const status = text(body.status, { field: 'status' })
  const note = cleanText(text(body.note, { field: 'note' }))
  if (!REPORT_STATUSES.includes(status)) throw new AppError(400, 'VALIDATION', 'Choose a status.', { fields: { status: 'Choose a status.' } })
  if (note.length > 2000) throw new AppError(400, 'VALIDATION', 'The note must be 2000 characters or fewer.', { fields: { note: 'The note must be 2000 characters or fewer.' } })
  if (status === 'Suspended' && user.role !== 'Admin') throw new AppError(403, 'FORBIDDEN', 'Only an Admin can apply Suspended.')
  if (!statusesFor(user, report).includes(status)) throw new AppError(409, 'NOT_ALLOWED_NOW', 'This status cannot be chosen now.')
  const before = report.status
  const updated = await MisconductReport.findOneAndUpdate(
    { _id: report._id, status: before },
    { status, $push: { history: { status, at: new Date(), by: actorName(user), note } } },
    { returnDocument: 'after' },
  )
  if (!updated) throw new AppError(409, 'NOT_ALLOWED_NOW', 'Someone else changed this report at the same moment. The page now shows the latest status.')
  await audit(user, 'Trust Center', 'Report status changed', updated.number, `${before} to ${status}`)
  await notifyUser(updated.owner, 'report', 'Report updated', `Your report ${updated.number} is now: ${status}.`, null)
  if (status === 'Suspended') await suspendTechnician(user, updated.technician)
  refreshBadges([], { staff: true })
  return fullView(user, updated)
}

// REQ-5.6: the open tickets of a suspended technician are flagged for a Manager to reassign.
async function suspendTechnician(admin, technicianId) {
  const technician = await User.findOneAndUpdate({ _id: technicianId, role: 'Technician' }, { safetyStatus: 'Suspended' }, { returnDocument: 'after' })
  if (!technician) return
  const open = await Ticket.find({ technician: technicianId, 'deleted.at': null, status: { $in: OPEN_WORK } })
  for (const ticket of open) {
    ticket.flaggedForReassignment = true
    addHistory(ticket, 'System', 'Flagged for reassignment', `${technician.fullName} is suspended.`)
    await ticket.save()
    ticketChanged(ticket)
  }
  await audit(admin, 'User', 'Safety status changed', technician.email, 'Suspended')
  await notifyStaff('report', 'Technician suspended', `${technician.fullName} is suspended. ${open.length} open tickets need a new technician.`, null, ['Manager'])
}

// REQ-5.7 (SRS: Partial, no screen): the technician answers a report about them.
export async function respondToReport(user, id, body) {
  const report = await findReport(id)
  if (String(report.technician) !== String(user._id)) throw notFound('REPORT_NOT_FOUND', 'This report was not found.')
  const response = cleanText(text(body.text, { field: 'text' }))
  assertValid(compact({ text: required(response, 'Your answer') || maxLength(response, 5000, 'Your answer') }))
  report.technicianResponse = { text: response, at: new Date() }
  report.history.push({ status: report.status, at: new Date(), by: actorName(user), note: `Technician's answer: ${response}` })
  await report.save()
  await audit(user, 'Trust Center', 'Technician answered a report', report.number)
  await notifyStaff('report', 'Technician answered a report', `${user.fullName} answered report ${report.number}.`)
  return { ok: true }
}

