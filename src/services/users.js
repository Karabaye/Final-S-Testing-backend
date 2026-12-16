// Accounts (REQ-1.3, 1.4, 11.3), technicians (REQ-5.1, 5.5) and the own profile (REQ-1.7).
// Only the Admin manages accounts; the Manager only views technicians.
import mongoose from 'mongoose'
import { config } from '../config/env.js'
import { cleanText } from '../lib/clean.js'
import { AppError, assertValid, notFound } from '../lib/errors.js'
import {
  ACCOUNT_STATUSES,
  compact,
  emailError,
  escapeRegExp,
  maxLength,
  OPEN_WORK,
  phoneError,
  required,
  ROLES,
  SAFETY_STATUSES,
  SKILLS,
  STAFF_ROLES,
  text,
} from '../lib/validation.js'
import { LoginChallenge, PasswordReset, User } from '../models/accounts.js'
import { ConversationRead, Ticket } from '../models/tickets.js'
import { MisconductReport, Notification } from '../models/system.js'
import { endLiveSessions, isOnline } from '../realtime/hub.js'
import { workloadOf, workloads } from './assignment.js'
import { audit } from './audit.js'
import { changePassword, hashPassword, makeTemporaryPassword, publicUser } from './auth.js'
import { sendEmail } from './email.js'
import { PHOTO_RULES, removeFiles, storeFiles } from './files.js'
import { refreshBadges } from './notifications.js'
import { computeSlaStatus } from './sla.js'
import { endAllSessions } from './tokens.js'

const COMPANY = 'Isaiah IT Support'

// What the Admin sees of an account (never the password hash).
export const adminView = (user) => ({
  id: String(user._id),
  fullName: user.fullName,
  email: user.email,
  phone: user.phone,
  company: user.company,
  role: user.role,
  status: user.status,
  skills: user.role === 'Technician' ? [...(user.skills ?? [])] : [],
  safetyStatus: user.role === 'Technician' ? user.safetyStatus ?? 'Normal' : null,
  mustChangePassword: user.mustChangePassword,
  createdAt: user.createdAt.toISOString(),
})

const isId = (id) => typeof id === 'string' && mongoose.isValidObjectId(id) && /^[a-f0-9]{24}$/i.test(id)

async function findAccount(id, message = 'This user was not found.') {
  const user = isId(id) ? await User.findById(id) : null
  if (!user) throw notFound('USER_NOT_FOUND', message)
  return user
}

function notSelf(admin, user, what) {
  if (String(admin._id) === String(user._id)) throw new AppError(409, 'OWN_ACCOUNT', `You cannot ${what} your own account.`)
}

function readSkills(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > SKILLS.length) throw new AppError(400, 'VALIDATION', 'Please check the form.', { fields: { skills: 'Choose at least one skill.' } })
  return [...new Set(value.map((skill) => text(skill, { field: 'skills' })))]
}
const skillsError = (skills) => (skills.length && skills.every((s) => SKILLS.includes(s)) ? '' : 'Choose at least one skill.')

// Ends every session and live connection of the person (password reset, account stopped,
// role changed, account deleted).
async function endEverySession(user) {
  await Promise.all([endAllSessions(user._id), LoginChallenge.deleteMany({ user: user._id }), PasswordReset.deleteMany({ user: user._id })])
  endLiveSessions(user._id)
}

export async function listUsers(query) {
  const role = text(query.role, { field: 'role' })
  const status = text(query.status, { field: 'status' })
  const search = text(query.search, { field: 'search' })
  const filter = {}
  if (ROLES.includes(role)) filter.role = role
  if (ACCOUNT_STATUSES.includes(status)) filter.status = status
  if (search) {
    const pattern = new RegExp(escapeRegExp(search.slice(0, 100)), 'i')
    filter.$or = [{ fullName: pattern }, { email: pattern }, { company: pattern }]
  }
  const users = await User.find(filter).collation({ locale: 'en' }).sort({ fullName: 1 }).limit(2000)
  return users.map(adminView)
}

export const getUser = async (id) => adminView(await findAccount(id))

