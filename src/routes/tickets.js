// Tickets of customers and staff, the ticket chat, and the Trust Center reports of customers
// (REQ-3.x, 5.2, 6.1, 6.2).
import { Router } from 'express'
import { auth, MANAGERS, requireRole, STAFF } from '../middleware/auth.js'
import * as chat from '../services/chat.js'
import { ATTACHMENT_RULES, receiveFiles } from '../services/files.js'
import * as tickets from '../services/tickets.js'
import * as trust from '../services/trustCenter.js'

const router = Router()
const signedIn = auth()
const customer = [signedIn, requireRole('End-User')]
const staff = [signedIn, requireRole(...STAFF)]
const technician = [signedIn, requireRole('Technician')]
const manager = [signedIn, requireRole(...MANAGERS)]

// --- Customer ---
router.get('/my/tickets', customer, async (req, res) => res.json(await tickets.listOwnTickets(req.user, req.query)))
router.get('/my/tickets/counts', customer, async (req, res) => res.json(await tickets.ownTicketCounts(req.user)))
router.post('/my/tickets', customer, receiveFiles('attachments', ATTACHMENT_RULES, tickets.MAX_ATTACHMENTS), async (req, res) =>
  res.status(201).json(await tickets.createTicket(req.user, req.body ?? {}, req.files ?? [])),
)
router.get('/my/tickets/:number', customer, async (req, res) => res.json(await tickets.getOwnTicket(req.user, req.params.number)))
router.delete('/my/tickets/:number', customer, async (req, res) => res.json(await tickets.deleteOwnTicket(req.user, req.params.number)))
router.post('/my/tickets/:number/confirm', customer, async (req, res) => res.json(await tickets.confirmOwnTicket(req.user, req.params.number)))
router.post('/my/tickets/:number/reopen', customer, async (req, res) => res.json(await tickets.reopenOwnTicket(req.user, req.params.number)))
router.post('/my/tickets/:number/reports', customer, receiveFiles('evidence', ATTACHMENT_RULES, 10), async (req, res) =>
  res.status(201).json(await trust.createReport(req.user, req.params.number, req.body ?? {}, req.files ?? [])),
)
router.get('/my/reports', customer, async (req, res) => res.json(await trust.listMyReports(req.user)))
router.get('/report-reasons', signedIn, (req, res) => res.json(trust.reportReasons()))

// --- Staff ---
router.get('/tickets', staff, async (req, res) => res.json(await tickets.listStaffTickets(req.user, req.query)))
router.get('/tickets/:number', staff, async (req, res) => res.json(await tickets.getStaffTicket(req.user, req.params.number)))
router.post('/tickets/:number/accept', technician, async (req, res) => res.json(await tickets.acceptTicket(req.user, req.params.number)))
router.post('/tickets/:number/reject', technician, async (req, res) => res.json(await tickets.rejectTicket(req.user, req.params.number)))
router.post('/tickets/:number/escalation-request', technician, async (req, res) => res.json(await tickets.requestEscalation(req.user, req.params.number, req.body ?? {})))
router.post('/tickets/:number/resolve', technician, async (req, res) => res.json(await tickets.resolveTicket(req.user, req.params.number, req.body ?? {})))
router.post('/tickets/:number/classification', technician, async (req, res) => res.json(await tickets.rerunClassification(req.user, req.params.number)))
router.post('/tickets/:number/assign', manager, async (req, res) => res.json(await tickets.assignTicket(req.user, req.params.number, req.body ?? {})))
router.post('/tickets/:number/unassign', manager, async (req, res) => res.json(await tickets.unassignTicket(req.user, req.params.number)))
router.post('/tickets/:number/confirm-assignment', manager, async (req, res) => res.json(await tickets.confirmAssignment(req.user, req.params.number)))
router.post('/tickets/:number/priority', manager, async (req, res) => res.json(await tickets.changePriority(req.user, req.params.number, req.body ?? {})))
router.post('/tickets/:number/escalation-decision', manager, async (req, res) => res.json(await tickets.decideEscalation(req.user, req.params.number, req.body ?? {})))
router.post('/tickets/:number/close', manager, async (req, res) => res.json(await tickets.closeTicket(req.user, req.params.number)))
router.delete('/tickets/:number', manager, async (req, res) => res.json(await tickets.deleteStaffTicket(req.user, req.params.number, req.body ?? {})))
router.get('/tickets/:number/technicians', manager, async (req, res) => res.json(await tickets.listAssignableTechnicians(req.user, req.params.number)))

router.get('/deleted-tickets', manager, async (req, res) => res.json(await tickets.listDeletedTickets()))
router.post('/deleted-tickets/:number/restore', manager, async (req, res) => res.json(await tickets.restoreTicket(req.user, req.params.number)))
router.delete('/deleted-tickets/:number', manager, async (req, res) => res.json(await tickets.removeTicketPermanently(req.user, req.params.number)))

// --- Ticket chat (every role; access checked per ticket) ---
router.get('/tickets/:number/messages', signedIn, async (req, res) => res.json(await chat.listTicketMessages(req.user, req.params.number)))
router.post('/tickets/:number/messages', signedIn, receiveFiles('files', ATTACHMENT_RULES, 10), async (req, res) =>
  res.status(201).json(await chat.sendTicketMessage(req.user, req.params.number, req.body ?? {}, req.files ?? [])),
)
router.delete('/tickets/:number/messages/:messageId', signedIn, async (req, res) => res.json(await chat.deleteTicketMessage(req.user, req.params.number, req.params.messageId)))
router.post('/tickets/:number/typing', signedIn, async (req, res) => res.json(await chat.ticketTyping(req.user, req.params.number)))

export default router
