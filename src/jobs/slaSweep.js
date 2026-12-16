// SLA monitoring (REQ-4.3; UT-05 to UT-10, IT-08, ST-04). A background check stores the SLA
// status of every open ticket and alerts the technician and the staff once per alert:
// once when the ticket becomes At Risk, once when it is Breached. A ticket that goes back to
// On Track (deadline extended) can be alerted again later (UT-09). Resolved and closed tickets
// are not checked (UT-08). One failing ticket does not stop the others (UT-10).
import { config } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { OPEN } from '../lib/validation.js'
import { Ticket } from '../models/tickets.js'
import { emitToRoles, emitToUsers } from '../realtime/hub.js'
import { notifyStaff, notifyUser } from '../services/notifications.js'
import { computeSlaStatus } from '../services/sla.js'
import { ticketChanged } from '../services/tickets.js'

const ALERTS = {
  'At Risk': { field: 'atRisk', title: 'Deadline warning', text: (t) => `${t.number} "${t.subject}" has less than 4 hours left before its SLA deadline.` },
  Breached: { field: 'breached', title: 'Deadline missed', text: (t) => `${t.number} "${t.subject}" has passed its SLA deadline.` },
}

async function sendAlert(ticket, status) {
  const alert = ALERTS[status]
  await notifyUser(ticket.technician, 'sla', alert.title, alert.text(ticket), ticket.number)
  await notifyStaff('sla', alert.title, alert.text(ticket), ticket.number)
}

// Checks every open ticket once. Returns what changed, for the log and the tests.
export async function updateSlaStatuses({ now = new Date() } = {}) {
  const result = { checked: 0, changed: [], alerts: [], failed: [] }
  const tickets = await Ticket.find({ 'deleted.at': null, status: { $in: OPEN }, resolvedAt: null, slaDeadline: { $ne: null } })
    .select('number subject owner technician status slaDeadline slaStatus slaAlerts resolvedAt')
    .lean()
  for (const ticket of tickets) {
    result.checked += 1
    try {
      const status = computeSlaStatus(ticket, now)
      const alerts = { atRisk: ticket.slaAlerts?.atRisk ?? null, breached: ticket.slaAlerts?.breached ?? null }
      const due = ALERTS[status] && !alerts[ALERTS[status].field] ? status : null
      if (status === 'On Track') alerts.atRisk = null // the earlier warning no longer applies (UT-09)
      if (status !== 'Breached') alerts.breached = null
      if (due) alerts[ALERTS[due].field] = now
      if (status === ticket.slaStatus && !due && alerts.atRisk === (ticket.slaAlerts?.atRisk ?? null) && alerts.breached === (ticket.slaAlerts?.breached ?? null)) continue
      // Saved only if the ticket did not change in the meantime (no double alert).
      const saved = await Ticket.updateOne(
        { _id: ticket._id, slaStatus: ticket.slaStatus, 'slaAlerts.atRisk': ticket.slaAlerts?.atRisk ?? null, 'slaAlerts.breached': ticket.slaAlerts?.breached ?? null },
        { $set: { slaStatus: status, slaAlerts: alerts } },
        { timestamps: false },
      )
      if (!saved.modifiedCount) continue
      if (status !== ticket.slaStatus) {
        result.changed.push({ ticketNumber: ticket.number, from: ticket.slaStatus, to: status })
        const payload = { ticketNumber: ticket.number, slaStatus: status }
        emitToUsers([ticket.technician, ticket.owner].filter(Boolean).map(String), 'ticket:sla', payload)
        emitToRoles(['Manager', 'Admin'], 'ticket:sla', payload)
        ticketChanged(ticket)
      }
      if (due) {
        await sendAlert(ticket, due)
        result.alerts.push({ ticketNumber: ticket.number, status: due })
      }
    } catch (error) {
      result.failed.push(ticket.number)
      logger.error('SLA check failed for a ticket', { error, ticketNumber: ticket.number })
    }
  }
  return result
}

// Runs the check now and then every SLA_SWEEP_SECONDS (300 by default; 0 switches it off).
export function startSlaSweep() {
  if (!config.slaSweepSeconds) return () => {}
  let running = false
  const run = async () => {
    if (running) return
    running = true
    try {
      const result = await updateSlaStatuses()
      if (result.changed.length || result.alerts.length || result.failed.length) logger.info('SLA check', { checked: result.checked, changed: result.changed.length, alerts: result.alerts.length, failed: result.failed.length })
    } catch (error) {
      logger.error('SLA check failed', { error })
    } finally {
      running = false
    }
  }
  const first = setTimeout(run, 2000)
  const timer = setInterval(run, config.slaSweepSeconds * 1000)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