// Staff accounts only (REQ-1.3): customers come through account requests. The temporary
// password is emailed; the person must change it at the first sign-in.
export async function createUser(admin, body) {
  const role = text(body.role, { field: 'role' })
  const skills = readSkills(body.skills)
  const data = {
    fullName: cleanText(text(body.fullName, { field: 'fullName' })),
    email: text(body.email, { field: 'email' }).toLowerCase(),
    phone: text(body.phone, { field: 'phone' }),
    company: cleanText(text(body.company, { field: 'company' })) || COMPANY,
  }
  const errors = compact({
    fullName: required(data.fullName, 'Full name') || maxLength(data.fullName, 120, 'Full name'),
    email: emailError(data.email),
    phone: phoneError(data.phone),
    company: maxLength(data.company, 160, 'Company'),
    role: STAFF_ROLES.includes(role) ? '' : 'Choose a role: Technician, Manager or Admin.',
    skills: role === 'Technician' ? skillsError(skills) : '',
  })
  if (!errors.email && (await User.exists({ email: data.email }))) errors.email = 'An account with this email already exists.'
  assertValid(errors)
  const password = makeTemporaryPassword()
  const user = await User.create({
    ...data,
    role,
    passwordHash: await hashPassword(password),
    mustChangePassword: true,
    status: 'Active',
    ...(role === 'Technician' ? { skills, safetyStatus: 'Normal' } : {}),
  })
  await audit(admin, 'User', 'User created', user.email, user.role)
  const delivery = await sendEmail('welcome', user.email, { name: user.fullName, email: user.email, password, url: `${config.appUrl}/sign-in` })
  refreshBadges([], { staff: true })
  return { user: adminView(user), emailSent: delivery.ok, ...(config.devFields ? { devTemporaryPassword: password } : {}) }
}

// data: { fullName, phone, company, skills[] }. The email and the role are not changed here.
export async function updateUser(admin, id, body) {
  const user = await findAccount(id)
  const skills = readSkills(body.skills)
  const data = {
    fullName: cleanText(text(body.fullName, { field: 'fullName' })),
    phone: text(body.phone, { field: 'phone' }),
    company: cleanText(text(body.company, { field: 'company' })),
  }
  assertValid(
    compact({
      fullName: required(data.fullName, 'Full name') || maxLength(data.fullName, 120, 'Full name'),
      phone: phoneError(data.phone),
      company: maxLength(data.company, 160, 'Company'),
      skills: user.role === 'Technician' ? skillsError(skills) : '',
    }),
  )
  user.fullName = data.fullName
  user.phone = data.phone
  if (data.company) user.company = data.company
  if (user.role === 'Technician') user.skills = skills
  await user.save()
  await audit(admin, 'User', 'User changed', user.email)
  return adminView(user)
}

// A new role takes effect at the next sign-in: the person's sessions end.
export async function changeRole(admin, id, body) {
  const user = await findAccount(id)
  notSelf(admin, user, 'change the role of')
  const role = text(body.role, { field: 'role' })
  const skills = readSkills(body.skills)
  if (!ROLES.includes(role)) throw new AppError(400, 'VALIDATION', 'Choose a role.', { fields: { role: 'Choose a role.' } })
  if (role === user.role) return adminView(user)
  if (user.role === 'Technician' && (await workloadOf(user._id)) > 0) {
    throw new AppError(409, 'HAS_OPEN_TICKETS', 'This technician still has open tickets. Reassign them first.')
  }
  if (role === 'Technician' && skillsError(skills)) throw new AppError(400, 'VALIDATION', 'Choose at least one skill.', { fields: { skills: 'Choose at least one skill.' } })
  const before = user.role
  user.role = role
  if (role === 'Technician') {
    user.skills = skills
    user.safetyStatus = user.safetyStatus ?? 'Normal'
  } else user.skills = undefined
  user.sessionVersion = (user.sessionVersion ?? 0) + 1
  await user.save()
  await endEverySession(user)
  await audit(admin, 'User', 'Role changed', user.email, `${before} to ${role}`)
  refreshBadges([], { staff: true })
  return adminView(user)
}

// Suspended or deactivated users cannot sign in and lose their sessions at once (REQ-1.4).
export async function setStatus(admin, id, body) {
  const user = await findAccount(id)
  notSelf(admin, user, 'suspend or deactivate')
  const status = text(body.status, { field: 'status' })
  if (!ACCOUNT_STATUSES.includes(status)) throw new AppError(400, 'VALIDATION', 'Choose a status.', { fields: { status: 'Choose a status.' } })
  if (status === user.status) return adminView(user)
  user.status = status
  if (status !== 'Active') user.sessionVersion = (user.sessionVersion ?? 0) + 1
  await user.save()
  if (status !== 'Active') await endEverySession(user)
  await audit(admin, 'User', `User ${status === 'Active' ? 'activated' : status.toLowerCase()}`, user.email)
  refreshBadges([], { staff: true })
  return adminView(user)
}

// An account with tickets is kept (deactivate it instead), so the history stays complete.
export async function deleteUser(admin, id) {
  const user = await findAccount(id)
  notSelf(admin, user, 'delete')
  if (await Ticket.exists({ $or: [{ owner: user._id }, { technician: user._id }] })) {
    throw new AppError(409, 'HAS_TICKETS', 'This user has tickets, so the account cannot be deleted. Deactivate it instead.')
  }
  if (await MisconductReport.exists({ $or: [{ owner: user._id }, { technician: user._id }] })) {
    throw new AppError(409, 'HAS_TICKETS', 'This user has Trust Center reports, so the account cannot be deleted. Deactivate it instead.')
  }
  await endEverySession(user)
  await Promise.all([Notification.deleteMany({ user: user._id }), ConversationRead.deleteMany({ user: user._id }), removeFiles(user.photo ? [user.photo] : [])])
  await user.deleteOne()
  await audit(admin, 'User', 'User deleted', user.email)
  refreshBadges([], { staff: true })
  return { ok: true }
}

