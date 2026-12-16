// Reports for Managers and Admins (REQ-9.1 to 9.5), with PDF and Excel (.xlsx) export.
// Every report has the same shape, so one page can show, chart, print and export it:
// { type, title, subtitle, totals: [{ label, value }], columns: [{ key, label }],
//   rows: [{ ...values }], chart: { title, items: [{ label, value }] } }
import ExcelJS from 'exceljs'
import PDFDocument from 'pdfkit'
import { AppError } from '../lib/errors.js'
import { OPEN, OPEN_WORK, PRIORITIES, text } from '../lib/validation.js'
import { User } from '../models/accounts.js'
import { Category, Ticket } from '../models/tickets.js'
import { MisconductReport } from '../models/system.js'
import { audit } from './audit.js'
import { computeSlaStatus, hoursFor, loadSlaRules } from './sla.js'

const SYSTEM = 'Isaiah IT Support'
const hoursBetween = (a, b) => (new Date(b) - new Date(a)) / 3600000
const average = (values) => (values.length ? Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 10) / 10 : null)
const percentText = (value) => (value === null ? 'No data' : `${value}%`)
const liveTickets = () => Ticket.find({ 'deleted.at': null }).lean()

// Share of tickets that met their deadline among those that are decided (resolved, or already
// past the deadline).
function compliance(tickets, now) {
  const decided = tickets.filter((t) => t.resolvedAt || computeSlaStatus(t, now) === 'Breached')
  const met = decided.filter((t) => computeSlaStatus(t, now) === 'On Track').length
  return { met, breached: decided.length - met, percent: decided.length ? Math.round((met / decided.length) * 100) : null }
}

function currentMonth(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

async function monthly(filters, now) {
  const month = text(filters.month, { field: 'month' }) || currentMonth(now)
  const match = /^(\d{4})-(\d{2})$/.exec(month)
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) throw new AppError(400, 'VALIDATION', 'Choose a month.', { fields: { month: 'Choose a month.' } })
  const from = new Date(Number(match[1]), Number(match[2]) - 1, 1)
  const to = new Date(Number(match[1]), Number(match[2]), 1)
  const [created, resolved, categories] = await Promise.all([
    Ticket.find({ 'deleted.at': null, createdAt: { $gte: from, $lt: to } }).sort({ createdAt: 1 }).lean(),
    Ticket.countDocuments({ 'deleted.at': null, resolvedAt: { $gte: from, $lt: to } }),
    Category.find().sort({ createdAt: 1 }).lean(),
  ])
  const technicians = await User.find({ _id: { $in: created.map((t) => t.technician).filter(Boolean) } }).select('fullName').lean()
  const nameOf = (id) => technicians.find((u) => String(u._id) === String(id))?.fullName ?? 'Not assigned'
  const label = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' }).format(from)
  return {
    type: 'monthly',
    title: 'Monthly ticket report',
    subtitle: label,
    totals: [
      { label: 'Created', value: created.length },
      { label: 'Resolved', value: resolved },
      { label: 'Closed', value: created.filter((t) => t.status === 'Closed').length },
      { label: 'Still open', value: created.filter((t) => OPEN.includes(t.status)).length },
      { label: 'SLA breached', value: created.filter((t) => computeSlaStatus(t, now) === 'Breached').length },
    ],
    columns: [
      { key: 'ticketNumber', label: 'Ticket' },
      { key: 'subject', label: 'Subject' },
      { key: 'category', label: 'Category' },
      { key: 'priority', label: 'Priority' },
      { key: 'status', label: 'Status' },
      { key: 'technician', label: 'Technician' },
      { key: 'sla', label: 'SLA' },
    ],
    rows: created.map((t) => ({
      ticketNumber: t.number,
      subject: t.subject,
      category: categories.find((c) => c.key === t.category)?.name ?? '',
      priority: t.priority,
      status: t.status,
      technician: t.technician ? nameOf(t.technician) : 'Not assigned',
      sla: computeSlaStatus(t, now),
    })),
    chart: { title: 'Tickets created by category', items: categories.map((c) => ({ label: c.name, value: created.filter((t) => t.category === c.key).length })) },
  }
}

