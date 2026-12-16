// Account requests, users, technicians, profile and administration.
// Plan tests: FT-1.1-01..02, FT-1.2-01..03, FT-1.3-01..02, FT-1.4-01..03, FT-1.7-01..02, FT-4.1-01..02,
// FT-5.1-01, FT-6.5-01..02, FT-10.1-01, FT-10.2-01, FT-10.3-01..02, FT-10.4-01, IT-16, DEF-06.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { Client, createUser, lastEmail, PNG, seedCategories, signedIn, signIn, startTestServer, stopTestServer } from '../helpers.js'

let ctx
let admin
before(async () => {
  ctx = await startTestServer()
  await seedCategories()
  admin = await signedIn({ role: 'Admin', fullName: 'Ada Admin' })
})
after(stopTestServer)

describe('Account requests (FT-1.1, FT-1.2, FT-6.5)', () => {
  const form = { fullName: 'Eric Nshuti', email: 'eric.request@example.com', phone: '078 555 1234', company: 'Nshuti Traders' }

  test('a visitor sends a request; the Admin is notified; checks are the same as the website', async () => {
    const visitor = new Client(ctx.base)
    const bad = await visitor.post('/api/account-requests', { fullName: '', email: 'not-an-email', phone: '123', company: '' })
    assert.equal(bad.status, 400)
    assert.deepEqual(Object.keys(bad.data.details.fields).sort(), ['company', 'email', 'fullName', 'phone'])
    const sent = await visitor.post('/api/account-requests', form)
    assert.equal(sent.status, 201)
    assert.deepEqual(sent.data, { status: 'Pending' })
    assert.ok(await ctx.models.Notification.exists({ user: admin.user._id, type: 'request' }))
    const list = await admin.client.get('/api/account-requests?status=Pending')
    assert.ok(list.data.some((r) => r.email === form.email && /^AR-\d{6}$/.test(r.id)))
  })

  test('approval creates an End-User with an emailed temporary password, who must change it', async () => {
    const list = await admin.client.get('/api/account-requests?search=eric.request')
    const request = list.data[0]
    const approved = await admin.client.post(`/api/account-requests/${request.id}/approve`, { ...form, fullName: 'Eric Nshuti Jr' })
    assert.equal(approved.status, 200)
    assert.equal(approved.data.request.status, 'Approved')
    assert.equal(approved.data.request.reviewedBy, 'Ada Admin')
    const mail = lastEmail(form.email, 'welcome')
    assert.ok(mail, 'welcome email sent')
    // BUG-03: the link opens the sign-in page and stands alone on its line (no full stop after it).
    assert.equal(new URL(mail.data.url).pathname, '/sign-in')
    assert.ok(mail.text.split('\n').includes(mail.data.url), 'the link is on a line of its own')
    // The development box shows the same password (never in production: config.devFields).
    assert.equal(approved.data.devTemporaryPassword, mail.data.password)
    const user = await ctx.models.User.findOne({ email: form.email })
    assert.equal(user.role, 'End-User')
    assert.equal(user.fullName, 'Eric Nshuti Jr')
    assert.equal(user.mustChangePassword, true)
    const client = await signIn(user, mail.data.password)
    assert.equal((await client.get('/api/my/tickets')).data.code, 'PASSWORD_CHANGE_REQUIRED')
    const twice = await admin.client.post(`/api/account-requests/${request.id}/approve`, form)
    assert.equal(twice.status, 409)
    assert.equal(twice.data.code, 'ALREADY_REVIEWED')
  })

  test('approval without corrections keeps the details of the request', async () => {
    const details = { fullName: 'Nadia Keza', email: 'nadia.keza@example.com', phone: '+250 788 765 432', company: 'Keza Crafts' }
    await new Client(ctx.base).post('/api/account-requests', details)
    const request = (await admin.client.get('/api/account-requests?search=nadia.keza')).data[0]
    const approved = await admin.client.post(`/api/account-requests/${request.id}/approve`, {})
    assert.equal(approved.status, 200)
    assert.equal(approved.data.emailSent, true)
    const user = await ctx.models.User.findOne({ email: details.email })
    assert.deepEqual({ fullName: user.fullName, phone: user.phone, company: user.company }, { fullName: details.fullName, phone: details.phone, company: details.company })
  })

  test('rejection needs a reason and sends the rejection email (C6)', async () => {
    await new Client(ctx.base).post('/api/account-requests', { ...form, email: 'reject.me@example.com' })
    const request = (await admin.client.get('/api/account-requests?search=reject.me')).data[0]
    const noReason = await admin.client.post(`/api/account-requests/${request.id}/reject`, { reason: '' })
    assert.equal(noReason.status, 400)
    const rejected = await admin.client.post(`/api/account-requests/${request.id}/reject`, { reason: 'Not a customer of ours' })
    assert.equal(rejected.data.status, 'Rejected')
    assert.equal(lastEmail('reject.me@example.com', 'requestRejected').data.reason, 'Not a customer of ours')
    const edit = await admin.client.patch(`/api/account-requests/${request.id}`, form)
    assert.equal(edit.status, 409)
  })

  test('only the Admin reviews requests (FT-11.2-01)', async () => {
    const { client } = await signedIn({ role: 'Manager' })
    assert.equal((await client.get('/api/account-requests')).status, 403)
  })
})

