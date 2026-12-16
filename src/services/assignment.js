// Automatic assignment (REQ-3.4, 5.4; UT-30 to UT-34, IT-05, IT-09).
// An active technician with the required skill and the lowest open workload is chosen.
// Never chosen: Flagged, Under Review or Suspended technicians (DEF-01), and technicians who
// have not set their own password yet (DEF-12).
import { OPEN_WORK } from '../lib/validation.js'
import { User } from '../models/accounts.js'
import { Category, Ticket } from '../models/tickets.js'
import { skillOfLabel } from './classification/keywordEngine.js'

// The skill a ticket needs: from its classification, else from its category.
export function requiredSkill(ticket, categories = []) {
  return skillOfLabel(ticket.classification?.category) ?? categories.find((c) => c.key === ticket.category)?.skill ?? 'General IT'
}

// Open work of technicians: Map<id, count>.
export async function workloads(technicianIds = null) {
  const match = { technician: technicianIds ? { $in: technicianIds } : { $ne: null }, status: { $in: OPEN_WORK }, 'deleted.at': null }
  const rows = await Ticket.aggregate([{ $match: match }, { $group: { _id: '$technician', count: { $sum: 1 } } }])
  return new Map(rows.map((row) => [String(row._id), row.count]))
}

export const workloadOf = async (technicianId) => (await workloads([technicianId])).get(String(technicianId)) ?? 0

// May this technician be chosen automatically?
export const isEligible = (technician, skill) =>
  technician.role === 'Technician' &&
  technician.status === 'Active' &&
  technician.safetyStatus === 'Normal' &&
  !technician.mustChangePassword &&
  Boolean(technician.passwordHash) &&
  (technician.skills ?? []).includes(skill)

// Pure choice (unit tests): lowest workload, then the oldest account.
export function chooseTechnician(technicians, skill, load = new Map()) {
  return (
    technicians
      .filter((t) => isEligible(t, skill))
      .sort((a, b) => (load.get(String(a._id)) ?? 0) - (load.get(String(b._id)) ?? 0) || new Date(a.createdAt) - new Date(b.createdAt))[0] ?? null
  )
}

// Returns the technician to assign, or null (the ticket goes to the unassigned queue).
export async function autoAssignTechnician(ticket) {
  const categories = await Category.find().lean()
  const skill = requiredSkill(ticket, categories)
  const technicians = await User.find({ role: 'Technician', status: 'Active', safetyStatus: 'Normal', mustChangePassword: false, skills: skill }).lean()
  if (!technicians.length) return null
  return chooseTechnician(technicians, skill, await workloads(technicians.map((t) => t._id)))
}
