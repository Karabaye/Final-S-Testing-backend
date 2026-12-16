// Conversations, notifications, menu counters, dashboards, search, Knowledge Base, Trust Center
// review, administration, reports and files.
import { Router } from 'express'
import { auth, MANAGERS, requireRole } from '../middleware/auth.js'
import * as admin from '../services/administration.js'
import * as chat from '../services/chat.js'
import * as dashboards from '../services/dashboards.js'
import { findFileFor } from '../services/fileAccess.js'
import { ATTACHMENT_RULES, filePath, receiveFiles } from '../services/files.js'
import * as kb from '../services/knowledgeBase.js'
import * as notifications from '../services/notifications.js'
import * as reports from '../services/reports.js'
import * as trust from '../services/trustCenter.js'

const router = Router()
const signedIn = auth()
const onlyAdmin = [signedIn, requireRole('Admin')]
const manager = [signedIn, requireRole(...MANAGERS)]
const reader = [signedIn, requireRole('End-User', 'Technician', 'Admin')]

// --- Conversations (REQ-6.1, 6.2) ---
router.get('/conversations', signedIn, async (req, res) => res.json(await chat.listConversations(req.user)))
router.get('/conversations/:id/messages', signedIn, async (req, res) => res.json(await chat.conversationMessages(req.user, req.params.id)))
router.post('/conversations/:id/messages', signedIn, receiveFiles('files', ATTACHMENT_RULES, 10), async (req, res) =>
  res.status(201).json(await chat.sendConversationMessage(req.user, req.params.id, req.body ?? {}, req.files ?? [])),
)
router.delete('/conversations/:id/messages/:messageId', signedIn, async (req, res) => res.json(await chat.deleteConversationMessage(req.user, req.params.id, req.params.messageId)))
router.post('/conversations/:id/typing', signedIn, async (req, res) => res.json(await chat.conversationTyping(req.user, req.params.id)))
router.post('/conversations/:id/read', signedIn, async (req, res) => res.json(await chat.markConversationRead(req.user, req.params.id)))

// --- Notifications and menu counters (REQ-6.3, 6.4) ---
router.get('/notifications', signedIn, async (req, res) => res.json(await notifications.listNotifications(req.user)))
router.get('/notifications/unread-count', signedIn, async (req, res) => res.json({ count: await notifications.unreadCount(req.user._id) }))
router.post('/notifications/read-all', signedIn, async (req, res) => res.json(await notifications.markAllRead(req.user)))
router.post('/notifications/:id/read', signedIn, async (req, res) => res.json(await notifications.markNotificationRead(req.user, req.params.id)))
router.delete('/notifications/:id', signedIn, async (req, res) => res.json(await notifications.deleteNotification(req.user, req.params.id)))
router.get('/menu-counts', signedIn, async (req, res) => res.json(await dashboards.menuCounts(req.user)))

// --- Dashboards and search (REQ-8.x, 10.5) ---
router.get('/dashboards/technician', signedIn, requireRole('Technician'), async (req, res) => res.json(await dashboards.technicianDashboard(req.user)))
router.get('/dashboards/manager', manager, async (req, res) => res.json(await dashboards.managerDashboard()))
router.get('/dashboards/admin', onlyAdmin, async (req, res) => res.json(await dashboards.adminDashboard()))
router.get('/search', manager, async (req, res) => res.json(await dashboards.globalSearch(req.user, req.query)))

// --- Knowledge Base (REQ-7.x) ---
router.get('/articles', reader, async (req, res) => res.json(await kb.listPublished(req.query)))
router.get('/articles/suggested', signedIn, requireRole('End-User'), async (req, res) => res.json(await kb.listSuggested(req.user, req.query)))
router.get('/articles/:id', reader, async (req, res) => res.json(await kb.getPublished(req.params.id)))
router.post('/articles/:id/views', reader, async (req, res) => res.json(await kb.recordView(req.params.id)))
router.get('/kb/articles', onlyAdmin, async (req, res) => res.json(await kb.listAll(req.query)))
router.post('/kb/articles', onlyAdmin, async (req, res) => res.status(201).json(await kb.saveArticle(req.user, null, req.body ?? {})))
router.get('/kb/articles/:id', onlyAdmin, async (req, res) => res.json(await kb.getForEdit(req.params.id)))
router.put('/kb/articles/:id', onlyAdmin, async (req, res) => res.json(await kb.saveArticle(req.user, req.params.id, req.body ?? {})))
router.delete('/kb/articles/:id', onlyAdmin, async (req, res) => res.json(await kb.deleteArticle(req.user, req.params.id)))
router.post('/kb/articles/:id/publish', onlyAdmin, async (req, res) => res.json(await kb.setPublished(req.user, req.params.id, true)))
router.post('/kb/articles/:id/unpublish', onlyAdmin, async (req, res) => res.json(await kb.setPublished(req.user, req.params.id, false)))

