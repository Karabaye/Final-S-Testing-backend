// Sign-in, codes, sessions and passwords (REQ-1.5, 1.6, 11.4).
// Plan tests: FT-1.5-01..03, FT-1.6-01..04, FT-11.4-01, FT-11.4-03, IT-01, IT-02, IT-03, UT-20, UT-21, DEF-03.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { Client, createUser, lastEmail, signIn, startTestServer, stopTestServer, STRONG_PASSWORD } from '../helpers.js'
import jwt from 'jsonwebtoken'
import { config } from '../../src/config/env.js'

let ctx
before(async () => {
  ctx = await startTestServer()
})
after(stopTestServer)

describe('Sign-in with password and emailed code (FT-1.5-01, IT-01, IT-02)', () => {
  test('a correct password sends a 6-digit code by email and the code signs in', async () => {
    const user = await createUser({ role: 'Technician' })
    const client = new Client(ctx.base)
    const login = await client.post('/api/auth/login', { email: user.email.toUpperCase(), password: STRONG_PASSWORD })
    assert.equal(login.status, 200)
    assert.match(login.data.sessionId, /^[\w-]{20,}$/)
    assert.equal(login.data.expiresInSeconds, 600)
    assert.equal(login.data.resendInSeconds, 60)
    assert.match(login.data.maskedEmail, /^\w\*\*\*@example\.com$/)
    const email = lastEmail(user.email, 'signInCode')
    assert.ok(email, 'the code email was sent')
    assert.match(email.data.code, /^\d{6}$/)
    const delivery = await ctx.models.EmailDelivery.findOne({ to: user.email, template: 'signInCode' })
    assert.equal(delivery.status, 'sent') // IT-02: every delivery is recorded
    assert.ok(!client.cookies.size, 'no session before the code')

    const verified = await client.post('/api/auth/verify-code', { sessionId: login.data.sessionId, code: email.data.code })
    assert.equal(verified.status, 200)
    assert.equal(verified.data.user.email, user.email)
    assert.equal(verified.data.user.role, 'Technician')
    assert.equal(verified.data.user.passwordHash, undefined)
    assert.ok(client.cookies.has('its_at') && client.cookies.has('its_rt'))
    const session = await client.get('/api/auth/session')
    assert.equal(session.data.user.id, String(user._id))
  })

  test('cookies are httpOnly and SameSite=Strict; the refresh cookie is only sent to /api/auth', async () => {
    const user = await createUser()
    const client = new Client(ctx.base)
    const login = await client.post('/api/auth/login', { email: user.email, password: STRONG_PASSWORD })
    const response = await fetch(`${ctx.base}/api/auth/verify-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', Origin: 'http://localhost:5173' },
      body: JSON.stringify({ sessionId: login.data.sessionId, code: lastEmail(user.email, 'signInCode').data.code }),
    })
    const cookies = response.headers.getSetCookie()
    const access = cookies.find((c) => c.startsWith('its_at='))
    const refresh = cookies.find((c) => c.startsWith('its_rt='))
    assert.match(access, /HttpOnly/i)
    assert.match(access, /SameSite=Strict/i)
    assert.match(refresh, /Path=\/api\/auth/i)
    assert.match(refresh, /HttpOnly/i)
  })

  test('the same answer for an unknown email and a wrong password (FT-1.5-02)', async () => {
    const user = await createUser()
    const client = new Client(ctx.base)
    const wrong = await client.post('/api/auth/login', { email: user.email, password: 'Wrong#Pass1' })
    const unknown = await client.post('/api/auth/login', { email: 'nobody.here@example.com', password: 'Wrong#Pass1' })
    assert.equal(wrong.status, 401)
    assert.deepEqual(wrong.data, unknown.data)
    assert.equal(wrong.data.code, 'INVALID_CREDENTIALS')
  })

  test('a suspended or deactivated account cannot sign in (REQ-1.4)', async () => {
    for (const status of ['Suspended', 'Deactivated']) {
      const user = await createUser({ status })
      const result = await new Client(ctx.base).post('/api/auth/login', { email: user.email, password: STRONG_PASSWORD })
      assert.equal(result.status, 403)
      assert.equal(result.data.code, 'ACCOUNT_INACTIVE')
    }
  })

  test('an object instead of a text is refused, never used in a query (FT-11.4-02)', async () => {
    const result = await new Client(ctx.base).post('/api/auth/login', { email: { $gt: '' }, password: { $gt: '' } })
    assert.equal(result.status, 400)
    assert.equal(result.data.code, 'INVALID_INPUT')
  })
})

describe('Sign-in codes (FT-1.5-03, UT-17, UT-20, UT-21)', () => {
  const start = async () => {
    const user = await createUser()
    const client = new Client(ctx.base)
    const login = await client.post('/api/auth/login', { email: user.email, password: STRONG_PASSWORD })
    return { user, client, sessionId: login.data.sessionId, code: lastEmail(user.email, 'signInCode').data.code }
  }
  const wrongCode = (code) => String((Number(code) % 900000) + 100001).padStart(6, '0')

  test('a wrong code says how many tries are left; the fifth wrong code ends the sign-in', async () => {
    const { client, sessionId, code } = await start()
    for (let i = 1; i <= 4; i += 1) {
      const result = await client.post('/api/auth/verify-code', { sessionId, code: wrongCode(code) })
      assert.equal(result.status, 400)
      assert.equal(result.data.code, 'CODE_WRONG')
      assert.match(result.data.message, new RegExp(`${5 - i} (try|tries) left`))
    }
    const fifth = await client.post('/api/auth/verify-code', { sessionId, code: wrongCode(code) })
    assert.equal(fifth.status, 401)
    assert.equal(fifth.data.code, 'SESSION_ENDED')
    const late = await client.post('/api/auth/verify-code', { sessionId, code })
    assert.equal(late.data.code, 'SESSION_ENDED', 'the right code no longer works')
  })

  test('a code works only once (UT-21)', async () => {
    const { sessionId, code } = await start()
    const first = await new Client(ctx.base).post('/api/auth/verify-code', { sessionId, code })
    const second = await new Client(ctx.base).post('/api/auth/verify-code', { sessionId, code })
    assert.equal(first.status, 200)
    assert.equal(second.status, 401)
  })

  test('an expired code is refused (10 minutes)', async () => {
    const { sessionId, code } = await start()
    await ctx.models.LoginChallenge.updateOne({ publicId: sessionId }, { expiresAt: new Date(Date.now() - 1000) })
    const result = await new Client(ctx.base).post('/api/auth/verify-code', { sessionId, code })
    assert.equal(result.status, 400)
    assert.equal(result.data.code, 'CODE_EXPIRED')
  })

  test('a new code only after 60 seconds; then the old code stops working', async () => {
    const { user, client, sessionId, code } = await start()
    const early = await client.post('/api/auth/resend-code', { sessionId })
    assert.equal(early.status, 429)
    assert.equal(early.data.code, 'TOO_SOON')
    await ctx.models.LoginChallenge.updateOne({ publicId: sessionId }, { resendAt: new Date(Date.now() - 1000) })
    const resent = await client.post('/api/auth/resend-code', { sessionId })
    assert.equal(resent.status, 200)
    const newCode = lastEmail(user.email, 'signInCode').data.code
    if (newCode !== code) {
      const old = await client.post('/api/auth/verify-code', { sessionId, code })
      assert.equal(old.data.code, 'CODE_WRONG')
    }
    const ok = await client.post('/api/auth/verify-code', { sessionId, code: newCode })
    assert.equal(ok.status, 200)
  })

  test('the code is stored only as a hash', async () => {
    const { sessionId, code } = await start()
    const stored = await ctx.models.LoginChallenge.findOne({ publicId: sessionId }).lean()
    assert.ok(!JSON.stringify(stored).includes(`"${code}"`))
    assert.match(stored.codeHash, /^[a-f0-9]{64}$/)
  })
})

describe('Limits on failed sign-ins (FT-11.4-01)', () => {
  test('the 11th failed sign-in within 15 minutes is refused with 429', async () => {
    const user = await createUser()
    const client = new Client(ctx.base)
    for (let i = 0; i < 10; i += 1) {
      const result = await client.post('/api/auth/login', { email: user.email, password: `Wrong#Pass${i}` })
      assert.equal(result.status, 401, `attempt ${i + 1}`)
    }
    const eleventh = await client.post('/api/auth/login', { email: user.email, password: STRONG_PASSWORD })
    assert.equal(eleventh.status, 429)
    assert.equal(eleventh.data.code, 'TOO_MANY_ATTEMPTS')
    assert.ok(Number(eleventh.headers.get('retry-after')) > 0)
    ctx.auth.failedByEmail.clear()
    ctx.auth.failedByIp.clear()
  })
})

