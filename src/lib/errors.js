// Every refused request answers { code, message, details? } (the website's ApiError).
// details.fields holds one message per form field.
export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export const invalid = (fields, message = 'Please check the form.') => new AppError(400, 'VALIDATION', message, { fields })
export const notFound = (code, message) => new AppError(404, code, message)
export const conflict = (code, message) => new AppError(409, code, message)
export const forbidden = (message = 'You do not have access to this.') => new AppError(403, 'FORBIDDEN', message)
export const notAllowedNow = (message = 'This action is not possible in the current status. The page now shows the latest status.') =>
  new AppError(409, 'NOT_ALLOWED_NOW', message)

// Throws a validation error when the object of field messages is not empty.
export function assertValid(fields, message) {
  if (Object.keys(fields).length) throw invalid(fields, message)
}