// A new temporary password is emailed; the person must change it at the next sign-in.
export async function resetUserPassword(admin, id) {
  const user = await findAccount(id)
  const password = makeTemporaryPassword()
  user.passwordHash = await hashPassword(password)
  user.mustChangePassword = true
  user.sessionVersion = (user.sessionVersion ?? 0) + 1
  await user.save()
  await endEverySession(user)
  await audit(admin, 'User', 'Password reset', user.email)
  const delivery = await sendEmail('adminReset', user.email, { name: user.fullName, password, url: `${config.appUrl}/sign-in` })
  return { ok: true, emailSent: delivery.ok, ...(config.devFields ? { devTemporaryPassword: password } : {}) }
}

// --- Technicians (Manager and Admin) ------------------------------------------------
const technicianView = (t, load) => ({
  id: String(t._id),
  fullName: t.fullName,
  email: t.email,
  phone: t.phone,
  skills: [...(t.skills ?? [])],
  status: t.status,
  safetyStatus: t.safetyStatus ?? 'Normal',
  online: isOnline(t._id),
  workload: load.get(String(t._id)) ?? 0,
})

export async function listTechnicians(query) {
  const search = text(query.search, { field: 'search' }).toLowerCase()
  const safetyStatus = text(query.safetyStatus, { field: 'safetyStatus' })
  const skill = text(query.skill, { field: 'skill' })
  const filter = { role: 'Technician' }
  if (SAFETY_STATUSES.includes(safetyStatus)) filter.safetyStatus = safetyStatus
  if (SKILLS.includes(skill)) filter.skills = skill
  const technicians = await User.find(filter).lean()
  const load = await workloads(technicians.map((t) => t._id))
  return technicians
    .filter((t) => !search || `${t.fullName} ${t.email} ${(t.skills ?? []).join(' ')}`.toLowerCase().includes(search))
    .map((t) => technicianView(t, load))
    .sort((a, b) => b.workload - a.workload || a.fullName.localeCompare(b.fullName))
}

// One technician with their tickets and safety history (REQ-5.1, 5.5).
export async function getTechnician(id) {
  const technician = isId(id) ? await User.findOne({ _id: id, role: 'Technician' }).lean() : null
  if (!technician) throw notFound('USER_NOT_FOUND', 'This technician was not found.')
  const [tickets, reports, load] = await Promise.all([
    Ticket.find({ technician: technician._id, 'deleted.at': null }).sort({ createdAt: -1 }).lean(),
    MisconductReport.find({ technician: technician._id }).sort({ createdAt: -1 }).lean(),
    workloads([technician._id]),
  ])
  return {
    ...technicianView(technician, load),
    tickets: tickets.map((t) => ({
      ticketNumber: t.number,
      subject: t.subject,
      status: t.status,
      priority: t.priority,
      slaStatus: computeSlaStatus(t),
      open: OPEN_WORK.includes(t.status),
      flaggedForReassignment: t.flaggedForReassignment,
    })),
    reports: reports.map((r) => ({ id: r.number, ticketNumber: r.ticketNumber, severity: r.severity, status: r.status, reasons: r.reasons, createdAt: r.createdAt.toISOString() })),
  }
}

// --- Own profile ---------------------------------------------------------------------
export async function updateProfile(user, body) {
  const fullName = cleanText(text(body.fullName, { field: 'fullName' }))
  const phone = text(body.phone, { field: 'phone' })
  assertValid(compact({ fullName: required(fullName, 'Name') || maxLength(fullName, 120, 'Name'), phone: phoneError(phone) }))
  user.fullName = fullName
  user.phone = phone
  await user.save()
  return { user: publicUser(user) }
}

// JPG, PNG or WEBP up to 2 MB, content checked (FT-1.7-02).
export async function uploadPhoto(user, files) {
  if (!files?.length) throw new AppError(400, 'FILE_REFUSED', 'Please choose a picture.')
  const [stored] = await storeFiles(files.slice(0, 1), PHOTO_RULES, { kind: 'photo', uploadedBy: user._id }, { picture: true })
  const previous = user.photo
  user.photo = stored._id
  await user.save()
  if (previous) await removeFiles([previous])
  return { user: publicUser(user) }
}

export async function changeOwnPassword(user, body) {
  await changePassword(user, body)
  return { ok: true }
}