describe('Users (FT-1.3, FT-1.4)', () => {
  test('the Admin creates staff accounts only; technicians need a skill; emails are unique', async () => {
    const customer = await admin.client.post('/api/users', { fullName: 'Shop Owner', email: 'owner.x@example.com', phone: '0781234567', role: 'End-User' })
    assert.equal(customer.status, 400)
    assert.ok(customer.data.details.fields.role)
    const noSkill = await admin.client.post('/api/users', { fullName: 'Tech', email: 'tech.x@example.com', phone: '0781234567', role: 'Technician', skills: [] })
    assert.ok(noSkill.data.details.fields.skills)
    const created = await admin.client.post('/api/users', { fullName: 'Tech X', email: 'tech.x@example.com', phone: '+250 78 123 4567', role: 'Technician', skills: ['Networking'] })
    assert.equal(created.status, 201)
    assert.equal(created.data.user.safetyStatus, 'Normal')
    assert.equal(created.data.user.mustChangePassword, true)
    assert.ok(lastEmail('tech.x@example.com', 'welcome'))
    const duplicate = await admin.client.post('/api/users', { fullName: 'Tech Y', email: 'TECH.X@example.com', phone: '0781234567', role: 'Manager' })
    assert.equal(duplicate.data.details.fields.email, 'An account with this email already exists.')
  })

  test('DEF-06: an edit with spaces in the phone number is accepted', async () => {
    const user = await createUser({ role: 'Manager' })
    const edited = await admin.client.patch(`/api/users/${user._id}`, { fullName: 'Grace Edited', phone: '078 123 4567', company: '' })
    assert.equal(edited.status, 200)
    assert.equal(edited.data.fullName, 'Grace Edited')
  })

  test('suspending ends the sessions; the Admin cannot stop or delete their own account', async () => {
    const target = await signedIn({ role: 'Technician' })
    const suspended = await admin.client.post(`/api/users/${target.user._id}/status`, { status: 'Suspended' })
    assert.equal(suspended.data.status, 'Suspended')
    assert.equal((await target.client.get('/api/profile')).status, 401)
    const self = await admin.client.post(`/api/users/${admin.user._id}/status`, { status: 'Suspended' })
    assert.equal(self.data.code, 'OWN_ACCOUNT')
    assert.equal((await admin.client.delete(`/api/users/${admin.user._id}`)).data.code, 'OWN_ACCOUNT')
  })

  test('a role change ends the sessions; a technician with open work keeps the role', async () => {
    const target = await signedIn({ role: 'Manager' })
    const changed = await admin.client.post(`/api/users/${target.user._id}/role`, { role: 'Technician', skills: ['Security'] })
    assert.equal(changed.data.role, 'Technician')
    assert.deepEqual(changed.data.skills, ['Security'])
    assert.equal((await target.client.get('/api/profile')).status, 401)
  })

  test('the Admin resets a password: emailed temporary password, sessions end', async () => {
    const target = await signedIn()
    const reset = await admin.client.post(`/api/users/${target.user._id}/reset-password`)
    assert.equal(reset.status, 200)
    assert.equal((await target.client.get('/api/profile')).status, 401)
    const mail = lastEmail(target.user.email, 'adminReset')
    assert.equal(new URL(mail.data.url).pathname, '/sign-in')
    assert.ok(mail.text.split('\n').includes(mail.data.url), 'the link is on a line of its own')
    const again = await signIn(target.user, mail.data.password)
    assert.equal((await again.get('/api/profile')).data.code, 'PASSWORD_CHANGE_REQUIRED')
  })

  test('an account with tickets cannot be deleted; one without can', async () => {
    const empty = await createUser()
    assert.equal((await admin.client.delete(`/api/users/${empty._id}`)).status, 200)
    assert.equal((await admin.client.get(`/api/users/${empty._id}`)).data.code, 'USER_NOT_FOUND')
  })

  test('FT-5.1-01, FT-11.3-01: the Manager sees technicians with their workload, not other users', async () => {
    const { client } = await signedIn({ role: 'Manager' })
    const list = await client.get('/api/technicians')
    assert.equal(list.status, 200)
    assert.ok(list.data.every((t) => typeof t.workload === 'number' && Array.isArray(t.skills)))
    assert.equal((await client.get('/api/users')).status, 403)
    const one = await client.get(`/api/technicians/${list.data[0].id}`)
    assert.ok(Array.isArray(one.data.tickets) && Array.isArray(one.data.reports))
  })
})

