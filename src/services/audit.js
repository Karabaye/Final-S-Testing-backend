// REQ-10.4: important actions are recorded. A failed record never stops the action itself.
import { logger } from '../lib/logger.js'
import { AuditLog } from '../models/system.js'

// actor: the user who acted, or null for the system (or a visitor).
export async function audit(actor, type, action, target = '', detail = '', { session } = {}) {
  try {
    await AuditLog.create(
      [
        {
          at: new Date(),
          type,
          action,
          actor: actor?._id ?? null,
          actorName: actor?.fullName ?? 'System',
          actorRole: actor?.role ?? 'System',
          target: String(target ?? ''),
          detail: String(detail ?? ''),
        },
      ],
      { session },
    )
  } catch (error) {
    logger.error('Audit record failed', { error, type, action })
  }
}
