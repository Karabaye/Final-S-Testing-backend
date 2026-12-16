// Unit tests of the pure rules, with controlled time and data.
// Plan tests: UT-01..04, UT-06..08 (status rule), UT-20, UT-23..27, UT-30..35, UT-37, UT-38, UT-40.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

process.env.NODE_ENV = 'test'
process.env.SKIP_ENV_FILE = '1'

const { calculateSlaDeadline, computeSlaStatus, DEFAULT_SLA_HOURS, hoursFor } = await import('../../src/services/sla.js')
const { analyzeTicket, priorityOfScore, ENGINE_NAME } = await import('../../src/services/classification/keywordEngine.js')
const { selectEngine } = await import('../../src/services/classification/engine.js')
const { chooseTechnician, isEligible, requiredSkill } = await import('../../src/services/assignment.js')
const { allowedFor, customerAllowed } = await import('../../src/services/tickets.js')
const { nextSafetyStatus, statusesFor } = await import('../../src/services/trustCenter.js')
const { inspectFile, ATTACHMENT_RULES, PHOTO_RULES } = await import('../../src/services/files.js')
const { cleanText, assertNoOperators } = await import('../../src/lib/clean.js')
const { passwordIsStrong, phoneError, emailError, text } = await import('../../src/lib/validation.js')
const { makeCode, makeTemporaryPassword, maskEmail } = await import('../../src/services/auth.js')
const { parseConversation } = await import('../../src/services/chat.js')

const HOUR = 3600_000
const created = new Date('2026-12-01T08:00:00Z')

describe('SLA deadline (UT-01 to UT-04)', () => {
  const rules = [
    { priority: 'Critical', hours: 4 },
    { priority: 'High', hours: 24 },
  ]
  test('UT-01: the deadline is the creation time plus the hours of the priority', () => {
    assert.equal(calculateSlaDeadline(created, 'Critical', rules).toISOString(), '2026-12-01T12:00:00.000Z')
    assert.equal(calculateSlaDeadline(created, 'High', rules).toISOString(), '2026-12-02T08:00:00.000Z')
  })
  test('UT-02: no rule for the priority means 72 hours', () => {
    assert.equal(DEFAULT_SLA_HOURS, 72)
    assert.equal(hoursFor('Low', rules), 72)
    assert.equal(calculateSlaDeadline(created, 'Low', rules).getTime() - created.getTime(), 72 * HOUR)
    assert.equal(calculateSlaDeadline(created, 'Medium', []).getTime() - created.getTime(), 72 * HOUR)
  })
  test('UT-03/04: a new priority gives a new deadline from the same creation time', () => {
    const before = calculateSlaDeadline(created, 'High', rules)
    const after = calculateSlaDeadline(created, 'Critical', rules)
    assert.equal(before.getTime() - after.getTime(), 20 * HOUR)
  })
})

describe('SLA status (UT-05 to UT-08)', () => {
  const now = new Date('2026-12-01T10:00:00Z')
  const open = (msLeft) => ({ status: 'In Progress', slaDeadline: new Date(now.getTime() + msLeft), resolvedAt: null })
  test('UT-05: past the deadline is Breached', () => assert.equal(computeSlaStatus(open(-60_000), now), 'Breached'))
  test('UT-06: 3 h 59 min left is At Risk', () => assert.equal(computeSlaStatus(open(4 * HOUR - 60_000), now), 'At Risk'))
  test('UT-07: exactly 4 h 00 min left is On Track, and 4 h 01 min too', () => {
    assert.equal(computeSlaStatus(open(4 * HOUR), now), 'On Track')
    assert.equal(computeSlaStatus(open(4 * HOUR + 60_000), now), 'On Track')
  })
  test('UT-08: resolved tickets keep their result; closed without resolution is On Track', () => {
    const deadline = new Date(now.getTime() - HOUR)
    assert.equal(computeSlaStatus({ status: 'Resolved', slaDeadline: deadline, resolvedAt: new Date(deadline.getTime() - 1) }, now), 'On Track')
    assert.equal(computeSlaStatus({ status: 'Resolved', slaDeadline: deadline, resolvedAt: new Date(deadline.getTime() + 1) }, now), 'Breached')
    assert.equal(computeSlaStatus({ status: 'Closed', slaDeadline: deadline, resolvedAt: null }, now), 'On Track')
  })
})

