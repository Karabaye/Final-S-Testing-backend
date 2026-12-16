// Tickets from submission to closure (REQ-3.1 to 3.8, 4.2, 6.3, 11.3).
// Plan tests: FT-3.1-01..04, FT-3.2-01..02, FT-3.3-01..02, FT-3.4-01..04, FT-3.5-01..02, FT-3.6-01,
// FT-3.7-01..04, FT-3.8-01..03, FT-4.2-01, FT-11.2-01, FT-11.3-01, IT-04, IT-05, IT-07, IT-09, IT-10,
// IT-14, UT-29, UT-35, DEF-01, DEF-02, DEF-04, DEF-05, DEF-09..13.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { io as connect } from 'socket.io-client'
import { APP_URL, createUser, PDF, PNG, seedCategories, signedIn, startTestServer, stopTestServer } from '../helpers.js'

let ctx
before(async () => {
  ctx = await startTestServer()
  await seedCategories()
})
after(stopTestServer)

// Only the technicians a test creates may be chosen automatically.
beforeEach(async () => {
  await ctx.models.User.updateMany({ role: 'Technician' }, { status: 'Deactivated' })
  await ctx.models.Setting.deleteMany({})
})

const newTicket = (client, fields = {}, files = []) =>
  client.upload(
    'POST',
    '/api/my/tickets',
    { categoryId: 'general-support', subject: 'Printer does not print', description: 'The office printer shows an error light.', urgency: 'Medium', ...fields },
    files,
  )

