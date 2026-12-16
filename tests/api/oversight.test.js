// Trust Center, Knowledge Base, dashboards, reports, search, SLA monitoring and outages.
// Plan tests: FT-5.2-01..02, FT-5.3-01..02, FT-5.4-01, FT-5.5-01, FT-5.6-01, FT-5.7-01, FT-7.1-01,
// FT-7.2-01, FT-7.3-01, FT-8.1-01..FT-8.4-01, FT-9.1-01..FT-9.5-03, FT-10.5-01, FT-4.3-01, UT-05,
// UT-08, UT-09, UT-10, IT-08, IT-09, IT-12, ST-14 (DEF-07).
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import ExcelJS from 'exceljs'
import { Client, createUser, PNG, seedCategories, signedIn, signIn, startTestServer, stopTestServer } from '../helpers.js'

let ctx
let admin
let manager
before(async () => {
  ctx = await startTestServer()
  await seedCategories()
  admin = await signedIn({ role: 'Admin' })
  manager = await signedIn({ role: 'Manager' })
})
after(stopTestServer)

async function assignedTicket(fields = {}) {
  await ctx.models.User.updateMany({ role: 'Technician' }, { status: 'Deactivated' })
  const technicianUser = await createUser({ role: 'Technician', skills: ['General IT'] })
  const customer = await signedIn()
  const created = await customer.client.upload('POST', '/api/my/tickets', { categoryId: 'general-support', subject: 'Screen flickers', description: 'Laptop screen', urgency: 'Low', ...fields })
  return { customer, technicianUser, number: created.data.ticketNumber }
}

describe('Trust Center (FT-5.x, IT-09)', () => {
  test('a report needs evidence; it saves the chat; a serious one flags the technician (no more automatic assignment)', async () => {
    const { customer, technicianUser, number } = await assignedTicket()
    await customer.client.post(`/api/tickets/${number}/messages`, { text: 'He was rude' })
    const noEvidence = await customer.client.upload('POST', `/api/my/tickets/${number}/reports`, { reasons: ['Unprofessional behaviour'], severity: 'High', description: 'Rude' })
    assert.equal(noEvidence.status, 400)
    assert.ok(noEvidence.data.details.fields.evidence)
    const sent = await customer.client.upload(
      'POST',
      `/api/my/tickets/${number}/reports`,
      { reasons: ['Unprofessional behaviour', 'Did not answer messages'], severity: 'High', description: 'Rude on the phone' },
      [{ field: 'evidence', name: 'screenshot.png', content: PNG, type: 'image/png' }],
    )
    assert.equal(sent.status, 201)
    assert.match(sent.data.id, /^RP-\d{6}$/)
    assert.equal((await ctx.models.User.findById(technicianUser._id)).safetyStatus, 'Flagged')
    const mine = await customer.client.get('/api/my/reports')
    assert.equal(mine.data[0].evidence[0].name, 'screenshot.png')

    const full = await manager.client.get(`/api/misconduct-reports/${sent.data.id}`)
    assert.equal(full.data.snapshot.messages[0].text, 'He was rude')
    assert.ok(full.data.snapshot.timeline.length >= 3)
    assert.ok(!full.data.allowedStatuses.includes('Suspended'))
    // A second serious report: Under Review.
    await customer.client.upload('POST', `/api/my/tickets/${number}/reports`, { reasons: ['Other'], severity: 'Critical', description: 'Again' }, [{ field: 'evidence', name: 'e.png', content: PNG, type: 'image/png' }])
    assert.equal((await ctx.models.User.findById(technicianUser._id)).safetyStatus, 'Under Review')
    // Flagged or under review: not chosen for a new ticket.
    const next = await customer.client.upload('POST', '/api/my/tickets', { categoryId: 'general-support', subject: 'Another', description: 'x', urgency: 'Low' })
    assert.equal(next.data.status, 'Pending Assignment')
  })

  test('FT-5.3, FT-5.6: Managers review; only an Admin suspends; suspension flags open tickets', async () => {
    const { customer, technicianUser, number } = await assignedTicket()
    const report = await customer.client.upload('POST', `/api/my/tickets/${number}/reports`, { reasons: ['Asked for extra money'], severity: 'Medium', description: 'Asked for cash' }, [
      { field: 'evidence', name: 'e.png', content: PNG, type: 'image/png' },
    ])
    const id = report.data.id
    const investigating = await manager.client.post(`/api/misconduct-reports/${id}/status`, { status: 'Investigation', note: 'Calling both' })
    assert.equal(investigating.data.status, 'Investigation')
    const notManager = await manager.client.post(`/api/misconduct-reports/${id}/status`, { status: 'Suspended' })
    assert.equal(notManager.status, 403)
    const suspended = await admin.client.post(`/api/misconduct-reports/${id}/status`, { status: 'Suspended', note: 'Confirmed' })
    assert.equal(suspended.data.technician.safetyStatus, 'Suspended')
    const ticket = await ctx.models.Ticket.findOne({ number }).lean()
    assert.equal(ticket.flaggedForReassignment, true)
    const flagged = await manager.client.get('/api/tickets?scope=flagged')
    assert.ok(flagged.data.some((t) => t.ticketNumber === number))
    assert.deepEqual((await manager.client.get(`/api/misconduct-reports/${id}`)).data.allowedStatuses, [])
    // FT-5.5-01: the safety history of the technician.
    const history = await manager.client.get(`/api/technicians/${technicianUser._id}`)
    assert.ok(history.data.reports.some((r) => r.id === id))
    // FT-5.7-01: the technician answers (API only).
    const techClient = await signIn(await ctx.models.User.findById(technicianUser._id))
    const answered = await techClient.post(`/api/misconduct-reports/${id}/response`, { text: 'I only asked for the parts invoice' })
    assert.equal(answered.status, 200)
    assert.equal((await manager.client.get(`/api/misconduct-reports/${id}`)).data.technicianResponse.text, 'I only asked for the parts invoice')
  })
})

