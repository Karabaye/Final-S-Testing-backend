// SLA deadlines and status (REQ-4.1 to 4.3; UT-01 to UT-10).
import { SlaRule } from '../models/system.js'

export const DEFAULT_SLA_HOURS = 72 // when a priority has no rule (SRS 2.5, UT-02)
export const AT_RISK_HOURS = 4 // At Risk when less than 4 hours are left; exactly 4 h is On Track (UT-06, UT-07)
const HOUR = 3600_000

// rules: [{ priority, hours }]
export const hoursFor = (priority, rules = []) => rules.find((rule) => rule.priority === priority)?.hours ?? DEFAULT_SLA_HOURS

// UT-03: the deadline is the creation time plus the hours of the priority.
export function calculateSlaDeadline(createdAt, priority, rules = []) {
  return new Date(new Date(createdAt).getTime() + hoursFor(priority, rules) * HOUR)
}

export const loadSlaRules = () => SlaRule.find().lean()

// On Track / At Risk / Breached at the time `now`. A resolved ticket keeps the result it had
// when it was resolved; a ticket closed without a resolution is On Track.
export function computeSlaStatus(ticket, now = Date.now()) {
  if (!ticket.slaDeadline) return 'On Track'
  const deadline = new Date(ticket.slaDeadline).getTime()
  if (ticket.resolvedAt) return new Date(ticket.resolvedAt).getTime() <= deadline ? 'On Track' : 'Breached'
  if (ticket.status === 'Closed') return 'On Track'
  const left = deadline - new Date(now).getTime()
  if (left < 0) return 'Breached'
  return left < AT_RISK_HOURS * HOUR ? 'At Risk' : 'On Track'
}