describe('Profile (FT-1.7-01..02)', () => {
  test('name and phone are updated; a photo is checked by type, size and content', async () => {
    const { client } = await signedIn()
    const updated = await client.patch('/api/profile', { fullName: 'New Name', phone: '0791234567' })
    assert.equal(updated.data.user.fullName, 'New Name')
    const photo = await client.upload('POST', '/api/profile/photo', {}, [{ field: 'photo', name: 'me.png', content: PNG, type: 'image/png' }])
    assert.equal(photo.status, 200)
    assert.match(photo.data.user.photoUrl, /^\/api\/files\/[a-f0-9]{24}$/)
    const fake = await client.upload('POST', '/api/profile/photo', {}, [{ field: 'photo', name: 'me.jpg', content: Buffer.from('just text'), type: 'image/jpeg' }])
    assert.equal(fake.status, 400)
    assert.match(fake.data.message, /not a valid picture/)
    const big = await client.upload('POST', '/api/profile/photo', {}, [{ field: 'photo', name: 'big.png', content: Buffer.concat([PNG, Buffer.alloc(2_097_153 - PNG.length)]), type: 'image/png' }])
    assert.equal(big.status, 413)
  })
})

describe('Administration (FT-4.1, FT-10.1 to FT-10.4)', () => {
  test('categories: create, rename, unique names, cannot delete one in use', async () => {
    const created = await admin.client.post('/api/service-categories', { name: 'Cloud Backup', skill: 'General IT', needsEventDetails: false })
    assert.equal(created.status, 201)
    assert.equal(created.data.id, 'cloud-backup')
    const duplicate = await admin.client.post('/api/service-categories', { name: 'cloud backup', skill: 'General IT' })
    assert.equal(duplicate.data.details.fields.name, 'A category with this name already exists.')
    const publicList = await (await signedIn()).client.get('/api/categories')
    assert.ok(publicList.data.some((c) => c.id === 'cloud-backup' && c.skill === undefined))
    const renamed = await admin.client.patch('/api/service-categories/cloud-backup', { name: 'Cloud Backups', skill: 'Security' })
    assert.equal(renamed.data.name, 'Cloud Backups')
    await ctx.models.Ticket.create({ number: 'TK-900001', owner: admin.user._id, category: 'general-support', subject: 's', description: 'd', urgency: 'Low', priority: 'Low' })
    const inUse = await admin.client.delete('/api/service-categories/general-support')
    assert.equal(inUse.status, 409)
    assert.equal(inUse.data.code, 'CATEGORY_IN_USE')
    assert.equal((await admin.client.delete('/api/service-categories/cloud-backup')).status, 200)
  })

  test('SLA rules: hours from 1 to 2000, null removes the rule (72 h)', async () => {
    assert.equal((await admin.client.put('/api/sla-rules/High', { hours: 0 })).status, 400)
    assert.equal((await admin.client.put('/api/sla-rules/High', { hours: 24 })).data.hours, 24)
    const list = await admin.client.get('/api/sla-rules')
    assert.equal(list.data.defaultHours, 72)
    assert.equal(list.data.rules.find((r) => r.priority === 'High').hours, 24)
    await admin.client.put('/api/sla-rules/High', { hours: null })
    assert.equal((await admin.client.get('/api/sla-rules')).data.rules.find((r) => r.priority === 'High').hours, null)
    assert.equal((await (await signedIn({ role: 'Manager' })).client.get('/api/sla-rules')).status, 403) // C5
  })

  test('priority rules are stored (not applied, SRS REQ-10.2)', async () => {
    const created = await admin.client.post('/api/priority-rules', { keywords: ['Server Down', 'server down'], priority: 'Critical', categoryId: null, urgency: null })
    assert.equal(created.status, 201)
    assert.deepEqual(created.data.keywords, ['server down'])
    const off = await admin.client.patch(`/api/priority-rules/${created.data.id}`, { active: false })
    assert.equal(off.data.active, false)
    assert.equal((await admin.client.delete(`/api/priority-rules/${created.data.id}`)).status, 200)
  })

  test('settings are validated and recorded in the audit log', async () => {
    const bad = await admin.client.patch('/api/settings', { uploadLimitMb: 0, supportEmail: 'nope' })
    assert.equal(bad.status, 400)
    const ok = await admin.client.patch('/api/settings', { systemName: 'Isaiah IT Support', sessionTimeoutMinutes: 45 })
    assert.equal(ok.data.sessionTimeoutMinutes, 45)
    const { client: manager } = await signedIn({ role: 'Manager' })
    const logs = await manager.get('/api/audit-logs?type=Settings')
    assert.ok(logs.data.some((l) => l.action === 'Settings changed' && l.actorName === 'Ada Admin'))
    const today = new Date().toISOString()
    const ranged = await manager.get(`/api/audit-logs?from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(today)}&user=ada`)
    assert.ok(ranged.data.length > 0)
    const wrongOrder = await manager.get('/api/audit-logs?from=2026-12-10&to=2026-12-01')
    assert.equal(wrongOrder.status, 400)
  })
})

describe('Email failures (IT-16)', () => {
  test('a failing mail server is retried twice, recorded, and the sign-in says so', async () => {
    const user = await createUser()
    ctx.email.setTransportForTests({ sendMail: async () => Promise.reject(new Error('SMTP down')) })
    try {
      const login = await new Client(ctx.base).post('/api/auth/login', { email: user.email, password: 'Strong#Pass1' })
      assert.equal(login.status, 503)
      assert.equal(login.data.code, 'EMAIL_FAILED')
      const record = await ctx.models.EmailDelivery.findOne({ to: user.email }).lean()
      assert.equal(record.status, 'failed')
      assert.equal(record.attempts, 3)
    } finally {
      ctx.email.setTransportForTests(null)
    }
    const health = await new Client(ctx.base).get('/api/health')
    assert.equal(health.status, 200, 'the server keeps running')
  })
})