describe('Keyword classification (UT-23 to UT-27)', () => {
  test('UT-23: the group with the most keywords wins; its skill, hours and checklist come with it', () => {
    const result = analyzeTicket({ subject: 'Wifi and internet down', description: 'The router does not connect', urgency: 'Low', category: 'general-support' })
    assert.equal(result.category, 'Network')
    assert.equal(result.estimatedHours, 4)
    assert.equal(result.engine, ENGINE_NAME)
    assert.ok(result.checklist.length > 0 && result.suggestedReplies.length > 0)
    assert.equal(result.confidence, 95) // 4+ hits: 50 + 4*15 capped at 95
  })
  test('UT-24: no keyword gives General IT with confidence 50', () => {
    const result = analyzeTicket({ subject: 'Question', description: 'Hello', urgency: 'Low' })
    assert.equal(result.category, 'General IT')
    assert.equal(result.confidence, 50)
    assert.equal(result.urgencyScore, 30)
    assert.equal(result.priority, 'Low')
  })
  test('UT-25: words about wide impact raise the score; a VIP word makes it Critical', () => {
    const wide = analyzeTicket({ subject: 'Urgent: server down for all users', description: 'Everyone is offline', urgency: 'High' })
    assert.equal(wide.urgencyScore, 100)
    assert.equal(wide.priority, 'Critical')
    const vip = analyzeTicket({ subject: 'Printer for the CEO', description: 'Please help', urgency: 'Low' })
    assert.equal(vip.priority, 'Critical')
    const notVip = analyzeTicket({ subject: 'Printer in the directory room', description: 'Please help', urgency: 'Low' })
    assert.equal(notVip.priority, 'Low')
  })
  test('UT-26: score boundaries 35, 55 and 75', () => {
    assert.equal(priorityOfScore(34), 'Low')
    assert.equal(priorityOfScore(35), 'Medium')
    assert.equal(priorityOfScore(54), 'Medium')
    assert.equal(priorityOfScore(55), 'High')
    assert.equal(priorityOfScore(74), 'High')
    assert.equal(priorityOfScore(75), 'Critical')
  })
  test('related articles: same category or a matching tag, at most 3', () => {
    const articles = [
      { id: 'a1', category: 'general-support', tags: [] },
      { id: 'a2', category: 'other', tags: ['printer'] },
      { id: 'a3', category: 'other', tags: ['nothing'] },
      { id: 'a4', category: 'general-support', tags: [] },
      { id: 'a5', category: 'general-support', tags: [] },
    ]
    const result = analyzeTicket({ subject: 'Printer', description: 'toner', urgency: 'Low', category: 'general-support' }, { articles })
    assert.deepEqual(result.relatedArticleIds, ['a1', 'a2', 'a4'])
  })
  test('UT-27: an engine that is not built falls back to the keyword engine', () => {
    assert.equal(selectEngine('openai'), analyzeTicket)
    assert.equal(selectEngine('keyword'), analyzeTicket)
  })
})

describe('Automatic assignment (UT-30 to UT-34, DEF-01, DEF-12)', () => {
  const tech = (id, fields = {}) => ({
    _id: id,
    role: 'Technician',
    status: 'Active',
    safetyStatus: 'Normal',
    mustChangePassword: false,
    passwordHash: 'hash',
    skills: ['Networking'],
    createdAt: new Date(2026, 0, Number(id.slice(1))),
    ...fields,
  })
  test('UT-30: the technician with the skill and the lowest workload is chosen', () => {
    const load = new Map([
      ['t1', 3],
      ['t2', 1],
    ])
    assert.equal(chooseTechnician([tech('t1'), tech('t2')], 'Networking', load)._id, 't2')
  })
  test('UT-31: nobody with the skill means no automatic assignment', () => {
    assert.equal(chooseTechnician([tech('t1', { skills: ['Security'] })], 'Networking'), null)
  })
  test('UT-32: inactive technicians are not chosen', () => {
    assert.equal(chooseTechnician([tech('t1', { status: 'Suspended' }), tech('t2', { status: 'Deactivated' })], 'Networking'), null)
  })
  test('UT-34 / DEF-01: Flagged, Under Review and Suspended technicians are never chosen', () => {
    for (const safetyStatus of ['Flagged', 'Under Review', 'Suspended']) assert.equal(isEligible(tech('t1', { safetyStatus }), 'Networking'), false, safetyStatus)
  })
  test('DEF-12: a technician who never set a password is not chosen', () => {
    assert.equal(isEligible(tech('t1', { mustChangePassword: true }), 'Networking'), false)
    assert.equal(isEligible(tech('t1', { passwordHash: null }), 'Networking'), false)
  })
  test('UT-33: on equal workload, the oldest account first', () => {
    assert.equal(chooseTechnician([tech('t5'), tech('t2')], 'Networking')._id, 't2')
  })
  test('the required skill comes from the classification, else from the category', () => {
    const categories = [{ key: 'website-development', skill: 'Web Development' }]
    assert.equal(requiredSkill({ classification: { category: 'Security' }, category: 'website-development' }, categories), 'Security')
    assert.equal(requiredSkill({ classification: null, category: 'website-development' }, categories), 'Web Development')
    assert.equal(requiredSkill({ classification: null, category: 'unknown' }, categories), 'General IT')
  })
})

