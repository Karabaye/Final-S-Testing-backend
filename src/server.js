// Starts the backend: database, HTTP server, live updates and the SLA check.
import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { createApp } from './app.js'
import { config } from './config/env.js'
import { connectDatabase, disconnectDatabase } from './config/db.js'
import { startSlaSweep } from './jobs/slaSweep.js'
import { logger } from './lib/logger.js'
import { attachRealtime, closeRealtime } from './realtime/hub.js'
import './services/chat.js' // registers who may open a live conversation

export async function startServer({ port = config.port, mongoUri = config.mongoUri, sweep = true } = {}) {
  await connectDatabase(mongoUri)
  const app = createApp()
  const server = http.createServer(app)
  attachRealtime(server)
  const stopSweep = sweep ? startSlaSweep() : () => {}
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, resolve)
  })
  const address = server.address()
  logger.info('Server started', { port: address.port, environment: config.production ? 'production' : config.test ? 'test' : 'development', emailMode: config.email.mode })

  async function stop() {
    stopSweep()
    await closeRealtime()
    await new Promise((resolve) => server.close(() => resolve()))
    server.closeAllConnections?.()
    await disconnectDatabase()
  }
  return { server, port: address.port, stop }
}

// Run directly (npm start / npm run dev).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer()
    .then(({ stop }) => {
      let stopping = false
      const shutdown = async (signal) => {
        if (stopping) return
        stopping = true
        logger.info('Stopping', { signal })
        try {
          await stop()
          process.exit(0)
        } catch (error) {
          logger.error('Stop failed', { error })
          process.exit(1)
        }
      }
      process.on('SIGINT', () => shutdown('SIGINT'))
      process.on('SIGTERM', () => shutdown('SIGTERM'))
    })
    .catch((error) => {
      logger.error('The server could not start', { reason: error.message })
      process.exit(1)
    })
}
