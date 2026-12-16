// The keyword engine (REQ-3.2; UT-23 to UT-26). It reads the subject and the description and
// gives: a category label, a priority, an urgency score, the estimated hours, a confidence,
// a checklist, suggested replies and related articles. On a tie, the group listed first wins.
export const ENGINE_NAME = 'Keyword engine'

export const GROUPS = [
  { label: 'Network', skill: 'Networking', hours: 4, words: ['wi-fi', 'wifi', 'network', 'internet', 'vpn', 'router', 'switch', 'connect'],
    checklist: ['Check which devices and rooms are affected', 'Restart the router or switch', 'Check the cables and the power', 'Test the connection again with the customer'],
    replies: ['Hello, can you tell me which rooms or devices have no connection?', 'Please restart your router and tell me if the connection comes back.'] },
  { label: 'Printer', skill: 'General IT', hours: 2, words: ['printer', 'print', 'toner', 'scanner'],
    checklist: ['Check that the printer is on and has no error light', 'Check the network address of the printer', 'Reinstall the printer driver', 'Print a test page'],
    replies: ['Hello, which printer model is it, and what does its screen show?', 'Please print a test page now and tell me if it works.'] },
  { label: 'Security', skill: 'Security', hours: 4, words: ['virus', 'hack', 'password', 'phishing', 'security', 'secure'],
    checklist: ['Disconnect the affected computer from the network', 'Change the passwords', 'Scan for viruses', 'Explain to the customer how to stay safe'],
    replies: ['Hello, please do not use this computer until I have checked it.', 'Please change your password now. Never send it to anybody.'] },
  { label: 'Hardware', skill: 'General IT', hours: 3, words: ['laptop', 'computer', 'screen', 'keyboard', 'mouse', 'battery', 'overheat', 'does not start', 'black screen'],
    checklist: ['Ask for the model and when the problem started', 'Check the power, battery and cables', 'Clean the air vents and check the temperature', 'Test with a spare device if needed'],
    replies: ['Hello, which model is the device, and when did the problem start?', 'Please bring the device to us, or tell me when I can come to check it.'] },
  { label: 'Email', skill: 'Digital Business', hours: 3, words: ['email', 'mail', 'outlook', 'inbox'],
    checklist: ['Check the mailbox in the web mail', 'Check the account settings on the device', 'Check the storage space of the mailbox'],
    replies: ['Hello, on which devices do you have the problem with email?', 'Can you send me a screenshot of the error message?'] },
  { label: 'Website', skill: 'Web Development', hours: 8, words: ['website', 'site', 'page', 'contact form', 'domain', 'shop', 'prices'],
    checklist: ['Open the website and reproduce the problem', 'Check the hosting and the domain', 'Make the change on a test copy first', 'Ask the customer to check the result'],
    replies: ['Hello, can you send me the address of the page with the problem?', 'The change is online. Please check the website and tell me if it is correct.'] },
  { label: 'Software', skill: 'Software Setup', hours: 3, words: ['install', 'software', 'licence', 'license', 'antivirus', 'update', 'program'],
    checklist: ['Check the licence and the version', 'Check that the computer meets the requirements', 'Install or update the program', 'Restart and test'],
    replies: ['Hello, on how many computers must the program be installed?', 'The installation is finished. Please restart your computer and try it.'] },
  { label: 'Event', skill: 'Event Support', hours: 6, words: ['event', 'meeting', 'projector', 'microphone', 'conference', 'launch', 'sound'],
    checklist: ['Confirm the date, time and number of people', 'Prepare and test the equipment', 'Arrive one hour early to set up', 'Stay until the end of the event'],
    replies: ['Hello, can you confirm the room and the start time of the event?', 'All the equipment is tested and ready for your event.'] },
]
export const GENERAL = { label: 'General IT', skill: 'General IT', hours: 2, words: [],
  checklist: ['Ask the customer for details and screenshots', 'Reproduce the problem', 'Fix and test with the customer'],
  replies: ['Hello, I am looking at your request. Can you tell me more about the problem?'] }

export const CRITICAL_WORDS = ['urgent', 'down', 'not working', 'everyone', 'all users', 'offline', 'cannot', 'broken', 'overheat', 'failure', 'shutting down']
export const VIP_WORDS = ['ceo', 'director', 'managing director']
export const URGENCY_BONUS = { Low: 0, Medium: 5, High: 15 }

export function priorityOfScore(score, vip = false) {
  if (vip || score >= 75) return 'Critical'
  if (score >= 55) return 'High'
  if (score >= 35) return 'Medium'
  return 'Low'
}

// ticket: { subject, description, urgency, category }; articles: the published articles
// [{ id, category, tags }]. Pure: the same input always gives the same result.
export function analyzeTicket(ticket, { articles = [], now = new Date() } = {}) {
  const text = `${ticket.subject ?? ''} ${ticket.description ?? ''}`.toLowerCase()
  const scored = GROUPS.map((group) => ({ group, hits: group.words.filter((word) => text.includes(word)).length }))
    .filter((item) => item.hits > 0)
    .sort((a, b) => b.hits - a.hits)
  const best = scored[0]
  const group = best?.group ?? GENERAL
  const critical = CRITICAL_WORDS.filter((word) => text.includes(word)).length
  const vip = VIP_WORDS.some((word) => new RegExp(`\\b${word}\\b`).test(text))
  const urgencyScore = Math.min(100, 30 + critical * 15 + (URGENCY_BONUS[ticket.urgency] ?? 0))
  return {
    engine: ENGINE_NAME,
    category: group.label,
    priority: priorityOfScore(urgencyScore, vip),
    urgencyScore,
    estimatedHours: group.hours,
    confidence: best ? Math.min(95, 50 + best.hits * 15) : 50,
    checklist: [...group.checklist],
    suggestedReplies: [...group.replies],
    relatedArticleIds: articles
      .filter((article) => article.category === ticket.category || (article.tags ?? []).some((tag) => group.words.includes(tag)))
      .slice(0, 3)
      .map((article) => String(article.id ?? article._id)),
    classifiedAt: new Date(now),
  }
}

// The skill a group label needs (null for a label this engine does not know).
export const skillOfLabel = (label) => [...GROUPS, GENERAL].find((group) => group.label === label)?.skill ?? null
