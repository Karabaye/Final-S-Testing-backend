// Chat, presence, notifications and menu counters (REQ-6.1 to 6.4).
// Plan tests: FT-6.1-01..02, FT-6.2-01, FT-6.3-01, FT-6.4-01, IT-05, IT-06.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { io as connect } from 'socket.io-client'
import { APP_URL, createUser, PNG, seedCategories, signedIn, signIn, startTestServer, stopTestServer } from '../helpers.js'

let ctx
before(async () => {
  ctx = await startTestServer()
  await seedCategories()
})
after(stopTestServer)

const live = async (client) => {
  const socket = connect(ctx.base, { transports: ['websocket'], extraHeaders: { Cookie: client.cookieHeader(), Origin: APP_URL }, reconnection: false })
  await new Promise((resolve, reject) => {
    socket.on('connect', resolve)
    socket.on('connect_error', reject)
  })
  return socket
}
const nextEvent = (socket, event, match = () => true, ms = 5000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), ms)
    const handler = (payload) => {
      if (!match(payload)) return
      clearTimeout(timer)
      socket.off(event, handler)
      resolve(payload)
    }
    socket.on(event, handler)
  })
const join = (socket, conversation) => new Promise((resolve) => socket.emit('chat:join', conversation, resolve))

async function ticketScene() {
  await ctx.models.User.updateMany({ role: 'Technician' }, { status: 'Deactivated' })
  const technicianUser = await createUser({ role: 'Technician', skills: ['General IT'] })
  const customer = await signedIn()
  const created = await customer.client.upload('POST', '/api/my/tickets', { categoryId: 'general-support', subject: 'Mouse broken', description: 'It does not click', urgency: 'Low' })
  const technician = { user: technicianUser, client: await signIn(technicianUser) }
  return { customer, technician, number: created.data.ticketNumber }
}

describe('Ticket chat (FT-6.1, FT-6.2, IT-06)', () => {
  test('messages with files reach only the people of the ticket, shaped for each of them', async () => {
    const { customer, technician, number } = await ticketScene()
    const outsider = await signedIn()
    const outsiderSocket = await live(outsider.client)
    assert.deepEqual(await join(outsiderSocket, `ticket:${number}`), { ok: false, code: 'FORBIDDEN' })
    assert.equal((await outsider.client.get(`/api/tickets/${number}/messages`)).status, 404)

    const techSocket = await live(technician.client)
    assert.deepEqual(await join(techSocket, `ticket:${number}`), { ok: true })
    const received = nextEvent(techSocket, 'chat:message')
    const sent = await customer.client.upload('POST', `/api/tickets/${number}/messages`, { text: 'See the <b>photo</b>' }, [{ field: 'files', name: 'mouse.png', content: PNG, type: 'image/png' }])
    assert.equal(sent.status, 201)
    assert.equal(sent.data.isMine, true)
    assert.equal(sent.data.text, 'See the photo')
    const event = await received
    assert.equal(event.conversation, `ticket:${number}`)
    assert.equal(event.message.isMine, false)
    assert.equal(event.message.canDelete, false)
    assert.equal(event.message.files[0].name, 'mouse.png')
    const file = await technician.client.get(event.message.files[0].url)
    assert.equal(file.status, 200)
    assert.equal((await outsider.client.get(event.message.files[0].url)).status, 404)
    // The technician has the chat open: no notification (IT-05 rule "only when not viewing").
    assert.ok(!(await ctx.models.Notification.exists({ user: technician.user._id, type: 'message' })))
    techSocket.close()
    outsiderSocket.close()
  })

  test('a person who does not have the chat open is notified; the unread count and seen markers follow', async () => {
    const { customer, technician, number } = await ticketScene()
    await customer.client.post(`/api/tickets/${number}/messages`, { text: 'Hello?' })
    assert.ok(await ctx.models.Notification.exists({ user: technician.user._id, type: 'message', ticketNumber: number }))
    const counts = await technician.client.get('/api/menu-counts')
    assert.equal(counts.data.messages, 1)
    assert.equal(counts.data.newAssignments, 1)
    const inbox = await technician.client.get('/api/conversations')
    const conversation = inbox.data.find((c) => c.id === `ticket:${number}`)
    assert.equal(conversation.unread, 1)
    assert.equal(conversation.peer.name, customer.user.fullName)
    assert.equal(conversation.peer.role, 'Customer')
    await technician.client.post(`/api/conversations/${encodeURIComponent(`ticket:${number}`)}/read`)
    assert.equal((await technician.client.get('/api/menu-counts')).data.messages, 0)
    const mine = await customer.client.get(`/api/conversations/${encodeURIComponent(`ticket:${number}`)}/messages`)
    assert.equal(mine.data[0].seen, true)
  })

  test('senders delete their own messages; Managers delete any; others cannot', async () => {
    const { customer, technician, number } = await ticketScene()
    const message = (await customer.client.post(`/api/tickets/${number}/messages`, { text: 'Delete me' })).data
    const refused = await technician.client.delete(`/api/tickets/${number}/messages/${message.id}`)
    assert.equal(refused.status, 403)
    const { client: manager } = await signedIn({ role: 'Manager' })
    const removed = await manager.delete(`/api/tickets/${number}/messages/${message.id}`)
    assert.equal(removed.status, 200)
    assert.equal((await customer.client.get(`/api/tickets/${number}/messages`)).data.length, 0)
  })

  test('typing and online indicators reach the others in the chat (FT-6.2-01)', async () => {
    const { customer, technician, number } = await ticketScene()
    const customerSocket = await live(customer.client)
    const presence = nextEvent(customerSocket, 'chat:presence', (p) => p.people.some((person) => person.id === String(technician.user._id) && person.typing))
    await join(customerSocket, `ticket:${number}`)
    const techSocket = await live(technician.client)
    await join(techSocket, `ticket:${number}`)
    await technician.client.post(`/api/tickets/${number}/typing`)
    const event = await presence
    const person = event.people.find((p) => p.id === String(technician.user._id))
    assert.equal(person.online, true)
    assert.equal(person.typing, true)
    customerSocket.close()
    techSocket.close()
  })
})

