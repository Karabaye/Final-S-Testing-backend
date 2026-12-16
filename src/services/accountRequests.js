// Account requests of visitors, reviewed by the Admin (REQ-1.1, 1.2).
// C1: the subscription check of REQ-2.x is not built; it would be added in submitRequest.
import { config } from '../config/env.js'
import { withTransaction } from '../config/db.js'
import { cleanText } from '../lib/clean.js'
import { AppError, assertValid, notFound } from '../lib/errors.js'
import { compact, emailError, escapeRegExp, maxLength, phoneError, REQUEST_STATUSES, required, text } from '../lib/validation.js'
import { AccountRequest, User } from '../models/accounts.js'
import { nextNumber } from '../models/system.js'
import { audit } from './audit.js'
import { hashPassword, makeTemporaryPassword } from './auth.js'
import { sendEmail } from './email.js'
import { notifyStaff, refreshBadges } from './notifications.js'

export const requestView = (r) => ({
  id: r.number,
  fullName: r.fullName,
  email: r.email,
  phone: r.phone,
  company: r.company,
  status: r.status,
  createdAt: r.createdAt.toISOString(),
  reviewedAt: r.reviewedAt?.toISOString() ?? null,
  reviewedBy: r.reviewerName ?? null,
  rejectionReason: r.rejectionReason ?? '',
  userId: r.user ? String(r.user) : null,
})

// { fullName, email, phone, company } cleaned and checked.
function readForm(body) {
  const data = {
    fullName: cleanText(text(body.fullName, { field: 'fullName' })),
    email: text(body.email, { field: 'email' }).toLowerCase(),
    phone: text(body.phone, { field: 'phone' }),
    company: cleanText(text(body.company, { field: 'company' })),
  }
  assertValid(
    compact({
      fullName: required(data.fullName, 'Full name') || maxLength(data.fullName, 120, 'Full name'),
      email: emailError(data.email),
      phone: phoneError(data.phone),
      company: required(data.company, 'Company') || maxLength(data.company, 160, 'Company'),
    }),
  )
  return data
}

export async function submitRequest(body) {
  const data = readForm(body)
  const number = await nextNumber('accountRequest', 'AR')
  await AccountRequest.create({ number, ...data })
  await audit(null, 'Account request', 'Account request received', number, data.fullName)
  await notifyStaff('request', 'New account request', `${data.fullName} (${data.company}) asks for an account.`, null, ['Admin'])
  refreshBadges([], { staff: true })
  return { status: 'Pending' }
}

export async function listRequests(query) {
  const status = text(query.status, { field: 'status' })
  const search = text(query.search, { field: 'search' })
  const filter = {}
  if (status && REQUEST_STATUSES.includes(status)) filter.status = status
  if (search) {
    const pattern = new RegExp(escapeRegExp(search.slice(0, 100)), 'i')
    filter.$or = [{ fullName: pattern }, { email: pattern }, { company: pattern }]
  }
  const items = await AccountRequest.find(filter).sort({ createdAt: -1 }).limit(1000).lean()
  return items.map(requestView)
}

async function findRequest(id) {
  const found = await AccountRequest.findOne({ number: text(id, { field: 'id' }) })
  if (!found) throw notFound('REQUEST_NOT_FOUND', 'This account request was not found.')
  return found
}

function stillPending(found, message = `This request was already ${found.status.toLowerCase()}.`) {
  if (found.status !== 'Pending') throw new AppError(409, 'ALREADY_REVIEWED', message)
}

export const getRequest = async (id) => requestView(await findRequest(id))

// The Admin may correct the request; an End-User account is created with a temporary password
// that is emailed (REQ-1.2). The user and the request change together (transaction).
export async function approveRequest(admin, id, body) {
  const found = await findRequest(id)
  stillPending(found)
  // Corrections are optional: a field that is not sent keeps the value of the request.
  const stored = { fullName: found.fullName, email: found.email, phone: found.phone, company: found.company }
  const data = readForm({ ...stored, ...(body ?? {}) })
  if (await User.exists({ email: data.email })) throw new AppError(400, 'VALIDATION', 'Please check the form.', { fields: { email: 'An account with this email already exists.' } })
  const password = makeTemporaryPassword()
  const passwordHash = await hashPassword(password)
  const { request, user } = await withTransaction(async (session) => {
    const pending = await AccountRequest.findOne({ _id: found._id, status: 'Pending' }).session(session)
    if (!pending) throw new AppError(409, 'ALREADY_REVIEWED', 'This request was already reviewed.')
    const [created] = await User.create(
      [{ ...data, role: 'End-User', passwordHash, mustChangePassword: true, status: 'Active', passwordSetAt: null }],
      { session },
    )
    Object.assign(pending, data, { status: 'Approved', reviewedAt: new Date(), reviewedBy: admin._id, reviewerName: admin.fullName, user: created._id })
    await pending.save({ session })
    await audit(admin, 'Account request', 'Account request approved', pending.number, created.fullName, { session })
    return { request: pending, user: created }
  })
  const delivery = await sendEmail('welcome', user.email, { name: user.fullName, email: user.email, password, url: `${config.appUrl}/sign-in` })
  refreshBadges([], { staff: true })
  return { request: requestView(request), emailSent: delivery.ok, ...(config.devFields ? { devTemporaryPassword: password } : {}) }
}

export async function rejectRequest(admin, id, body) {
  const found = await findRequest(id)
  stillPending(found)
  const reason = cleanText(text(body?.reason, { field: 'reason' }))
  if (!reason) throw new AppError(400, 'VALIDATION', 'A reason is required.', { fields: { reason: 'A reason is required.' } })
  assertValid(compact({ reason: maxLength(reason, 1000, 'The reason') }))
  const updated = await AccountRequest.findOneAndUpdate(
    { _id: found._id, status: 'Pending' },
    { status: 'Rejected', rejectionReason: reason, reviewedAt: new Date(), reviewedBy: admin._id, reviewerName: admin.fullName },
    { returnDocument: 'after' },
  )
  if (!updated) throw new AppError(409, 'ALREADY_REVIEWED', 'This request was already reviewed.')
  await audit(admin, 'Account request', 'Account request rejected', updated.number, reason)
  // C6: the rejection email is sent (FT-1.2-02, FT-6.5-02).
  await sendEmail('requestRejected', updated.email, { name: updated.fullName, reason })
  refreshBadges([], { staff: true })
  return requestView(updated)
}

// Only a pending request can be changed: once reviewed, it is the record of that decision.
export async function updateRequest(admin, id, body) {
  const found = await findRequest(id)
  stillPending(found, 'Only a pending request can be edited.')
  Object.assign(found, readForm(body ?? {}))
  await found.save()
  await audit(admin, 'Account request', 'Account request changed', found.number, found.fullName)
  return requestView(found)
}

// Removes the request for good. An account already created from it is not touched.
export async function deleteRequest(admin, id) {
  const found = await findRequest(id)
  await found.deleteOne()
  await audit(admin, 'Account request', 'Account request deleted', found.number, found.fullName)
  refreshBadges([], { staff: true })
  return { ok: true }
}