describe('Sessions (FT-11.4-03, IT-03)', () => {
  test('an expired access token is renewed with the refresh token, which is replaced', async () => {
    const user = await createUser()
    const client = await signIn(user)
    const oldRefresh = client.cookies.get('its_rt')
    client.cookies.delete('its_at')
    const expired = await client.get('/api/auth/session')
    assert.equal(expired.status, 401)
    assert.equal(expired.data.code, 'TOKEN_EXPIRED')
    const renewed = await client.post('/api/auth/refresh')
    assert.equal(renewed.status, 200)
    assert.notEqual(client.cookies.get('its_rt'), oldRefresh)
    const session = await client.get('/api/auth/session')
    assert.equal(session.data.user.email, user.email)
  })

  // BUG-02 (system test): the browser deleted the access cookie when the token expired, so a
  // page call after 15 minutes looked "not signed in" and sent the user back to sign in.
  test('the access cookie outlives its token: a page call after expiry answers TOKEN_EXPIRED, so the website renews', async () => {
    const user = await createUser()
    const client = await signIn(user)
    const response = await fetch(`${ctx.base}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch', Origin: 'http://localhost:5173', Cookie: `its_rt=${client.cookies.get('its_rt')}` },
    })
    const cookies = response.headers.getSetCookie()
    const cookie = (name) => cookies.find((c) => c.startsWith(`${name}=`))
    const maxAge = (name) => Number(/Max-Age=(\d+)/i.exec(cookie(name))[1])
    assert.equal(maxAge('its_at'), maxAge('its_rt'))
    const claims = jwt.decode(/^its_at=([^;]+)/.exec(cookie('its_at'))[1])
    const expired = new Client(ctx.base)
    expired.cookies.set('its_at', jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }, config.jwtSecret))
    const page = await expired.get('/api/profile')
    assert.equal(page.status, 401)
    assert.equal(page.data.code, 'TOKEN_EXPIRED')
  })

  test('a stolen (already used) refresh token ends every session of that browser', async () => {
    const user = await createUser()
    const client = await signIn(user)
    const stolen = client.cookies.get('its_rt')
    await client.post('/api/auth/refresh')
    await ctx.models.RefreshSession.updateMany({ user: user._id, replacedAt: { $ne: null } }, { replacedAt: new Date(Date.now() - 60_000) })
    const thief = new Client(ctx.base)
    thief.cookies.set('its_rt', stolen)
    const attempt = await thief.post('/api/auth/refresh')
    assert.equal(attempt.status, 401)
    client.cookies.delete('its_at')
    const owner = await client.post('/api/auth/refresh')
    assert.equal(owner.status, 401, 'the whole family was revoked')
  })

  test('sign out ends the session', async () => {
    const client = await signIn(await createUser())
    const out = await client.post('/api/auth/logout')
    assert.equal(out.status, 200)
    const session = await client.get('/api/auth/session')
    assert.equal(session.data.user, null)
    const profile = await client.get('/api/profile')
    assert.equal(profile.status, 401)
    assert.equal(profile.data.code, 'NOT_SIGNED_IN')
  })

  test('a suspended account loses access at once', async () => {
    const user = await createUser()
    const client = await signIn(user)
    await ctx.models.User.updateOne({ _id: user._id }, { status: 'Suspended' })
    const profile = await client.get('/api/profile')
    assert.equal(profile.status, 401)
  })

  test('changes need the website origin and header (CSRF)', async () => {
    const client = await signIn(await createUser())
    const foreign = await client.request('PATCH', '/api/profile', { body: { fullName: 'X', phone: '0781234567' }, origin: 'https://evil.example' })
    assert.equal(foreign.status, 403)
    assert.equal(foreign.data.code, 'FORBIDDEN_ORIGIN')
    const noHeader = await client.request('PATCH', '/api/profile', { body: { fullName: 'X', phone: '0781234567' }, headers: { 'X-Requested-With': null } })
    assert.equal(noHeader.status, 403)
  })
})

describe('Passwords (FT-1.6-01..04, UT-37, DEF-03)', () => {
  test('forgot password: same answer for every email; the link works once, for 30 minutes', async () => {
    const user = await createUser()
    const client = new Client(ctx.base)
    const known = await client.post('/api/auth/forgot-password', { email: user.email })
    const unknown = await client.post('/api/auth/forgot-password', { email: 'nobody.here@example.com' })
    assert.equal(known.status, 200)
    assert.equal(unknown.status, 200)
    assert.equal(known.data.ok, true)
    const mail = lastEmail(user.email, 'passwordReset')
    // The token is in the fragment (#token=...): browsers never send it to a server or in a Referer.
    const link = new URL(mail.data.url)
    assert.equal(link.pathname, '/reset-password')
    assert.equal(link.search, '')
    const token = new URLSearchParams(link.hash.slice(1)).get('token')
    const weak = await client.post('/api/auth/reset-password', { token, newPassword: 'weakpass' })
    assert.equal(weak.data.code, 'WEAK_PASSWORD')
    const reset = await client.post('/api/auth/reset-password', { token, newPassword: 'Another#Pass2' })
    assert.equal(reset.status, 200)
    assert.equal(reset.data.email, user.email, 'the answer names the account whose password changed (BUG-04)')
    const again = await client.post('/api/auth/reset-password', { token, newPassword: 'Third#Pass3' })
    assert.equal(again.data.code, 'INVALID_TOKEN')
    await signIn(user, 'Another#Pass2')
  })

  test('a reset link older than 30 minutes is refused', async () => {
    const user = await createUser()
    await new Client(ctx.base).post('/api/auth/forgot-password', { email: user.email })
    const token = new URLSearchParams(new URL(lastEmail(user.email, 'passwordReset').data.url).hash.slice(1)).get('token')
    await ctx.models.PasswordReset.updateMany({ user: user._id }, { expiresAt: new Date(Date.now() - 1000) })
    const result = await new Client(ctx.base).post('/api/auth/reset-password', { token, newPassword: 'Another#Pass2' })
    assert.equal(result.data.code, 'INVALID_TOKEN')
  })

  test('a temporary password allows only the password change (DEF-03, FT-1.6-02)', async () => {
    const user = await createUser({ mustChangePassword: true })
    const client = await signIn(user)
    const blocked = await client.get('/api/profile')
    assert.equal(blocked.status, 403)
    assert.equal(blocked.data.code, 'PASSWORD_CHANGE_REQUIRED')
    const session = await client.get('/api/auth/session')
    assert.equal(session.data.user.mustChangePassword, true)
    const same = await client.post('/api/auth/change-temporary-password', { newPassword: STRONG_PASSWORD })
    assert.equal(same.data.code, 'SAME_PASSWORD')
    const changed = await client.post('/api/auth/change-temporary-password', { newPassword: 'Brand#New9' })
    assert.equal(changed.status, 200)
    assert.equal(changed.data.user.mustChangePassword, false)
    const open = await client.get('/api/profile')
    assert.equal(open.status, 200)
  })

  test('changing the password needs the current one and a strong new one (UT-37)', async () => {
    const user = await createUser()
    const client = await signIn(user)
    const wrong = await client.post('/api/profile/password', { currentPassword: 'Nope#1234', newPassword: 'Brand#New9' })
    assert.equal(wrong.data.code, 'WRONG_PASSWORD')
    for (const weak of ['Short#1', 'alllower#1', 'ALLUPPER#1', 'NoDigits#x', 'NoSpecial1x']) {
      const result = await client.post('/api/profile/password', { currentPassword: STRONG_PASSWORD, newPassword: weak })
      assert.equal(result.data.code, 'WEAK_PASSWORD', weak)
    }
    const ok = await client.post('/api/profile/password', { currentPassword: STRONG_PASSWORD, newPassword: 'Brand#New9' })
    assert.equal(ok.status, 200)
  })
})