describe('Knowledge Base (FT-7.1 to FT-7.3)', () => {
  test('drafts are hidden; published articles are read and counted; the Manager has no access', async () => {
    const draft = await admin.client.post('/api/kb/articles', { title: 'Fix a printer jam', categoryId: 'general-support', tags: ['Printer', 'printer'], summary: 'Steps', body: 'Open the tray.', publish: false })
    assert.equal(draft.status, 201)
    assert.equal(draft.data.status, 'Draft')
    assert.deepEqual(draft.data.tags, ['printer'])
    const customer = await signedIn()
    assert.equal((await customer.client.get(`/api/articles/${draft.data.id}`)).status, 404)
    const published = await admin.client.post(`/api/kb/articles/${draft.data.id}/publish`)
    assert.equal(published.data.status, 'Published')
    const list = await customer.client.get('/api/articles?search=jam')
    assert.equal(list.data[0].category, 'General IT Support')
    const view = await customer.client.post(`/api/articles/${draft.data.id}/views`)
    assert.equal(view.data.views, 1)
    assert.equal((await manager.client.get('/api/articles')).status, 403)
    assert.equal((await customer.client.post('/api/kb/articles', { title: 'x' })).status, 403)
    const invalid = await admin.client.put(`/api/kb/articles/${draft.data.id}`, { title: '', categoryId: 'nope', body: '' })
    assert.deepEqual(Object.keys(invalid.data.details.fields).sort(), ['body', 'categoryId', 'title'])
    assert.equal((await admin.client.delete(`/api/kb/articles/${draft.data.id}`)).status, 200)
  })
})

describe('Dashboards, reports and search (FT-8.x, FT-9.x, FT-10.5, IT-12)', () => {
  test('each dashboard is computed from the database, for its role only', async () => {
    const { number } = await assignedTicket()
    const technician = await signIn(await ctx.models.User.findOne({ role: 'Technician', status: 'Active' }))
    const mine = await technician.get('/api/dashboards/technician')
    assert.equal(mine.status, 200)
    assert.equal(mine.data.counts.assigned, 1)
    assert.ok(mine.data.recent.some((t) => t.ticketNumber === number))
    const managerView = await manager.client.get('/api/dashboards/manager')
    assert.equal(managerView.data.total, await ctx.models.Ticket.countDocuments({ 'deleted.at': null }))
    assert.equal(managerView.data.weekly.length, 8)
    assert.ok(Array.isArray(managerView.data.technicians))
    const adminView = await admin.client.get('/api/dashboards/admin')
    assert.equal(adminView.data.users.total, await ctx.models.User.countDocuments())
    assert.equal((await manager.client.get('/api/dashboards/admin')).status, 403)
    assert.equal((await technician.get('/api/dashboards/manager')).status, 403)
  })

  test('reports have one shape and export as real PDF and Excel files', async () => {
    for (const type of ['monthly', 'technicians', 'sla', 'users']) {
      const report = await manager.client.get(`/api/reports/${type}`)
      assert.equal(report.status, 200, type)
      for (const key of ['type', 'title', 'subtitle', 'totals', 'columns', 'rows', 'chart']) assert.ok(key in report.data, `${type}.${key}`)
    }
    assert.equal((await manager.client.get('/api/reports/secret')).status, 404)
    assert.equal((await manager.client.get('/api/reports/monthly?month=2026-13')).status, 400)
    const pdf = await manager.client.get('/api/reports/sla/export?format=pdf')
    assert.equal(pdf.status, 200)
    assert.equal(pdf.headers.get('content-type'), 'application/pdf')
    assert.equal(pdf.data.subarray(0, 5).toString(), '%PDF-')
    assert.match(pdf.headers.get('content-disposition'), /sla-compliance/)
    const excel = await manager.client.get('/api/reports/technicians/export?format=excel')
    assert.equal(excel.status, 200)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(excel.data)
    const sheet = workbook.worksheets[0]
    assert.equal(sheet.getRow(1).getCell(1).value, 'Technician performance')
    assert.ok(await ctx.models.AuditLog.exists({ action: 'Report exported' }))
    const customer = await signedIn()
    assert.equal((await customer.client.get('/api/reports/sla')).status, 403)
  })

  test('global search: Managers find tickets and technicians; Admins also users and articles', async () => {
    const { number } = await assignedTicket({ subject: 'Zebra barcode scanner' })
    const found = await manager.client.get('/api/search?q=zebra')
    assert.ok(found.data.tickets.some((t) => t.ticketNumber === number))
    assert.ok(found.data.users.every((u) => u.role === 'Technician'))
    const injection = await manager.client.get(`/api/search?q=${encodeURIComponent('.*(')}`)
    assert.equal(injection.status, 200)
    const short = await manager.client.get('/api/search?q=z')
    assert.deepEqual(short.data.tickets, [])
  })
})