async function technicians(filters, now) {
  const [people, tickets] = await Promise.all([User.find({ role: 'Technician' }).collation({ locale: 'en' }).sort({ fullName: 1 }).lean(), liveTickets()])
  const rows = people.map((tech) => {
    const theirs = tickets.filter((t) => String(t.technician) === String(tech._id))
    const done = theirs.filter((t) => t.resolvedAt)
    return {
      technician: tech.fullName,
      skills: (tech.skills ?? []).join(', '),
      open: theirs.filter((t) => OPEN_WORK.includes(t.status)).length,
      resolved: done.length,
      averageHours: average(done.map((t) => hoursBetween(t.createdAt, t.resolvedAt))) ?? 'No data',
      slaMet: percentText(compliance(theirs, now).percent),
      safetyStatus: tech.safetyStatus ?? 'Normal',
    }
  })
  return {
    type: 'technicians',
    title: 'Technician performance',
    subtitle: 'All time',
    totals: [
      { label: 'Technicians', value: rows.length },
      { label: 'Open tickets', value: rows.reduce((s, r) => s + r.open, 0) },
      { label: 'Resolved tickets', value: rows.reduce((s, r) => s + r.resolved, 0) },
    ],
    columns: [
      { key: 'technician', label: 'Technician' },
      { key: 'skills', label: 'Skills' },
      { key: 'open', label: 'Open' },
      { key: 'resolved', label: 'Resolved' },
      { key: 'averageHours', label: 'Average hours to resolve' },
      { key: 'slaMet', label: 'SLA met' },
      { key: 'safetyStatus', label: 'Safety status' },
    ],
    rows,
    chart: { title: 'Open tickets by technician', items: rows.map((r) => ({ label: r.technician, value: r.open })) },
  }
}

async function sla(filters, now) {
  const [all, rules] = await Promise.all([liveTickets(), loadSlaRules()])
  const total = compliance(all, now)
  const rows = PRIORITIES.map((priority) => {
    const these = all.filter((t) => t.priority === priority)
    const result = compliance(these, now)
    return { priority, hours: hoursFor(priority, rules), tickets: these.length, met: result.met, breached: result.breached, compliance: percentText(result.percent) }
  })
  const open = all.filter((t) => !t.resolvedAt && t.status !== 'Closed')
  return {
    type: 'sla',
    title: 'SLA compliance',
    subtitle: 'All tickets that are not deleted',
    totals: [
      { label: 'Compliance', value: percentText(total.percent) },
      { label: 'Deadlines met', value: total.met },
      { label: 'Breached', value: total.breached },
      { label: 'Open, at risk', value: open.filter((t) => computeSlaStatus(t, now) === 'At Risk').length },
      { label: 'Open, on track', value: open.filter((t) => computeSlaStatus(t, now) === 'On Track').length },
    ],
    columns: [
      { key: 'priority', label: 'Priority' },
      { key: 'hours', label: 'Hours allowed' },
      { key: 'tickets', label: 'Tickets' },
      { key: 'met', label: 'Met' },
      { key: 'breached', label: 'Breached' },
      { key: 'compliance', label: 'Compliance' },
    ],
    rows,
    chart: { title: 'Breached tickets by priority', items: rows.map((r) => ({ label: r.priority, value: r.breached })) },
  }
}

async function users() {
  const [customers, tickets, reports] = await Promise.all([User.find({ role: 'End-User' }).lean(), liveTickets(), MisconductReport.find().select('owner').lean()])
  const rows = customers
    .map((user) => {
      const theirs = tickets.filter((t) => String(t.owner) === String(user._id))
      const done = theirs.filter((t) => t.resolvedAt)
      return {
        user: user.fullName,
        company: user.company,
        tickets: theirs.length,
        open: theirs.filter((t) => OPEN.includes(t.status)).length,
        resolved: done.length,
        averageHours: average(done.map((t) => hoursBetween(t.createdAt, t.resolvedAt))) ?? 'No data',
        reports: reports.filter((r) => String(r.owner) === String(user._id)).length,
      }
    })
    .sort((a, b) => b.tickets - a.tickets || a.user.localeCompare(b.user))
  return {
    type: 'users',
    title: 'User performance',
    subtitle: 'Customers and their tickets, all time',
    totals: [
      { label: 'Customers', value: rows.length },
      { label: 'Tickets', value: rows.reduce((s, r) => s + r.tickets, 0) },
      { label: 'Misconduct reports', value: rows.reduce((s, r) => s + r.reports, 0) },
    ],
    columns: [
      { key: 'user', label: 'Customer' },
      { key: 'company', label: 'Company' },
      { key: 'tickets', label: 'Tickets' },
      { key: 'open', label: 'Open' },
      { key: 'resolved', label: 'Resolved' },
      { key: 'averageHours', label: 'Average hours to resolve' },
      { key: 'reports', label: 'Reports sent' },
    ],
    rows,
    chart: { title: 'Tickets by customer', items: rows.map((r) => ({ label: r.user, value: r.tickets })) },
  }
}

const BUILDERS = { monthly, technicians, sla, users }

export async function buildReport(type, filters = {}, now = new Date()) {
  const builder = Object.hasOwn(BUILDERS, type) ? BUILDERS[type] : null
  if (!builder) throw new AppError(404, 'REPORT_NOT_FOUND', 'This report does not exist.')
  return builder(filters, now)
}