describe('Team and direct chats (C8)', () => {
  test('a technician and a manager talk in their team chat; nobody else can read it', async () => {
    const technician = await signedIn({ role: 'Technician' })
    const manager = await signedIn({ role: 'Manager' })
    const id = `team:${technician.user._id}:${manager.user._id}`
    const inbox = await technician.client.get('/api/conversations')
    assert.ok(inbox.data.some((c) => c.id === id && c.kind === 'team'))
    const sent = await manager.client.post(`/api/conversations/${encodeURIComponent(id)}/messages`, { text: 'Please check TK-1' })
    assert.equal(sent.status, 201)
    const messages = await technician.client.get(`/api/conversations/${encodeURIComponent(id)}/messages`)
    assert.equal(messages.data[0].text, 'Please check TK-1')
    assert.equal(messages.data[0].senderRole, 'Manager')
    const other = await signedIn({ role: 'Technician' })
    assert.equal((await other.client.get(`/api/conversations/${encodeURIComponent(id)}/messages`)).status, 404)
    const forged = `team:${manager.user._id}:${technician.user._id}`
    assert.equal((await technician.client.get(`/api/conversations/${encodeURIComponent(forged)}/messages`)).status, 404)
  })
})

describe('Notifications (FT-6.3-01)', () => {
  test('list, read one, read all, delete; live count', async () => {
    const { user, client } = await signedIn()
    const socket = await live(client)
    const counted = nextEvent(socket, 'notification:new')
    const { notifyUser } = await import('../../src/services/notifications.js')
    await notifyUser(user._id, 'ticket', 'Hello', 'First')
    const event = await counted
    assert.equal(event.count, 1)
    assert.equal(event.notification.title, 'Hello')
    await notifyUser(user._id, 'ticket', 'Again', 'Second')
    const list = await client.get('/api/notifications')
    assert.equal(list.data.length, 2)
    assert.equal((await client.get('/api/notifications/unread-count')).data.count, 2)
    await client.post(`/api/notifications/${list.data[0].id}/read`)
    assert.equal((await client.get('/api/notifications/unread-count')).data.count, 1)
    await client.post('/api/notifications/read-all')
    assert.equal((await client.get('/api/notifications/unread-count')).data.count, 0)
    assert.equal((await client.delete(`/api/notifications/${list.data[1].id}`)).status, 200)
    const other = await signedIn()
    assert.equal((await other.client.delete(`/api/notifications/${list.data[0].id}`)).status, 404)
    socket.close()
  })
})