describe('SLA monitoring (FT-4.3-01, UT-05, UT-08, UT-09, IT-08)', () => {
  test('the check stores the status and alerts the technician and the staff once', async () => {
    const { updateSlaStatuses } = await import('../../src/jobs/slaSweep.js')
    const { technicianUser, number } = await assignedTicket()
    await ctx.models.Ticket.updateOne({ number }, { slaDeadline: new Date(Date.now() + 3 * 3600_000) })
    const first = await updateSlaStatuses()
    assert.ok(first.changed.some((c) => c.ticketNumber === number && c.to === 'At Risk'))
    assert.ok(first.alerts.some((a) => a.ticketNumber === number && a.status === 'At Risk'))
    const second = await updateSlaStatuses()
    assert.ok(!second.alerts.some((a) => a.ticketNumber === number), 'alerted only once')
    assert.equal(await ctx.models.Notification.countDocuments({ user: technicianUser._id, type: 'sla', ticketNumber: number }), 1)
    assert.ok(await ctx.models.Notification.exists({ user: manager.user._id, type: 'sla', ticketNumber: number }))
    // UT-09: the deadline is extended: back to On Track, the earlier alert no longer applies.
    await ctx.models.Ticket.updateOne({ number }, { slaDeadline: new Date(Date.now() + 48 * 3600_000) })
    await updateSlaStatuses()
    const back = await ctx.models.Ticket.findOne({ number }).lean()
    assert.equal(back.slaStatus, 'On Track')
    assert.equal(back.slaAlerts.atRisk, null)
    // UT-05: breached.
    await ctx.models.Ticket.updateOne({ number }, { slaDeadline: new Date(Date.now() - 60_000) })
    const breached = await updateSlaStatuses()
    assert.ok(breached.alerts.some((a) => a.ticketNumber === number && a.status === 'Breached'))
    // UT-08: a resolved ticket is not checked.
    await ctx.models.Ticket.updateOne({ number }, { status: 'Resolved', resolvedAt: new Date() })
    const resolved = await updateSlaStatuses()
    assert.ok(!resolved.changed.some((c) => c.ticketNumber === number))
  })

  test('UT-10: a ticket whose check fails is logged and skipped; the other tickets are still checked', async (t) => {
    const { updateSlaStatuses } = await import('../../src/jobs/slaSweep.js')
    const failing = await assignedTicket()
    const healthy = await assignedTicket()
    await ctx.models.Ticket.updateMany({ number: { $in: [failing.number, healthy.number] } }, { slaDeadline: new Date(Date.now() - 60_000) })
    const failingId = String((await ctx.models.Ticket.findOne({ number: failing.number }).lean())._id)
    // Fault injection: saving the first ticket's status throws, as a database error would.
    const save = ctx.models.Ticket.updateOne
    t.mock.method(ctx.models.Ticket, 'updateOne', function (filter, ...rest) {
      if (String(filter?._id) === failingId) throw new Error('injected failure')
      return save.call(this, filter, ...rest)
    })
    const result = await updateSlaStatuses()
    t.mock.restoreAll()
    assert.ok(result.failed.includes(failing.number), 'the failing ticket is reported')
    assert.ok(result.alerts.some((a) => a.ticketNumber === healthy.number && a.status === 'Breached'), 'the next ticket is still checked')
    assert.equal((await ctx.models.Ticket.findOne({ number: healthy.number }).lean()).slaStatus, 'Breached')
    assert.notEqual((await ctx.models.Ticket.findOne({ number: failing.number }).lean()).slaStatus, 'Breached')
  })
})

describe('Database outage (ST-14, DEF-07)', () => {
  test('without the database, requests answer 503, never "session expired"', async () => {
    const { client } = await signedIn()
    const mongoose = (await import('mongoose')).default
    // The connection to the database is really closed while the server keeps running.
    await mongoose.connection.close()
    try {
      const result = await client.get('/api/profile')
      assert.equal(result.status, 503)
      assert.equal(result.data.code, 'SERVICE_UNAVAILABLE')
      const health = await new Client(ctx.base).get('/api/health')
      assert.equal(health.status, 503)
      assert.equal(health.data.database, 'down')
    } finally {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000, bufferCommands: false })
    }
    assert.equal((await client.get('/api/profile')).status, 200, 'the same session works again')
  })
})