// --- Export --------------------------------------------------------------------------------
const fileNameOf = (report, extension) =>
  `${`${report.title} ${report.subtitle}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report'}.${extension}`
const cell = (value) => (value === null || value === undefined ? '' : String(value))

function pdfBuffer(report, generatedBy) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: report.columns.length > 5 ? 'landscape' : 'portrait', margin: 40, info: { Title: report.title, Author: SYSTEM } })
    const chunks = []
    doc.on('data', (chunk) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    const left = doc.page.margins.left
    const width = doc.page.width - left - doc.page.margins.right
    doc.font('Helvetica-Bold').fontSize(16).fillColor('#111827').text(report.title)
    doc.font('Helvetica').fontSize(10).fillColor('#4b5563').text(`${report.subtitle}  |  ${SYSTEM}  |  Generated ${new Date().toLocaleString('en-GB')} by ${generatedBy}`)
    doc.moveDown(0.8)
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#111827').text(report.totals.map((t) => `${t.label}: ${t.value}`).join('     '))
    doc.moveDown(0.8)

    // The table: wider columns for longer texts, a repeated header on each new page.
    const lengths = report.columns.map((c) => Math.max(c.label.length, ...report.rows.slice(0, 200).map((r) => Math.min(40, cell(r[c.key]).length)), 4))
    const sum = lengths.reduce((s, n) => s + n, 0)
    const widths = lengths.map((n) => (n / sum) * width)
    const padding = 4
    const drawRow = (values, header) => {
      doc.font(header ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5)
      const height = Math.max(...values.map((v, i) => doc.heightOfString(v, { width: widths[i] - padding * 2 }))) + padding * 2
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) {
        doc.addPage()
        if (!header) drawRow(report.columns.map((c) => c.label), true)
      }
      const top = doc.y
      if (header) doc.rect(left, top, width, height).fill('#f3f4f6')
      let x = left
      values.forEach((value, i) => {
        doc.fillColor('#111827').text(value, x + padding, top + padding, { width: widths[i] - padding * 2 })
        x += widths[i]
      })
      doc.moveTo(left, top + height).lineTo(left + width, top + height).strokeColor('#e5e7eb').lineWidth(0.5).stroke()
      doc.x = left
      doc.y = top + height
    }
    drawRow(report.columns.map((c) => c.label), true)
    if (!report.rows.length) doc.font('Helvetica').fontSize(9).fillColor('#4b5563').text('No data for this report.', left, doc.y + 6)
    for (const row of report.rows) drawRow(report.columns.map((c) => cell(row[c.key])), false)
    doc.end()
  })
}

async function excelBuffer(report, generatedBy) {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = SYSTEM
  workbook.created = new Date()
  const sheet = workbook.addWorksheet(report.title.slice(0, 31))
  sheet.addRow([report.title]).font = { bold: true, size: 14 }
  sheet.addRow([`${report.subtitle} | ${SYSTEM} | Generated ${new Date().toLocaleString('en-GB')} by ${generatedBy}`]).font = { color: { argb: 'FF4B5563' } }
  sheet.addRow([])
  for (const total of report.totals) sheet.addRow([total.label, total.value])
  sheet.addRow([])
  const header = sheet.addRow(report.columns.map((c) => c.label))
  header.font = { bold: true }
  header.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }
    c.border = { bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } } }
  })
  for (const row of report.rows) sheet.addRow(report.columns.map((c) => row[c.key] ?? ''))
  sheet.columns.forEach((column, i) => {
    const key = report.columns[i]?.key
    const longest = Math.max(report.columns[i]?.label.length ?? 10, ...report.rows.map((r) => cell(key ? r[key] : '').length))
    column.width = Math.min(60, Math.max(12, longest + 2))
  })
  if (report.rows.length) sheet.autoFilter = { from: { row: header.number, column: 1 }, to: { row: header.number, column: report.columns.length } }
  sheet.views = [{ state: 'frozen', ySplit: header.number }]
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

// format: pdf | excel. Returns { fileName, contentType, buffer }.
export async function exportReport(user, type, format, filters) {
  if (!['pdf', 'excel'].includes(format)) throw new AppError(400, 'VALIDATION', 'Choose PDF or Excel.')
  const report = await buildReport(type, filters)
  const generatedBy = `${user.fullName} (${user.role})`
  const file =
    format === 'pdf'
      ? { fileName: fileNameOf(report, 'pdf'), contentType: 'application/pdf', buffer: await pdfBuffer(report, generatedBy) }
      : { fileName: fileNameOf(report, 'xlsx'), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: await excelBuffer(report, generatedBy) }
  await audit(user, 'Report', 'Report exported', report.title, format.toUpperCase())
  return file
}