describe('Ticket state machine (UT-35, DEF-02)', () => {
  const technician = { _id: 'tech1', role: 'Technician' }
  const other = { _id: 'tech2', role: 'Technician' }
  const manager = { _id: 'm1', role: 'Manager' }
  const ticket = (status, fields = {}) => ({ status, technician: 'tech1', assignmentConfirmed: true, ...fields })
  test('only the assigned technician resolves, and only In Progress or Escalated', () => {
    for (const status of ['In Progress', 'Escalated']) assert.equal(allowedFor(technician, ticket(status)).resolve, true, status)
    for (const status of ['New', 'Pending Assignment', 'Assigned', 'Pending Escalation', 'Resolved', 'Closed']) assert.equal(allowedFor(technician, ticket(status)).resolve, false, status)
    assert.equal(allowedFor(other, ticket('In Progress')).resolve, false)
    assert.equal(allowedFor(manager, ticket('In Progress')).resolve, false)
  })
  test('accept and reject only while Assigned', () => {
    assert.equal(allowedFor(technician, ticket('Assigned')).accept, true)
    assert.equal(allowedFor(technician, ticket('In Progress')).accept, false)
  })
  test('managers: assign without technician, reassign open work, close anything not closed', () => {
    assert.equal(allowedFor(manager, ticket('Pending Assignment', { technician: null })).assign, true)
    assert.equal(allowedFor(manager, ticket('In Progress')).reassign, true)
    assert.equal(allowedFor(manager, ticket('Resolved')).reassign, false)
    assert.equal(allowedFor(manager, ticket('Closed')).close, false)
    assert.equal(allowedFor(manager, ticket('Pending Escalation')).decideEscalation, true)
    assert.equal(allowedFor(technician, ticket('Pending Escalation')).decideEscalation, false)
  })
  test('the customer may delete before assignment and confirm or reopen only when Resolved', () => {
    assert.equal(customerAllowed(ticket('New', { technician: null })).delete, true)
    assert.equal(customerAllowed(ticket('Assigned')).delete, false)
    assert.equal(customerAllowed(ticket('Resolved')).confirm, true)
    assert.equal(customerAllowed(ticket('Closed')).reopen, false)
    assert.equal(customerAllowed(ticket('Closed')).chat, false)
  })
})

describe('Trust Center rules (UT-38)', () => {
  test('a serious report flags, a second one puts under review; Low and Medium change nothing', () => {
    assert.equal(nextSafetyStatus('Normal', 'High'), 'Flagged')
    assert.equal(nextSafetyStatus('Flagged', 'Critical'), 'Under Review')
    assert.equal(nextSafetyStatus('Under Review', 'Critical'), null)
    assert.equal(nextSafetyStatus('Suspended', 'High'), null)
    assert.equal(nextSafetyStatus('Normal', 'Medium'), null)
    assert.equal(nextSafetyStatus('Normal', 'Low'), null)
  })
  test('only an Admin applies Suspended or changes a Suspended report', () => {
    assert.ok(!statusesFor({ role: 'Manager' }, { status: 'Submitted' }).includes('Suspended'))
    assert.ok(statusesFor({ role: 'Admin' }, { status: 'Submitted' }).includes('Suspended'))
    assert.deepEqual(statusesFor({ role: 'Manager' }, { status: 'Suspended' }), [])
  })
})

