// Notifications, Trust Center, Knowledge Base, rules, settings and records.
import mongoose from 'mongoose'
import { PRIORITIES, REPORT_STATUSES, SEVERITIES, URGENCIES } from '../lib/validation.js'

const { Schema, model } = mongoose
const id = Schema.Types.ObjectId

const notificationSchema = new Schema(
  {
    user: { type: id, ref: 'User', required: true },
    type: { type: String, required: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    ticketNumber: { type: String, default: null },
    isRead: { type: Boolean, default: false },
  },
  { timestamps: true },
)
notificationSchema.index({ user: 1, isRead: 1, createdAt: -1 })

const misconductReportSchema = new Schema(
  {
    number: { type: String, required: true, unique: true },
    owner: { type: id, ref: 'User', required: true, index: true },
    ticketNumber: { type: String, required: true },
    technician: { type: id, ref: 'User', required: true, index: true },
    technicianName: { type: String, required: true },
    reasons: [String],
    severity: { type: String, required: true, enum: SEVERITIES },
    description: { type: String, required: true, maxlength: 5000 },
    evidence: [{ type: id, ref: 'StoredFile' }],
    status: { type: String, enum: REPORT_STATUSES, default: 'Submitted', index: true },
    // The chat and the history as they were when the report was sent (REQ-5.2).
    snapshot: { messages: { type: [Schema.Types.Mixed], default: [] }, timeline: { type: [Schema.Types.Mixed], default: [] } },
    history: [{ _id: false, status: String, at: Date, by: String, note: String }],
    // REQ-5.7: the technician's answer (no screen yet).
    technicianResponse: { text: { type: String, default: null }, at: { type: Date, default: null } },
  },
  { timestamps: true },
)

const articleSchema = new Schema(
  {
    title: { type: String, required: true, maxlength: 200 },
    category: { type: String, required: true },
    tags: [String],
    summary: { type: String, default: '', maxlength: 500 },
    body: { type: String, required: true, maxlength: 50000 },
    published: { type: Boolean, default: false, index: true },
    views: { type: Number, default: 0 },
    author: { type: id, ref: 'User', default: null },
    authorName: { type: String, default: '' },
  },
  { timestamps: true },
)

const slaRuleSchema = new Schema({ priority: { type: String, required: true, unique: true, enum: PRIORITIES }, hours: { type: Number, required: true, min: 1, max: 2000 } }, { timestamps: true })

// Stored only: SRS REQ-10.2 says priority rules are not applied to tickets.
const priorityRuleSchema = new Schema(
  {
    number: { type: String, required: true, unique: true },
    keywords: [String],
    category: { type: String, default: null },
    urgency: { type: String, enum: [...URGENCIES, null], default: null },
    priority: { type: String, required: true, enum: PRIORITIES },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
)

const settingSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, default: 'system' },
    // Applied (REQ-10.3):
    autoAssignment: { type: Boolean, default: true },
    autoClassification: { type: Boolean, default: true },
    // Stored, not applied yet (SRS REQ-10.3):
    systemName: { type: String, default: 'Isaiah IT Support' },
    supportEmail: { type: String, default: 'support@isaiahitsupport.local' },
    uploadLimitMb: { type: Number, default: 10 },
    sessionTimeoutMinutes: { type: Number, default: 30 },
    maintenanceMode: { type: Boolean, default: false },
  },
  { timestamps: true },
)

const auditLogSchema = new Schema({
  at: { type: Date, required: true, index: true },
  type: { type: String, required: true, index: true },
  action: { type: String, required: true },
  actor: { type: id, ref: 'User', default: null },
  actorName: { type: String, required: true },
  actorRole: { type: String, required: true },
  target: { type: String, default: '' },
  detail: { type: String, default: '' },
})

const emailDeliverySchema = new Schema(
  {
    to: { type: String, required: true },
    template: { type: String, required: true },
    subject: { type: String, required: true },
    status: { type: String, enum: ['sent', 'failed'], required: true },
    attempts: { type: Number, required: true },
    error: { type: String, default: null },
    messageId: { type: String, default: null },
  },
  { timestamps: true },
)

const counterSchema = new Schema({ _id: String, value: { type: Number, default: 0 } })

export const Notification = model('Notification', notificationSchema)
export const MisconductReport = model('MisconductReport', misconductReportSchema)
export const Article = model('Article', articleSchema)
export const SlaRule = model('SlaRule', slaRuleSchema)
export const PriorityRule = model('PriorityRule', priorityRuleSchema)
export const Setting = model('Setting', settingSchema)
export const AuditLog = model('AuditLog', auditLogSchema)
export const EmailDelivery = model('EmailDelivery', emailDeliverySchema)
export const Counter = model('Counter', counterSchema)

// TK-000001, AR-000001, RP-000001, PR-1: the next number, safe when two requests come at once.
export async function nextNumber(name, prefix, width = 6) {
  const counter = await Counter.findOneAndUpdate({ _id: name }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' })
  return `${prefix}-${width ? String(counter.value).padStart(width, '0') : counter.value}`
}
