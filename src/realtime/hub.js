// Live updates (Socket.IO). Each signed-in browser joins the rooms "user:<id>" and
// "role:<role>". The hub also knows who is online, who has which conversation open and
// who is typing (REQ-6.2). Services send events through it; without a server (scripts,
// unit tests) every function does nothing.
import { EventEmitter } from 'node:events'
import { Server } from 'socket.io'
import { config } from '../config/env.js'
import { logger } from '../lib/logger.js'
import { User } from '../models/accounts.js'
import { ACCESS_COOKIE, verifyAccessToken } from '../services/tokens.js'

const TYPING_MS = 3000

let io = null
const socketsOf = new Map() // userId -> Set<socket>
const viewers = new Map() // conversation -> Map<userId, number of sockets>
const typists = new Map() // conversation -> Map<userId, timer>

// "change" (conversation): who is online, viewing or typing in that conversation changed.
export const presence = new EventEmitter()

// Set by the chat service: may this user open this conversation? (IT-06)
let mayJoin = async () => false
export function setJoinCheck(check) {
  mayJoin = check
}

function parseCookies(header = '') {
  const out = {}
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      out[key] = part.slice(index + 1).trim()
    }
  }
  return out
}

export function attachRealtime(httpServer) {
  io = new Server(httpServer, {
    path: '/socket.io',
    serveClient: false,
    cors: { origin: config.allowedOrigins, credentials: true },
    // Only the website may open a live connection.
    allowRequest: (req, callback) => callback(null, !req.headers.origin || config.allowedOrigins.includes(req.headers.origin)),
  })

  io.use(async (socket, next) => {
    try {
      const token = parseCookies(socket.handshake.headers.cookie)[ACCESS_COOKIE]
      if (!token) return next(new Error('NOT_SIGNED_IN'))
      const { userId, sessionVersion } = verifyAccessToken(token)
      const user = await User.findById(userId).select('fullName role status sessionVersion mustChangePassword').lean()
      if (!user || user.status !== 'Active' || (user.sessionVersion ?? 0) !== sessionVersion || user.mustChangePassword) {
        return next(new Error('NOT_SIGNED_IN'))
      }
      socket.data.user = { id: String(user._id), role: user.role, fullName: user.fullName }
      socket.data.viewing = new Set()
      next()
    } catch (error) {
      next(new Error(error.code === 'TOKEN_EXPIRED' ? 'TOKEN_EXPIRED' : 'NOT_SIGNED_IN'))
    }
  })

  io.on('connection', (socket) => {
    const { id, role } = socket.data.user
    socket.join(`user:${id}`)
    socket.join(`role:${role}`)
    const wasOnline = isOnline(id)
    if (!socketsOf.has(id)) socketsOf.set(id, new Set())
    socketsOf.get(id).add(socket)
    if (!wasOnline) announceOnline()

    socket.on('chat:join', async (conversation, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {}
      try {
        if (typeof conversation !== 'string' || conversation.length > 200) return reply({ ok: false, code: 'INVALID_INPUT' })
        if (!(await mayJoin(socket.data.user, conversation))) return reply({ ok: false, code: 'FORBIDDEN' })
        if (!socket.data.viewing.has(conversation)) {
          socket.data.viewing.add(conversation)
          socket.join(`chat:${conversation}`)
          const map = viewers.get(conversation) ?? new Map()
          map.set(id, (map.get(id) ?? 0) + 1)
          viewers.set(conversation, map)
          presence.emit('change', conversation)
        }
        reply({ ok: true })
      } catch (error) {
        logger.error('chat:join failed', { error })
        reply({ ok: false, code: 'SERVER_ERROR' })
      }
    })

    socket.on('chat:leave', (conversation) => leave(socket, conversation))

    socket.on('disconnect', () => {
      for (const conversation of [...socket.data.viewing]) leave(socket, conversation)
      const set = socketsOf.get(id)
      set?.delete(socket)
      if (set && set.size === 0) {
        socketsOf.delete(id)
        announceOnline()
      }
    })
  })
  return io
}

function leave(socket, conversation) {
  if (!socket.data.viewing.delete(conversation)) return
  socket.leave(`chat:${conversation}`)
  const id = socket.data.user.id
  const map = viewers.get(conversation)
  if (map) {
    const left = (map.get(id) ?? 1) - 1
    if (left > 0) map.set(id, left)
    else map.delete(id)
    if (map.size === 0) viewers.delete(conversation)
  }
  stopTyping(conversation, id, false)
  presence.emit('change', conversation)
}

// Somebody came online or went offline: every open conversation shows it.
function announceOnline() {
  for (const conversation of viewers.keys()) presence.emit('change', conversation)
}

export const isOnline = (userId) => (socketsOf.get(String(userId))?.size ?? 0) > 0
export const isViewing = (conversation, userId) => (viewers.get(conversation)?.get(String(userId)) ?? 0) > 0
export const isTyping = (conversation, userId) => typists.get(conversation)?.has(String(userId)) ?? false

export function setTyping(conversation, userId) {
  const id = String(userId)
  const map = typists.get(conversation) ?? new Map()
  clearTimeout(map.get(id))
  map.set(id, setTimeout(() => stopTyping(conversation, id), TYPING_MS))
  typists.set(conversation, map)
  presence.emit('change', conversation)
}

function stopTyping(conversation, userId, announce = true) {
  const map = typists.get(conversation)
  if (!map?.has(userId)) return
  clearTimeout(map.get(userId))
  map.delete(userId)
  if (map.size === 0) typists.delete(conversation)
  if (announce) presence.emit('change', conversation)
}

export function emitToUser(userId, event, payload = {}) {
  if (io && userId) io.to(`user:${userId}`).emit(event, payload)
}
export function emitToUsers(userIds, event, payload = {}) {
  for (const id of new Set(userIds.filter(Boolean).map(String))) emitToUser(id, event, payload)
}
export function emitToRoles(roles, event, payload = {}) {
  if (io) io.to(roles.map((role) => `role:${role}`)).emit(event, payload)
}
export function emitToAll(event, payload = {}) {
  if (io) io.emit(event, payload)
}

// Sends an event to every browser that has this conversation open, shaped for each person:
// shape(user) returns the payload, or null to send nothing to that person.
export async function emitToViewers(conversation, event, shape) {
  if (!io) return
  const sockets = await io.in(`chat:${conversation}`).fetchSockets()
  const cache = new Map()
  for (const socket of sockets) {
    const user = socket.data.user
    if (!cache.has(user.id)) cache.set(user.id, await shape(user))
    const payload = cache.get(user.id)
    if (payload) socket.emit(event, payload)
  }
}

// The live connections of a person stop showing a conversation (access was lost).
export function removeViewer(conversation, userId) {
  for (const socket of [...(socketsOf.get(String(userId)) ?? [])]) leave(socket, conversation)
}

// The account was stopped, deleted or its password reset: its live connections end.
export function endLiveSessions(userId) {
  const id = String(userId)
  emitToUser(id, 'session:ended')
  for (const socket of [...(socketsOf.get(id) ?? [])]) socket.disconnect(true)
}

export async function closeRealtime() {
  for (const map of typists.values()) for (const timer of map.values()) clearTimeout(timer)
  typists.clear()
  viewers.clear()
  socketsOf.clear()
  if (io) await new Promise((resolve) => io.close(() => resolve()))
  io = null
}
