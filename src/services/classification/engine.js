// Which classification engine runs (REQ-3.2, UT-27). Only the keyword engine is built
// (SRS 1.4: OpenAI, Gemini and Ollama are out of scope). AI_ENGINE set to anything else
// falls back to the keyword engine, with a warning in the log.
import { config } from '../../config/env.js'
import { logger } from '../../lib/logger.js'
import { Article } from '../../models/system.js'
import { analyzeTicket } from './keywordEngine.js'

const ENGINES = { keyword: analyzeTicket }

let warned = false
export function selectEngine(name = config.aiEngine) {
  if (ENGINES[name]) return ENGINES[name]
  if (!warned) {
    logger.warn('Classification engine not available; the keyword engine is used', { requested: name })
    warned = true
  }
  return ENGINES.keyword
}

// Classifies a ticket with the published articles of the Knowledge Base.
export async function classifyTicket(ticket) {
  const articles = await Article.find({ published: true }).select('category tags').sort({ createdAt: 1 }).lean()
  return selectEngine()(ticket, { articles })
}
