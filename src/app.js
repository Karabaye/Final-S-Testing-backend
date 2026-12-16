// The Express application: protections, parsers, routes and the error handler.
import cookieParser from 'cookie-parser'
import express from 'express'
import helmet from 'helmet'
import mongoose from 'mongoose'
import { config } from './config/env.js'
import { errorHandler, notFoundRoute } from './middleware/errors.js'
import { generalLimit, rejectOperators, requestLog, sameOrigin } from './middleware/security.js'
import authRoutes from './routes/auth.js'
import peopleRoutes from './routes/people.js'
import ticketRoutes from './routes/tickets.js'
import workspaceRoutes from './routes/workspace.js'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', config.trustProxy ? 1 : false)
  app.set('query parser', 'simple') // a=1&a=2 gives an array; no nested objects from the URL

  app.use(requestLog)
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-origin' } }))
  app.use(generalLimit)
  app.use(express.json({ limit: '200kb' }))
  app.use(cookieParser())

  // Health check: is the server up, and can it reach the database?
  app.get('/api/health', (req, res) => {
    const database = mongoose.connection.readyState === 1 ? 'up' : 'down'
    res.status(database === 'up' ? 200 : 503).json({ status: database === 'up' ? 'ok' : 'degraded', database, time: new Date().toISOString() })
  })

  const api = express.Router()
  api.use(sameOrigin)
  api.use(rejectOperators)
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
  })
  api.use(authRoutes)
  api.use(peopleRoutes)
  api.use(ticketRoutes)
  api.use(workspaceRoutes)
  // Multipart bodies are read by the upload middleware inside the routes: check them there too.
  app.use('/api', api)
  app.use('/api', notFoundRoute)
  app.use(notFoundRoute)
  app.use(errorHandler)
  return app
}
