// Knowledge Base (REQ-7.1 to 7.3). End-Users, Technicians and Admins read published articles;
// the Manager has no Knowledge Base (SRS). Only the Admin writes, publishes and deletes (C5).
import { cleanText } from '../lib/clean.js'
import { assertValid, notFound } from '../lib/errors.js'
import { compact, escapeRegExp, maxLength, required, text, UNASSIGNED, OPEN_WORK } from '../lib/validation.js'
import { Category, Ticket } from '../models/tickets.js'
import { Article } from '../models/system.js'
import { audit } from './audit.js'

const iso = (date) => (date ? new Date(date).toISOString() : null)
const isObjectId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)

async function categoryNames() {
  const categories = await Category.find().select('key name').lean()
  return new Map(categories.map((c) => [c.key, c.name]))
}

const readerSummary = (a, names) => ({ id: String(a._id), title: a.title, category: names.get(a.category) ?? '', summary: a.summary, views: a.views, updatedAt: iso(a.updatedAt) })

async function findPublished(id) {
  const article = isObjectId(id) ? await Article.findOne({ _id: id, published: true }) : null
  if (!article) throw notFound('ARTICLE_NOT_FOUND', 'This article was not found.')
  return article
}

// filters: { search }. Most read first.
export async function listPublished(query) {
  const search = text(query.search, { field: 'search' }).slice(0, 100)
  const names = await categoryNames()
  const filter = { published: true }
  if (search) {
    const pattern = new RegExp(escapeRegExp(search), 'i')
    const keys = [...names].filter(([, name]) => pattern.test(name)).map(([key]) => key)
    filter.$or = [{ title: pattern }, { summary: pattern }, { body: pattern }, { category: { $in: keys } }]
  }
  const articles = await Article.find(filter).sort({ views: -1, createdAt: 1 }).lean()
  return articles.map((a) => readerSummary(a, names))
}

export async function getPublished(id) {
  const article = await findPublished(id)
  return { ...readerSummary(article, await categoryNames()), body: article.body }
}

// Counts one view and returns the new total.
export async function recordView(id) {
  const article = isObjectId(id) ? await Article.findOneAndUpdate({ _id: id, published: true }, { $inc: { views: 1 } }, { returnDocument: 'after' }) : null
  if (!article) throw notFound('ARTICLE_NOT_FOUND', 'This article was not found.')
  return { views: article.views }
}

// Articles about the categories of the customer's open requests come first.
export async function listSuggested(user, query) {
  const limit = Math.min(10, Math.max(1, Number.parseInt(text(query.limit, { field: 'limit' }) || '3', 10) || 3))
  const open = new Set(await Ticket.distinct('category', { owner: user._id, 'deleted.at': null, status: { $in: [...UNASSIGNED, ...OPEN_WORK] } }))
  const [articles, names] = await Promise.all([Article.find({ published: true }).sort({ views: -1, createdAt: 1 }).lean(), categoryNames()])
  return articles
    .sort((a, b) => open.has(b.category) - open.has(a.category) || b.views - a.views)
    .slice(0, limit)
    .map((a) => readerSummary(a, names))
}

// --- Admin ------------------------------------------------------------------------------
const adminView = (a, names) => ({
  id: String(a._id),
  title: a.title,
  categoryId: a.category,
  category: names.get(a.category) ?? '',
  tags: [...a.tags],
  summary: a.summary,
  body: a.body,
  status: a.published ? 'Published' : 'Draft',
  views: a.views,
  authorName: a.authorName,
  createdAt: iso(a.createdAt),
  updatedAt: iso(a.updatedAt),
})

async function findArticle(id) {
  const article = isObjectId(id) ? await Article.findById(id) : null
  if (!article) throw notFound('ARTICLE_NOT_FOUND', 'This article was not found.')
  return article
}

// filters: { status: Draft|Published, search }
export async function listAll(query) {
  const status = text(query.status, { field: 'status' })
  const search = text(query.search, { field: 'search' }).toLowerCase()
  const filter = {}
  if (status === 'Draft') filter.published = false
  if (status === 'Published') filter.published = true
  const [articles, names] = await Promise.all([Article.find(filter).sort({ updatedAt: -1 }).lean(), categoryNames()])
  return articles.map((a) => adminView(a, names)).filter((a) => !search || `${a.title} ${a.tags.join(' ')} ${a.category}`.toLowerCase().includes(search))
}

export const getForEdit = async (id) => adminView(await findArticle(id), await categoryNames())

async function readArticle(body) {
  if (body.tags !== undefined && !Array.isArray(body.tags)) body.tags = []
  const data = {
    title: cleanText(text(body.title, { field: 'title' })),
    category: text(body.categoryId, { field: 'categoryId' }),
    tags: [...new Set((body.tags ?? []).map((t) => cleanText(text(t, { field: 'tags' })).toLowerCase()).filter(Boolean))].slice(0, 20),
    summary: cleanText(text(body.summary, { field: 'summary' })),
    // The text keeps its line breaks; HTML is removed like everywhere else.
    body: cleanText(text(body.body, { field: 'body' })),
  }
  assertValid(
    compact({
      title: required(data.title, 'Title') || maxLength(data.title, 200, 'Title'),
      categoryId: data.category && (await Category.exists({ key: data.category })) ? '' : 'Choose a category.',
      tags: data.tags.some((t) => t.length > 40) ? 'Each tag must be 40 characters or fewer.' : '',
      summary: maxLength(data.summary, 500, 'Summary'),
      body: required(data.body, 'Text') || maxLength(data.body, 50000, 'Text'),
    }),
  )
  return data
}

// publish: true publishes the article, false keeps it as a draft (REQ-7.2).
export async function saveArticle(admin, id, body) {
  const data = await readArticle(body)
  const publish = body.publish === true
  let article
  if (id) {
    article = await findArticle(id)
    Object.assign(article, data, { published: publish })
    await article.save()
  } else {
    article = await Article.create({ ...data, published: publish, author: admin._id, authorName: admin.fullName })
  }
  await audit(admin, 'Knowledge Base', publish ? 'Article published' : 'Article saved as draft', article.title)
  return adminView(article, await categoryNames())
}

export async function setPublished(admin, id, published) {
  const article = await findArticle(id)
  article.published = published
  await article.save()
  await audit(admin, 'Knowledge Base', published ? 'Article published' : 'Article unpublished', article.title)
  return adminView(article, await categoryNames())
}

export async function deleteArticle(admin, id) {
  const article = await findArticle(id)
  await article.deleteOne()
  await audit(admin, 'Knowledge Base', 'Article deleted', article.title)
  return { ok: true }
}