describe('Uploaded files (UT-40, DEF-09, DEF-10)', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex')
  const file = (name, buffer, size = buffer.length) => ({ originalname: name, buffer, size })
  test('exactly 10 MB is accepted; 10 MB + 1 byte is refused with 413', () => {
    const pdf = Buffer.alloc(10_485_760, 0x20)
    pdf.write('%PDF-', 0)
    assert.equal(inspectFile(file('big.pdf', pdf), ATTACHMENT_RULES).extension, 'pdf')
    assert.throws(() => inspectFile(file('big.pdf', pdf, 10_485_761), ATTACHMENT_RULES), (e) => e.status === 413 && e.code === 'FILE_TOO_LARGE')
  })
  test('a type that is not allowed is refused with 400', () => {
    assert.throws(() => inspectFile(file('tool.exe', Buffer.from('MZ....')), ATTACHMENT_RULES), (e) => e.status === 400 && e.code === 'FILE_REFUSED')
  })
  test('a renamed program or text is refused by its content', () => {
    assert.throws(() => inspectFile(file('photo.png', Buffer.from('MZ fake program')), ATTACHMENT_RULES), (e) => e.code === 'FILE_REFUSED')
    assert.throws(() => inspectFile(file('photo.jpg', Buffer.from('hello')), PHOTO_RULES, { picture: true }), /not a valid picture/)
    assert.equal(inspectFile(file('photo.png', PNG), PHOTO_RULES, { picture: true }).mimeType, 'image/png')
  })
  test('photos: 2 MB is accepted, more is refused; GIF is not a photo type', () => {
    const big = Buffer.concat([PNG, Buffer.alloc(2_097_152 - PNG.length)])
    assert.ok(inspectFile(file('me.png', big), PHOTO_RULES))
    assert.throws(() => inspectFile(file('me.png', big, 2_097_153), PHOTO_RULES), (e) => e.status === 413)
    assert.throws(() => inspectFile(file('me.gif', Buffer.from('GIF89a')), PHOTO_RULES), (e) => e.status === 400)
  })
})

describe('Input cleaning and checks (FT-11.4-02, DEF-06, DEF-08, UT-37, UT-20)', () => {
  test('HTML and scripts are removed; plain comparisons stay', () => {
    assert.equal(cleanText('<script>alert(1)</script>Printer <b>broken</b>'), 'Printer broken')
    assert.equal(cleanText('<img src=x onerror=alert(1)>Hi'), 'Hi')
    assert.equal(cleanText('3 < 5 and 7 > 2'), '3 < 5 and 7 > 2')
  })
  test('operator keys and prototype keys are refused', () => {
    assert.throws(() => assertNoOperators({ email: { $gt: '' } }), (e) => e.code === 'INVALID_INPUT')
    assert.throws(() => assertNoOperators({ 'a.b': 1 }), (e) => e.code === 'INVALID_INPUT')
    assert.throws(() => assertNoOperators(JSON.parse('{"__proto__": {"x": 1}}')), (e) => e.code === 'INVALID_INPUT')
    assert.doesNotThrow(() => assertNoOperators({ list: [{ ok: 1 }] }))
  })
  test('text fields refuse objects', () => {
    assert.throws(() => text({ $ne: null }, { field: 'email' }), (e) => e.code === 'VALIDATION')
    assert.equal(text('  hi  '), 'hi')
  })
  test('DEF-06: phone numbers with spaces, brackets or dashes are accepted', () => {
    for (const phone of ['078 123 4567', '+250 78 123 4567', '(078) 123-4567', '+33 6 12 34 56 78']) assert.equal(phoneError(phone), '', phone)
    for (const phone of ['12345', '079 123', '+250 61 123 4567']) assert.notEqual(phoneError(phone), '', phone)
  })
  test('emails', () => {
    assert.equal(emailError('name@example.com'), '')
    assert.notEqual(emailError('name@example'), '')
  })
  test('UT-37: password rules', () => {
    assert.equal(passwordIsStrong('Strong#Pass1'), true)
    for (const weak of ['Sh#1a', 'lowercase#1', 'UPPERCASE#1', 'NoDigits#x', 'NoSpecial1x', `${'A#1a'.repeat(40)}`]) assert.equal(passwordIsStrong(weak), false, weak)
  })
  test('UT-20: codes have 6 digits from 100000 to 999999; temporary passwords meet the rules', () => {
    for (let i = 0; i < 500; i += 1) {
      const code = Number(makeCode())
      assert.ok(code >= 100000 && code <= 999999)
    }
    for (let i = 0; i < 50; i += 1) assert.equal(passwordIsStrong(makeTemporaryPassword()), true)
    assert.equal(maskEmail('grace@example.com'), 'g***@example.com')
  })
  test('conversation ids', () => {
    assert.deepEqual(parseConversation('ticket:TK-000001'), { kind: 'ticket', ticketNumber: 'TK-000001' })
    assert.equal(parseConversation('team:a:b'), null)
    assert.equal(parseConversation('ticket:TK-1:x'), null)
    const a = 'a'.repeat(24)
    const b = 'b'.repeat(24)
    assert.deepEqual(parseConversation(`direct:${a}:${b}`), { kind: 'direct', members: [a, b] })
  })
})
