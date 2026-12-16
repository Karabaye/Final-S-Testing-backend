// Uploaded files (REQ-3.1, 1.7, 5.2, 6.1; UT-40, IT-08). A file is accepted only when its
// extension is allowed, its size is within the limit (inclusive: exactly 10 MB is fine) and
// its content matches its type. Files are kept under random names outside the web root and
// are downloaded only through GET /api/files/:id, which checks who may see them.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import multer from 'multer'
import { config } from '../config/env.js'
import { assertNoOperators } from '../lib/clean.js'
import { AppError } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { StoredFile } from '../models/tickets.js'

export const ATTACHMENT_RULES = {
  maxBytes: 10_485_760,
  maxLabel: '10 MB',
  extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'txt'],
}
export const PHOTO_RULES = { maxBytes: 2_097_152, maxLabel: '2 MB', extensions: ['jpg', 'jpeg', 'png', 'webp'] }

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip', txt: 'text/plain; charset=utf-8',
}

const starts = (buffer, bytes, offset = 0) => bytes.every((byte, i) => buffer[offset + i] === byte)
const ascii = (text) => [...text].map((c) => c.charCodeAt(0))
const ZIP = [0x50, 0x4b]
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
// Does the content look like this type? (A renamed program or text file is refused.)
const SIGNATURES = {
  jpg: (b) => starts(b, [0xff, 0xd8, 0xff]),
  jpeg: (b) => starts(b, [0xff, 0xd8, 0xff]),
  png: (b) => starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  gif: (b) => starts(b, ascii('GIF87a')) || starts(b, ascii('GIF89a')),
  webp: (b) => starts(b, ascii('RIFF')) && starts(b, ascii('WEBP'), 8),
  pdf: (b) => starts(b, ascii('%PDF-')),
  doc: (b) => starts(b, OLE),
  xls: (b) => starts(b, OLE),
  docx: (b) => starts(b, ZIP),
  xlsx: (b) => starts(b, ZIP),
  zip: (b) => starts(b, ZIP),
  txt: (b) => !b.subarray(0, 8192).includes(0),
}
const isProgram = (b) => starts(b, ascii('MZ')) || starts(b, [0x7f, 0x45, 0x4c, 0x46]) || starts(b, [0xcf, 0xfa, 0xed, 0xfe])

export const extensionOf = (name) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// Busboy reads file names as Latin-1; names written in UTF-8 (accents, other scripts) are
// turned back into the right characters.
function fixName(name) {
  const decoded = Buffer.from(name, 'latin1').toString('utf8')
  return decoded.includes('�') ? name : decoded
}

// Multer storage that keeps the file in memory and stops counting once it is too large,
// so the error can name the file (DEF-10: 413 with a message, never 500).
function limitedMemory(rules) {
  return {
    _handleFile(req, file, callback) {
      const name = fixName(file.originalname)
      const chunks = []
      let size = 0
      let tooBig = false
      file.stream.on('data', (chunk) => {
        if (tooBig) return
        size += chunk.length
        if (size > rules.maxBytes) {
          tooBig = true
          chunks.length = 0
        } else chunks.push(chunk)
      })
      file.stream.on('error', callback)
      file.stream.on('end', () => {
        if (tooBig) return callback(new AppError(413, 'FILE_TOO_LARGE', `"${name}" was refused: it is larger than ${rules.maxLabel}.`))
        callback(null, { buffer: Buffer.concat(chunks), size, originalname: name })
      })
    },
    _removeFile(req, file, callback) {
      delete file.buffer
      callback(null)
    },
  }
}

// Middleware for a multipart form with up to maxCount files in `field`. A file a little over the
// limit is read to the end, so the answer can name it; a file twice the limit stops the upload.
// The text fields of the form get the same operator check as JSON bodies.
export function receiveFiles(field, rules, maxCount) {
  const upload = multer({
    storage: limitedMemory(rules),
    limits: { files: maxCount, fileSize: rules.maxBytes * 2, fields: 30, fieldSize: 64 * 1024, parts: maxCount + 31 },
  }).array(field, maxCount + 1)
  return [
    upload,
    (req, res, next) => {
      assertNoOperators(req.body)
      next()
    },
  ]
}

// Checks one received file; returns { name, extension, mimeType }.
export function inspectFile(file, rules, { picture = false } = {}) {
  const name = file.originalname
  const extension = extensionOf(name)
  if (!rules.extensions.includes(extension)) {
    throw new AppError(400, 'FILE_REFUSED', `"${name}" was refused: this file type is not allowed. Allowed types: ${rules.extensions.join(', ')}.`)
  }
  if (file.size > rules.maxBytes) throw new AppError(413, 'FILE_TOO_LARGE', `"${name}" was refused: it is larger than ${rules.maxLabel}.`)
  if (file.size === 0) throw new AppError(400, 'FILE_REFUSED', `"${name}" was refused: the file is empty.`)
  if (isProgram(file.buffer) || !SIGNATURES[extension](file.buffer)) {
    throw new AppError(400, 'FILE_REFUSED', picture ? `"${name}" was refused: it is not a valid picture.` : `"${name}" was refused: its content does not match its type.`)
  }
  return { name, extension, mimeType: MIME[extension] }
}

// Writes the checked files to disk and records them. `link` says what they belong to:
// { kind, uploadedBy, ticketNumber?, conversation?, reportNumber? }.
export async function storeFiles(files, rules, link, { picture = false, session } = {}) {
  const checked = files.map((file) => ({ file, ...inspectFile(file, rules, { picture }) }))
  await fs.mkdir(config.uploadDir, { recursive: true })
  const written = []
  try {
    const docs = []
    for (const { file, name, mimeType } of checked) {
      const storedName = crypto.randomBytes(20).toString('hex')
      await fs.writeFile(path.join(config.uploadDir, storedName), file.buffer, { flag: 'wx' })
      written.push(storedName)
      docs.push({ originalName: name.slice(0, 255), storedName, size: file.size, mimeType, ...link })
    }
    return docs.length ? await StoredFile.create(docs, { session, ordered: true }) : []
  } catch (error) {
    await Promise.all(written.map((name) => fs.rm(path.join(config.uploadDir, name), { force: true })))
    throw error
  }
}

export async function removeFiles(ids, { session } = {}) {
  if (!ids?.length) return
  const docs = await StoredFile.find({ _id: { $in: ids } }).session(session ?? null).lean()
  await StoredFile.deleteMany({ _id: { $in: ids } }).session(session ?? null)
  await Promise.all(
    docs.map((doc) => fs.rm(path.join(config.uploadDir, doc.storedName), { force: true }).catch((error) => logger.warn('File not removed', { reason: error.message }))),
  )
}

export const fileUrl = (id) => (id ? `/api/files/${id}` : null)
export const fileView = (doc) => ({ id: String(doc._id), name: doc.originalName, size: doc.size, type: doc.mimeType.split(';')[0], url: fileUrl(doc._id) })

// [ids] -> [views], in the same order (missing files are left out).
export async function fileViews(ids) {
  if (!ids?.length) return []
  const docs = await StoredFile.find({ _id: { $in: ids } }).lean()
  const byId = new Map(docs.map((doc) => [String(doc._id), doc]))
  return ids.map((id) => byId.get(String(id))).filter(Boolean).map(fileView)
}

export const filePath = (doc) => path.join(config.uploadDir, doc.storedName)
