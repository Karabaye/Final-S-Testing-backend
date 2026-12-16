// Who is calling, and may they (REQ-11.2, UT-36)?
import { AppError, forbidden } from '../lib/errors.js'
import { User } from '../models/accounts.js'
import { ACCESS_COOKIE, clearSessionCookies, verifyAccessToken } from '../services/tokens.js'

// The signed-in user, loaded again on every request: a suspended, deactivated or deleted
// account, or one whose password was reset, loses access at once.
// A temporary password allows only the calls that change it (FT-1.6-02, DEF-03).
export function auth({ allowTemporaryPassword = false } = {}) {
  return async (req, res, next) => {
    const token = req.cookies?.[ACCESS_COOKIE]
    if (!token) throw new AppError(401, 'NOT_SIGNED_IN', 'Please sign in to continue.')
    const { userId, sessionVersion } = verifyAccessToken(token)
    const user = await User.findById(userId)
    if (!user || user.status !== 'Active' || (user.sessionVersion ?? 0) !== sessionVersion) {
      clearSessionCookies(res)
      throw new AppError(401, 'NOT_SIGNED_IN', 'Your session has ended. Please sign in again.')
    }
    if (user.mustChangePassword && !allowTemporaryPassword) {
      throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Please change your temporary password first.')
    }
    req.user = user
    next()
  }
}

export const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!roles.includes(req.user?.role)) throw forbidden()
    next()
  }

export const STAFF = ['Technician', 'Manager', 'Admin']
export const MANAGERS = ['Manager', 'Admin']
export const isManager = (user) => MANAGERS.includes(user.role)
