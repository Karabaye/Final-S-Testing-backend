// People, account requests and everything a sign-in needs (REQ-1.x).
import mongoose from 'mongoose'
import { ACCOUNT_STATUSES, REQUEST_STATUSES, ROLES, SAFETY_STATUSES, SKILLS } from '../lib/validation.js'

const { Schema, model } = mongoose
const id = Schema.Types.ObjectId

const userSchema = new Schema(
  {
    fullName: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    // null: the person cannot sign in until an Admin resets the password.
    passwordHash: { type: String, default: null },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    company: { type: String, default: '', trim: true, maxlength: 160 },
    role: { type: String, required: true, enum: ROLES },
    status: { type: String, required: true, enum: ACCOUNT_STATUSES, default: 'Active' },
    mustChangePassword: { type: Boolean, default: false },
    skills: { type: [{ type: String, enum: SKILLS }], default: undefined },
    safetyStatus: { type: String, enum: [...SAFETY_STATUSES, null], default: null },
    photo: { type: id, ref: 'StoredFile', default: null },
    passwordSetAt: { type: Date, default: null },
    lastSignInAt: { type: Date, default: null },
    // Raised when a password is reset or the account is stopped: every session of the
    // person ends at once.
    sessionVersion: { type: Number, default: 0 },
  },
  { timestamps: true },
)
userSchema.index({ role: 1, status: 1 })

const accountRequestSchema = new Schema(
  {
    number: { type: String, required: true, unique: true },
    fullName: { type: String, required: true, maxlength: 120 },
    email: { type: String, required: true, lowercase: true, maxlength: 254 },
    phone: { type: String, required: true, maxlength: 30 },
    company: { type: String, required: true, maxlength: 160 },
    status: { type: String, enum: REQUEST_STATUSES, default: 'Pending', index: true },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: id, ref: 'User', default: null },
    reviewerName: { type: String, default: null },
    rejectionReason: { type: String, default: '' },
    user: { type: id, ref: 'User', default: null },
  },
  { timestamps: true },
)

// One sign-in in progress: the 6-digit code is kept only as a hash (UT-13, UT-20).
const loginChallengeSchema = new Schema(
  {
    publicId: { type: String, required: true, unique: true },
    user: { type: id, ref: 'User', required: true, index: true },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    resendAt: { type: Date, required: true },
    tries: { type: Number, default: 0 },
    issuedCount: { type: Number, default: 1 },
    removeAt: { type: Date, required: true },
  },
  { timestamps: true },
)
loginChallengeSchema.index({ removeAt: 1 }, { expireAfterSeconds: 0 })

const passwordResetSchema = new Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    user: { type: id, ref: 'User', required: true, index: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    removeAt: { type: Date, required: true },
  },
  { timestamps: true },
)
passwordResetSchema.index({ removeAt: 1 }, { expireAfterSeconds: 0 })

// A signed-in browser. Only the hash of the refresh token is stored; each use replaces it.
const refreshSessionSchema = new Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    user: { type: id, ref: 'User', required: true, index: true },
    family: { type: String, required: true, index: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    replacedAt: { type: Date, default: null },
    userAgent: { type: String, default: '' },
    ip: { type: String, default: '' },
  },
  { timestamps: true },
)
refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const User = model('User', userSchema)
export const AccountRequest = model('AccountRequest', accountRequestSchema)
export const LoginChallenge = model('LoginChallenge', loginChallengeSchema)
export const PasswordReset = model('PasswordReset', passwordResetSchema)
export const RefreshSession = model('RefreshSession', refreshSessionSchema)
