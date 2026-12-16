// Service categories, tickets, chat messages and stored files (REQ-3.x, 4.x, 6.1).
import mongoose from 'mongoose'
import { PRIORITIES, SKILLS, SLA_STATUSES, TICKET_STATUSES, URGENCIES } from '../lib/validation.js'

const { Schema, model } = mongoose
const id = Schema.Types.ObjectId

const categorySchema = new Schema(
  {
    // The id the website uses (for example "general-support"); it never changes.
    key: { type: String, required: true, unique: true },
    name: { type: String, required: true, maxlength: 120 },
    nameLower: { type: String, required: true, unique: true },
    skill: { type: String, required: true, enum: SKILLS },
    needsEventDetails: { type: Boolean, default: false },
  },
  { timestamps: true },
)

const historySchema = new Schema({ at: { type: Date, required: true }, actor: String, action: String, detail: { type: String, default: '' } })

const classificationSchema = new Schema(
  {
    engine: String,
    category: String,
    priority: { type: String, enum: PRIORITIES },
    urgencyScore: Number,
    estimatedHours: Number,
    confidence: Number,
    checklist: [String],
    suggestedReplies: [String],
    relatedArticleIds: [String],
    classifiedAt: Date,
  },
  { _id: false },
)

const ticketSchema = new Schema(
  {
    number: { type: String, required: true, unique: true },
    owner: { type: id, ref: 'User', required: true },
    category: { type: String, required: true },
    subject: { type: String, required: true, maxlength: 200 },
    description: { type: String, required: true, maxlength: 10000 },
    urgency: { type: String, required: true, enum: URGENCIES },
    priority: { type: String, required: true, enum: PRIORITIES },
    status: { type: String, required: true, enum: TICKET_STATUSES, default: 'New' },
    technician: { type: id, ref: 'User', default: null },
    assignedBy: { type: String, default: null },
    assignmentConfirmed: { type: Boolean, default: true },
    flaggedForReassignment: { type: Boolean, default: false },
    slaDeadline: { type: Date, default: null },
    slaStatus: { type: String, enum: SLA_STATUSES, default: 'On Track' },
    // When each SLA alert was sent, so it is sent only once (UT-05, UT-09).
    slaAlerts: { atRisk: { type: Date, default: null }, breached: { type: Date, default: null } },
    resolution: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
    classification: { type: classificationSchema, default: null },
    event: {
      type: new Schema({ date: String, time: String, participants: Number, roomSetup: String, equipment: String }, { _id: false }),
      default: null,
    },
    attachments: [{ type: id, ref: 'StoredFile' }],
    timeline: [historySchema],
    deleted: {
      at: { type: Date, default: null },
      by: { type: String, default: null },
      byRole: { type: String, default: null },
      byUser: { type: id, ref: 'User', default: null },
      reason: { type: String, default: '' },
    },
  },
  // Two people changing the same ticket at the same moment: the second save is refused
  // (409) instead of silently overwriting the first change.
  { timestamps: true, optimisticConcurrency: true },
)
ticketSchema.index({ owner: 1, 'deleted.at': 1, createdAt: -1 })
ticketSchema.index({ technician: 1, status: 1 })
ticketSchema.index({ status: 1, 'deleted.at': 1 })
ticketSchema.index({ 'deleted.at': 1 })
ticketSchema.index({ category: 1 })

// Messages of every conversation: "ticket:TK-000001", "team:<technicianId>:<managerId>",
// "direct:<adminId>:<staffId>".
const messageSchema = new Schema(
  {
    conversation: { type: String, required: true },
    ticketNumber: { type: String, default: null },
    sender: { type: id, ref: 'User', required: true },
    senderName: { type: String, required: true },
    text: { type: String, default: '', maxlength: 5000 },
    files: [{ type: id, ref: 'StoredFile' }],
  },
  { timestamps: true },
)
messageSchema.index({ conversation: 1, createdAt: 1 })

const conversationReadSchema = new Schema({
  user: { type: id, ref: 'User', required: true },
  conversation: { type: String, required: true },
  lastReadAt: { type: Date, required: true },
})
conversationReadSchema.index({ user: 1, conversation: 1 }, { unique: true })

// A file kept on disk under a random name, and what it belongs to (who may download it).
const storedFileSchema = new Schema(
  {
    originalName: { type: String, required: true, maxlength: 255 },
    storedName: { type: String, required: true, unique: true },
    size: { type: Number, required: true },
    mimeType: { type: String, required: true },
    kind: { type: String, required: true, enum: ['attachment', 'message', 'evidence', 'photo'] },
    uploadedBy: { type: id, ref: 'User', required: true },
    ticketNumber: { type: String, default: null },
    conversation: { type: String, default: null },
    reportNumber: { type: String, default: null },
  },
  { timestamps: true },
)

export const Category = model('Category', categorySchema)
export const Ticket = model('Ticket', ticketSchema)
export const Message = model('Message', messageSchema)
export const ConversationRead = model('ConversationRead', conversationReadSchema)
export const StoredFile = model('StoredFile', storedFileSchema)