describe('Submission, classification, SLA and automatic assignment', () => {
  test('FT-3.1-01, FT-3.2-01, FT-4.2-01, FT-3.4-01: a ticket is classified, gets a deadline and an eligible technician', async () => {
    const technician = await createUser({ role: 'Technician', skills: ['General IT'] })
    const { user, client } = await signedIn()
    const created = await newTicket(client, {}, [{ field: 'attachments', name: 'error.png', content: PNG, type: 'image/png' }])
    assert.equal(created.status, 201)
    assert.match(created.data.ticketNumber, /^TK-\d{6}$/)
    assert.equal(created.data.status, 'Assigned')
    assert.equal(created.data.technicianName, technician.fullName)
    const stored = await ctx.models.Ticket.findOne({ number: created.data.ticketNumber }).lean()
    assert.equal(stored.classification.category, 'Printer')
    assert.equal(stored.classification.engine, 'Keyword engine')
    assert.equal(stored.priority, stored.classification.priority)
    assert.equal(stored.slaDeadline.getTime() - stored.createdAt.getTime(), 72 * 3600_000) // no SLA rule: 72 h
    assert.equal(stored.assignedBy, 'System')
    assert.equal(stored.attachments.length, 1)
    const details = await client.get(`/api/my/tickets/${created.data.ticketNumber}`)
    assert.equal(details.data.attachments[0].name, 'error.png')
    assert.deepEqual(
      details.data.timeline.map((s) => s.action),
      ['Request created', 'Classified', 'Sent for assignment', 'Technician assigned automatically'],
    )
    const file = await client.get(details.data.attachments[0].url)
    assert.equal(file.status, 200)
    assert.equal(file.headers.get('content-type'), 'image/png')
    const notes = await ctx.models.Notification.find({ user: technician._id }).lean()
    assert.ok(notes.some((n) => n.type === 'assignment' && n.ticketNumber === created.data.ticketNumber))
    assert.ok(await ctx.models.Notification.exists({ user: user._id, title: 'Request received' }))
  })

  test('FT-3.1-02: missing fields are reported per field', async () => {
    const { client } = await signedIn()
    const result = await client.upload('POST', '/api/my/tickets', { categoryId: 'nope', subject: '', description: '', urgency: 'Huge' })
    assert.equal(result.status, 400)
    assert.deepEqual(Object.keys(result.data.details.fields).sort(), ['category', 'description', 'subject', 'urgency'])
  })

  test('FT-3.1-03: an event category needs the date, time and participants', async () => {
    const { client } = await signedIn()
    const missing = await newTicket(client, { categoryId: 'event-support' })
    assert.equal(missing.status, 400)
    assert.ok(missing.data.details.fields.eventDate && missing.data.details.fields.participants)
    const ok = await newTicket(client, { categoryId: 'event-support', event: { date: '2026-12-20', time: '09:00', participants: 40, roomSetup: 'Theatre', equipment: 'Projector' } })
    assert.equal(ok.status, 201)
    const details = await client.get(`/api/my/tickets/${ok.data.ticketNumber}`)
    assert.deepEqual(details.data.event, { date: '2026-12-20', time: '09:00', participants: 40, roomSetup: 'Theatre', equipment: 'Projector' })
  })

  test('FT-3.1-04, UT-40, DEF-09, DEF-10: 10 MB is accepted, 10 MB + 1 byte gets 413, a wrong type 400', async () => {
    const { client } = await signedIn()
    const exact = Buffer.concat([PDF, Buffer.alloc(10_485_760 - PDF.length, 0x20)])
    const accepted = await newTicket(client, {}, [{ field: 'attachments', name: 'exact.pdf', content: exact, type: 'application/pdf' }])
    assert.equal(accepted.status, 201)
    const tooBig = await newTicket(client, {}, [{ field: 'attachments', name: 'big.pdf', content: Buffer.concat([exact, Buffer.from(' ')]), type: 'application/pdf' }])
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.data.code, 'FILE_TOO_LARGE')
    assert.match(tooBig.data.message, /big\.pdf/)
    const wrongType = await newTicket(client, {}, [{ field: 'attachments', name: 'setup.exe', content: Buffer.from('MZ'), type: 'application/octet-stream' }])
    assert.equal(wrongType.status, 400)
    assert.equal(wrongType.data.code, 'FILE_REFUSED')
    const renamed = await newTicket(client, {}, [{ field: 'attachments', name: 'photo.jpg', content: Buffer.from('MZ program'), type: 'image/jpeg' }])
    assert.equal(renamed.status, 400)
    assert.equal(await ctx.models.Ticket.countDocuments({ subject: 'Printer does not print', owner: (await ctx.models.User.findOne({ email: (await client.get('/api/profile')).data.user.email }))._id }), 1)
  })

  test('DEF-08: HTML and scripts are removed from the text', async () => {
    const { client } = await signedIn()
    const created = await newTicket(client, { subject: '<script>alert(1)</script>Screen <b>flickers</b>', description: '<img src=x onerror=alert(1)>Since Monday' })
    const stored = await ctx.models.Ticket.findOne({ number: created.data.ticketNumber }).lean()
    assert.equal(stored.subject, 'Screen flickers')
    assert.equal(stored.description, 'Since Monday')
  })

  test('IT-09, DEF-01, IT-05, DEF-12: flagged and never-signed-in technicians are not chosen', async () => {
    await createUser({ role: 'Technician', skills: ['General IT'], safetyStatus: 'Flagged' })
    await createUser({ role: 'Technician', skills: ['General IT'], mustChangePassword: true })
    const { client } = await signedIn()
    const created = await newTicket(client)
    assert.equal(created.data.status, 'Pending Assignment')
    assert.equal(created.data.technicianName, null)
  })

  test('UT-29, IT-14: with automatic assignment and classification off, the ticket waits and keeps the urgency priority', async () => {
    await createUser({ role: 'Technician', skills: ['General IT'] })
    const { client: admin } = await signedIn({ role: 'Admin' })
    const saved = await admin.patch('/api/settings', { autoAssignment: false, autoClassification: false })
    assert.equal(saved.status, 200)
    const { client } = await signedIn()
    const created = await newTicket(client, { urgency: 'High', subject: 'URGENT server down for everyone' })
    assert.equal(created.data.status, 'Pending Assignment')
    const stored = await ctx.models.Ticket.findOne({ number: created.data.ticketNumber }).lean()
    assert.equal(stored.priority, 'High')
    assert.equal(stored.classification, null)
  })
})

