// Profile, users, technicians and account requests (REQ-1.2 to 1.4, 1.7, 5.1, 5.5).
import { Router } from 'express'
import { auth, MANAGERS, requireRole } from '../middleware/auth.js'
import * as requests from '../services/accountRequests.js'
import { publicUser } from '../services/auth.js'
import { PHOTO_RULES, receiveFiles } from '../services/files.js'
import * as users from '../services/users.js'

const router = Router()
const signedIn = auth()
const admin = [signedIn, requireRole('Admin')]

// --- Own profile (every role) ---
router.get('/profile', signedIn, (req, res) => res.json({ user: publicUser(req.user) }))
router.patch('/profile', signedIn, async (req, res) => res.json(await users.updateProfile(req.user, req.body ?? {})))
router.post('/profile/photo', signedIn, receiveFiles('photo', PHOTO_RULES, 1), async (req, res) => res.json(await users.uploadPhoto(req.user, req.files)))
router.post('/profile/password', signedIn, async (req, res) => res.json(await users.changeOwnPassword(req.user, req.body ?? {})))

// --- Account requests (Admin) ---
router.get('/account-requests', admin, async (req, res) => res.json(await requests.listRequests(req.query)))
router.get('/account-requests/:id', admin, async (req, res) => res.json(await requests.getRequest(req.params.id)))
router.patch('/account-requests/:id', admin, async (req, res) => res.json(await requests.updateRequest(req.user, req.params.id, req.body)))
router.delete('/account-requests/:id', admin, async (req, res) => res.json(await requests.deleteRequest(req.user, req.params.id)))
router.post('/account-requests/:id/approve', admin, async (req, res) => res.json(await requests.approveRequest(req.user, req.params.id, req.body)))
router.post('/account-requests/:id/reject', admin, async (req, res) => res.json(await requests.rejectRequest(req.user, req.params.id, req.body)))

// --- Users (Admin) ---
router.get('/users', admin, async (req, res) => res.json(await users.listUsers(req.query)))
router.post('/users', admin, async (req, res) => res.status(201).json(await users.createUser(req.user, req.body ?? {})))
router.get('/users/:id', admin, async (req, res) => res.json(await users.getUser(req.params.id)))
router.patch('/users/:id', admin, async (req, res) => res.json(await users.updateUser(req.user, req.params.id, req.body ?? {})))
router.delete('/users/:id', admin, async (req, res) => res.json(await users.deleteUser(req.user, req.params.id)))
router.post('/users/:id/role', admin, async (req, res) => res.json(await users.changeRole(req.user, req.params.id, req.body ?? {})))
router.post('/users/:id/status', admin, async (req, res) => res.json(await users.setStatus(req.user, req.params.id, req.body ?? {})))
router.post('/users/:id/reset-password', admin, async (req, res) => res.json(await users.resetUserPassword(req.user, req.params.id)))

// --- Technicians (Manager and Admin) ---
router.get('/technicians', signedIn, requireRole(...MANAGERS), async (req, res) => res.json(await users.listTechnicians(req.query)))
router.get('/technicians/:id', signedIn, requireRole(...MANAGERS), async (req, res) => res.json(await users.getTechnician(req.params.id)))

export default router