// --- Trust Center review (REQ-5.3 to 5.7) ---
router.get('/misconduct-reports', manager, async (req, res) => res.json(await trust.listReports(req.query)))
router.get('/misconduct-reports/:id', manager, async (req, res) => res.json(await trust.getReport(req.user, req.params.id)))
router.post('/misconduct-reports/:id/status', manager, async (req, res) => res.json(await trust.updateReportStatus(req.user, req.params.id, req.body ?? {})))
router.post('/misconduct-reports/:id/response', signedIn, requireRole('Technician'), async (req, res) => res.json(await trust.respondToReport(req.user, req.params.id, req.body ?? {})))

// --- Administration (REQ-4.1, 10.1 to 10.4) ---
router.get('/categories', signedIn, async (req, res) => res.json(await admin.publicCategories()))
router.get('/service-categories', onlyAdmin, async (req, res) => res.json(await admin.listCategories()))
router.post('/service-categories', onlyAdmin, async (req, res) => res.status(201).json(await admin.createCategory(req.user, req.body ?? {})))
router.patch('/service-categories/:id', onlyAdmin, async (req, res) => res.json(await admin.updateCategory(req.user, req.params.id, req.body ?? {})))
router.delete('/service-categories/:id', onlyAdmin, async (req, res) => res.json(await admin.deleteCategory(req.user, req.params.id)))
router.get('/sla-rules', onlyAdmin, async (req, res) => res.json(await admin.listSlaRules()))
router.put('/sla-rules/:priority', onlyAdmin, async (req, res) => res.json(await admin.saveSlaRule(req.user, req.params.priority, req.body ?? {})))
router.get('/priority-rules', onlyAdmin, async (req, res) => res.json(await admin.listPriorityRules()))
router.post('/priority-rules', onlyAdmin, async (req, res) => res.status(201).json(await admin.createPriorityRule(req.user, req.body ?? {})))
router.patch('/priority-rules/:id', onlyAdmin, async (req, res) => res.json(await admin.updatePriorityRule(req.user, req.params.id, req.body ?? {})))
router.delete('/priority-rules/:id', onlyAdmin, async (req, res) => res.json(await admin.deletePriorityRule(req.user, req.params.id)))
router.get('/settings', onlyAdmin, async (req, res) => res.json(await admin.getSettings()))
router.patch('/settings', onlyAdmin, async (req, res) => res.json(await admin.updateSettings(req.user, req.body ?? {})))
router.get('/audit-logs', manager, async (req, res) => res.json(await admin.listAuditLogs(req.query)))

// --- Reports (REQ-9.x) ---
router.get('/reports/:type', manager, async (req, res) => res.json(await reports.buildReport(req.params.type, req.query)))
router.get('/reports/:type/export', manager, async (req, res) => {
  const file = await reports.exportReport(req.user, req.params.type, String(req.query.format ?? ''), req.query)
  res.setHeader('Content-Type', file.contentType)
  res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`)
  res.setHeader('Cache-Control', 'no-store')
  res.send(file.buffer)
})

// --- Files (checked access; never served from a public folder) ---
const INLINE = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']
router.get('/files/:id', signedIn, async (req, res) => {
  const file = await findFileFor(req.user, req.params.id)
  const type = file.mimeType.split(';')[0]
  const disposition = INLINE.includes(type) && req.query.download === undefined ? 'inline' : 'attachment'
  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(file.originalName)}`)
  res.setHeader('Cache-Control', 'private, max-age=300')
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
  res.sendFile(filePath(file), { dotfiles: 'deny' })
})

export default router