describe('Work on a ticket: the state machine and its notifications', () => {
  async function scene() {
    const technician = await signedIn({ role: 'Technician', skills: ['General IT'] })
    const customer = await signedIn()
    const manager = await signedIn({ role: 'Manager' })
    const created = await newTicket(customer.client)
    return { technician, customer, manager, number: created.data.ticketNumber }
  }

  test('FT-3.4-02, FT-3.5-01, FT-3.5-02, FT-3.7-01, FT-3.7-02, DEF-05: accept, escalate with a reason, resolve, confirm', async () => {
    const { technician, customer, manager, number } = await scene()
    const t = technician.client
    const accepted = await t.post(`/api/tickets/${number}/accept`)
    assert.equal(accepted.status, 200)
    assert.equal(accepted.data.status, 'In Progress')
    const noReason = await t.post(`/api/tickets/${number}/escalation-request`, { reason: '  ' })
    assert.equal(noReason.status, 400)
    const escalation = await t.post(`/api/tickets/${number}/escalation-request`, { reason: 'Needs a new part' })
    assert.equal(escalation.data.status, 'Pending Escalation')
    const tooEarly = await t.post(`/api/tickets/${number}/resolve`, { notes: 'Done' })
    assert.equal(tooEarly.status, 409) // DEF-02
    assert.equal(tooEarly.data.code, 'NOT_ALLOWED_NOW')
    const approved = await manager.client.post(`/api/tickets/${number}/escalation-decision`, { approve: true })
    assert.equal(approved.data.status, 'Escalated')
    const noNotes = await t.post(`/api/tickets/${number}/resolve`, { notes: '' })
    assert.equal(noNotes.status, 400)
    const resolved = await t.post(`/api/tickets/${number}/resolve`, { notes: 'Replaced the toner' })
    assert.equal(resolved.data.status, 'Resolved')
    assert.equal(resolved.data.resolution, 'Replaced the toner')
    const view = await customer.client.get(`/api/my/tickets/${number}`)
    assert.equal(view.data.allowed.confirm, true)
    const confirmed = await customer.client.post(`/api/my/tickets/${number}/confirm`)
    assert.equal(confirmed.data.status, 'Closed')
    const again = await customer.client.post(`/api/my/tickets/${number}/confirm`)
    assert.equal(again.status, 409)
    const closedChat = await customer.client.post(`/api/tickets/${number}/messages`, { text: 'Hello?' })
    assert.equal(closedChat.status, 409)
    assert.equal(closedChat.data.code, 'CHAT_CLOSED')
  })

  test('FT-3.7-03: the customer reopens a resolved ticket; the same technician keeps it', async () => {
    const { technician, customer, number } = await scene()
    await technician.client.post(`/api/tickets/${number}/accept`)
    await technician.client.post(`/api/tickets/${number}/resolve`, { notes: 'Restarted it' })
    const reopened = await customer.client.post(`/api/my/tickets/${number}/reopen`)
    assert.equal(reopened.data.status, 'In Progress')
    assert.equal(reopened.data.resolution, null)
    assert.equal(reopened.data.technicianName, technician.user.fullName)
    assert.ok(await ctx.models.Notification.exists({ user: technician.user._id, title: 'Ticket reopened' }))
  })

  test('FT-3.3-02, DEF-04: a new priority needs a reason; the deadline is recalculated', async () => {
    const { manager, number } = await scene()
    const { client: admin } = await signedIn({ role: 'Admin' })
    await admin.put('/api/sla-rules/Critical', { hours: 4 })
    const noReason = await manager.client.post(`/api/tickets/${number}/priority`, { priority: 'Critical', reason: '' })
    assert.equal(noReason.status, 400)
    const changed = await manager.client.post(`/api/tickets/${number}/priority`, { priority: 'Critical', reason: 'The CEO is waiting' })
    assert.equal(changed.status, 200)
    assert.equal(changed.data.priority, 'Critical')
    const stored = await ctx.models.Ticket.findOne({ number }).lean()
    assert.equal(stored.slaDeadline.getTime() - stored.createdAt.getTime(), 4 * 3600_000)
  })

  test('FT-3.4-03, FT-3.4-04, DEF-11: reassign and unassign notify the technician who had the ticket', async () => {
    const { technician, manager, number } = await scene()
    const second = await createUser({ role: 'Technician', skills: ['General IT'] })
    const options = await manager.client.get(`/api/tickets/${number}/technicians`)
    assert.ok(options.data.find((t) => t.id === String(technician.user._id)).current)
    const reassigned = await manager.client.post(`/api/tickets/${number}/assign`, { technicianId: String(second._id) })
    assert.equal(reassigned.status, 200)
    assert.equal(reassigned.data.technician.id, String(second._id))
    assert.ok(await ctx.models.Notification.exists({ user: technician.user._id, title: 'Ticket reassigned' }))
    const lost = await technician.client.get(`/api/tickets/${number}`)
    assert.equal(lost.status, 404)
    const unassigned = await manager.client.post(`/api/tickets/${number}/unassign`)
    assert.equal(unassigned.data.status, 'Pending Assignment')
    assert.ok(await ctx.models.Notification.exists({ user: second._id, title: 'Ticket unassigned' }))
    const suspended = await createUser({ role: 'Technician', safetyStatus: 'Suspended' })
    const refused = await manager.client.post(`/api/tickets/${number}/assign`, { technicianId: String(suspended._id) })
    assert.equal(refused.status, 409)
    assert.equal(refused.data.code, 'TECHNICIAN_UNAVAILABLE')
  })

  test('FT-3.4-02: a rejected assignment goes back to the unassigned queue', async () => {
    const { technician, manager, number } = await scene()
    const rejected = await technician.client.post(`/api/tickets/${number}/reject`)
    assert.equal(rejected.status, 200)
    assert.equal(rejected.data.status, 'Pending Assignment')
    assert.equal((await technician.client.get(`/api/tickets/${number}`)).status, 404, 'the technician no longer sees it')
    const queue = await manager.client.get('/api/tickets?scope=unassigned')
    assert.ok(queue.data.some((t) => t.ticketNumber === number))
  })

  test('FT-11.2-01, FT-11.3-01: roles are checked on the server; people only see their own tickets', async () => {
    const { technician, customer, number } = await scene()
    const otherCustomer = await signedIn()
    const otherTechnician = await signedIn({ role: 'Technician' })
    assert.equal((await otherCustomer.client.get(`/api/my/tickets/${number}`)).status, 404)
    assert.equal((await otherTechnician.client.get(`/api/tickets/${number}`)).status, 404)
    assert.equal((await customer.client.get('/api/tickets')).status, 403)
    assert.equal((await technician.client.post(`/api/tickets/${number}/close`)).status, 403)
    assert.equal((await technician.client.get('/api/users')).status, 403)
    const list = await otherTechnician.client.get('/api/tickets')
    assert.equal(list.data.length, 0)
  })
})

