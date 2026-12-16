// Helpers for the MongoDB connection string. The application uses MongoDB Atlas only.

export const DEFAULT_DATABASE = 'isaiah_it_support'

const URI = /^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/([^?]*))?(\?.*)?$/

// A connection string without a database name (Atlas gives one like that) would make the
// driver use a database called "test". The application's own database is used instead.
export function withDatabaseName(uri, name = DEFAULT_DATABASE) {
  const match = URI.exec(uri)
  if (!match || match[2]) return uri
  return `${match[1]}/${name}${match[3] ?? ''}`
}

// The hosts of a connection string, without the user name and password, for the log.
export function hostsOf(uri) {
  const match = URI.exec(uri)
  return match ? match[1].replace(/^mongodb(?:\+srv)?:\/\//, '').replace(/^.*@/, '') : 'unknown'
}

// The database name of a connection string ('' when there is none).
export function databaseOf(uri) {
  return URI.exec(uri)?.[2] ?? ''
}

// True when every host is a MongoDB Atlas host (*.mongodb.net).
export function isAtlasUri(uri) {
  const hosts = hostsOf(uri)
  if (hosts === 'unknown') return false
  return hosts.split(',').every((host) => /^[a-z0-9.-]+\.mongodb\.net(:\d+)?$/i.test(host.trim()))
}

// The example text of .env.example that must be replaced by the real user and password.
export const hasPlaceholders = (uri) => /<db_username>|<db_password>|<cluster>/.test(uri)
