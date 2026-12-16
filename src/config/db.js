import mongoose from 'mongoose'
import { logger } from '../lib/logger.js'
import { hostsOf, isAtlasUri } from '../lib/mongoUri.js'
import { config } from './env.js'

mongoose.set('strictQuery', true)

// Without the database a request fails within seconds with 503, instead of waiting
// (ST-14, DEF-07: an outage is never reported as an expired session).
// The first connection gets more time (DNS, TLS to Atlas). When it fails, the start stops with a
// clear message: there is no other database to fall back to.
export async function connectDatabase(uri = config.mongoUri) {
  if (!uri) throw new Error('No database connection string (MONGODB_URI).')
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 15000, bufferCommands: false, autoIndex: true })
  } catch (error) {
    await mongoose.disconnect().catch(() => {})
    const atlas = isAtlasUri(uri)
    const hint = atlas
      ? ' Check MONGODB_URI in backend/.env (database user and password), that this computer\'s IP address is allowed in Atlas > Network Access, and the internet connection.'
      : ''
    throw new Error(`Could not connect to ${atlas ? 'MongoDB Atlas' : 'the database'} (${hostsOf(uri)}): ${error.message}.${hint}`, { cause: error })
  }
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()))
  logger.info('Database connected', { database: mongoose.connection.name, hosts: hostsOf(uri) })
  return mongoose.connection
}

export const disconnectDatabase = () => mongoose.disconnect()

// Several changes that must happen together, or not at all (every Atlas cluster is a replica set).
export async function withTransaction(work) {
  const session = await mongoose.startSession()
  try {
    let result
    await session.withTransaction(async () => {
      result = await work(session)
    })
    return result
  } finally {
    await session.endSession()
  }
}

export const isDatabaseDown = (error) =>
  ['MongoNetworkError', 'MongoServerSelectionError', 'MongoNotConnectedError', 'MongoTopologyClosedError', 'MongoNetworkTimeoutError'].includes(error?.name) ||
  /before initial connection is complete|Client must be connected|connection .* closed|buffering timed out/i.test(error?.message ?? '')