describe('Deletion and recovery (FT-3.8-01..03, IT-10)', () => {
  test('the customer deletes only before assignment; staff delete with a reason, restore and remove for good', async () => {
    const customer = await signedIn()
    const manager = await signedIn({ role: 'Manager' })
    const created = await newTicket(customer.client)
    const number = created.data.ticketNumber
    const deleted = await customer.client.delete(`/api/my/tickets/${number}`)
    assert.equal(deleted.status, 200)
    assert.equal((await customer.client.get(`/api/my/tickets/${number}`)).status, 404)
    const list = await manager.client.get('/api/deleted-tickets')
    assert.equal(list.data.find((t) => t.ticketNumber === number).deletedBy, customer.user.fullName)
    const restored = await manager.client.post(`/api/deleted-tickets/${number}/restore`)
    assert.equal(restored.status, 200)
    assert.equal((await customer.client.get(`/api/my/tickets/${number}`)).status, 200)

    const technician = await createUser({ role: 'Technician', skills: ['General IT'] })
    await manager.client.post(`/api/tickets/${number}/assign`, { technicianId: String(technician._id) })
    const tooLate = await customer.client.delete(`/api/my/tickets/${number}`)
    assert.equal(tooLate.status, 409)
    assert.equal(tooLate.data.code, 'ALREADY_ASSIGNED')
    await customer.client.post(`/api/tickets/${number}/messages`, { text: 'Hello' })
    const noReason = await manager.client.delete(`/api/tickets/${number}`, { reason: '' })
    assert.equal(noReason.status, 400)
    const staffDelete = await manager.client.delete(`/api/tickets/${number}`, { reason: 'Duplicate request' })
    assert.equal(staffDelete.status, 200)
    assert.ok(await ctx.models.Notification.exists({ user: customer.user._id, title: 'Request deleted' }))
    const notDeletedYet = await manager.client.delete(`/api/deleted-tickets/TK-999999`)
    assert.equal(notDeletedYet.status, 404)
    const removed = await manager.client.delete(`/api/deleted-tickets/${number}`)
    assert.equal(removed.status, 200)
    assert.equal(await ctx.models.Ticket.countDocuments({ number }), 0)
    assert.equal(await ctx.models.Message.countDocuments({ conversation: `ticket:${number}` }), 0)
    const links = await ctx.models.Notification.find({ ticketNumber: number }).lean()
    assert.equal(links.length, 0, 'notifications no longer link to it')
  })
})

describe('Live updates (IT-07, DEF-13)', () => {
  test('the customer gets ticket:changed when the technician acts', async () => {
    await createUser({ role: 'Technician', skills: ['General IT'] })
    const customer = await signedIn()
    const created = await newTicket(customer.client)
    const number = created.data.ticketNumber
    const stored = await ctx.models.Ticket.findOne({ number }).lean()
    const techUser = await ctx.models.User.findById(stored.technician)
    const { signIn } = await import('../helpers.js')
    const techClient = await signIn(techUser)
    const socket = connect(ctx.base, { transports: ['websocket'], extraHeaders: { Cookie: customer.client.cookieHeader(), Origin: APP_URL } })
    await new Promise((resolve, reject) => {
      socket.on('connect', resolve)
      socket.on('connect_error', reject)
    })
    const changed = new Promise((resolve) => socket.on('ticket:changed', (payload) => payload.ticketNumber === number && resolve(payload)))
    await techClient.post(`/api/tickets/${number}/accept`)
    const payload = await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('no live event')), 5000))])
    assert.equal(payload.ticketNumber, number)
    socket.close()
  })

  test('a live connection without a session is refused', async () => {
    const socket = connect(ctx.base, { transports: ['websocket'], extraHeaders: { Origin: APP_URL }, reconnection: false })
    const error = await new Promise((resolve) => socket.on('connect_error', resolve))
    assert.equal(error.message, 'NOT_SIGNED_IN')
    socket.close()
  })
})
