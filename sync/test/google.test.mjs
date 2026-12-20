// Friends added by email, who sign in with Google: the Worker over SQLite
// standing in for D1, with Google's token endpoint stubbed.
//
// The tests run in order: each builds on what the ones before it did.

import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import worker from '../src/worker.js'
import { FakeD1 } from './d1.mjs'

const ADMIN = 'admin_key_for_the_tests_000000'
const env = {
  DB: new FakeD1(), ADMIN_KEY: ADMIN, OPENROUTER_API_KEY: 'sk-or-owner', AI_MODELS: 'm/a',
  GOOGLE_CLIENT_ID: 'client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret',
}
const ctx = { waitUntil() {} }
let googleSays = {}  // the ID token's claims the next code exchange returns
const exchanged = []

before(() => {
  env.DB.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token')
    const form = new URLSearchParams(init.body)
    exchanged.push(Object.fromEntries(form))
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
    return new Response(JSON.stringify({ id_token: `${b64({ alg: 'RS256' })}.${b64(googleSays)}.sig` }), { status: 200 })
  }
})

const call = async (key, method, path, body) => {
  const res = await worker.fetch(new Request(`https://sync.example${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx)
  const text = await res.text()
  let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
const verifier = 'the_app_keeps_this_to_itself_0123456789'
const challenge = createHash('sha256').update(verifier).digest('hex')
const claims = (email, extra = {}) => ({
  iss: 'https://accounts.google.com', aud: env.GOOGLE_CLIENT_ID, email, email_verified: true, ...extra,
})

/** The whole round: begin, Google sends the browser back, collect. */
async function signIn(email, extra) {
  const begun = await call('', 'POST', '/v1/auth/google/begin', { challenge })
  assert.equal(begun.status, 200)
  const state = new URL(begun.body.url).searchParams.get('state')
  googleSays = claims(email, extra)
  const page = await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${state}`)
  const done = await call('', 'POST', '/v1/auth/google/finish', { login: begun.body.login, verifier })
  return { begun, page, done }
}

let friend

test('you add a friend by email; sharing AI is on, $5 a month unless you say', async () => {
  const added = await call(ADMIN, 'POST', '/v1/admin/accounts', { email: ' Friend@Example.com ' })
  assert.equal(added.status, 201)
  friend = added.body.accounts.find((a) => a.email === 'friend@example.com')
  assert.deepEqual([friend.name, friend.ai_allowed, friend.ai_cap_usd, friend.signed_in], ['friend@example.com', true, 5, false])
  assert.equal(added.body.key, undefined)  // they sign in; there's nothing to send them
  assert.equal((await call(ADMIN, 'POST', '/v1/admin/accounts', { email: 'friend@example.com' })).status, 409)
  assert.equal((await call(ADMIN, 'POST', '/v1/admin/accounts', { email: 'not an email' })).status, 400)
})

test('the sign-in link asks Google for an email, and comes back here', async () => {
  const { body } = await call('', 'POST', '/v1/auth/google/begin', { challenge })
  const u = new URL(body.url)
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(u.searchParams.get('redirect_uri'), 'https://sync.example/v1/auth/google/callback')
  assert.equal(u.searchParams.get('scope'), 'openid email')
  // Nobody has come back from Google yet.
  assert.equal((await call('', 'POST', '/v1/auth/google/finish', { login: body.login, verifier })).status, 202)
})

test('signing in as that email gets this Mac a key of its own', async () => {
  const { page, done } = await signIn('friend@example.com')
  assert.match(page.body, /Signed in as friend@example\.com/)
  assert.equal(exchanged.at(-1).redirect_uri, 'https://sync.example/v1/auth/google/callback')
  assert.equal(done.status, 200)
  const me = await call(done.body.key, 'GET', '/v1/me')
  assert.deepEqual([me.body.account, me.body.ai.allowed, me.body.ai.cap_usd], [friend.id, true, 5])
  const listed = (await call(ADMIN, 'GET', '/v1/admin/accounts')).body.accounts.find((a) => a.id === friend.id)
  assert.equal(listed.signed_in, true)
  friend.key = done.body.key
})

test('a second Mac signs in without signing the first one out', async () => {
  const { done } = await signIn('friend@example.com')
  assert.notEqual(done.body.key, friend.key)
  assert.equal((await call(friend.key, 'GET', '/v1/me')).status, 200)
  assert.equal((await call(done.body.key, 'GET', '/v1/me')).status, 200)
})

test('an email not on the list is turned away', async () => {
  const { page, done } = await signIn('stranger@example.com')
  assert.equal(page.status, 403)
  assert.match(page.body, /stranger@example\.com hasn.+t been added/)
  assert.equal(done.status, 403)
})

test('Google has to vouch for the email, for this client', async () => {
  for (const bad of [
    { email_verified: false },
    { aud: 'someone-elses-client' },
    { iss: 'https://evil.example' },
  ]) {
    const res = await signIn('friend@example.com', bad)
    assert.equal(res.page.status, 400)
    // Polling client gets an immediate refusal instead of waiting until timeout.
    assert.equal(res.done.status, 403)
  }
})

test('OAuth state is single-use and concurrent finish calls mint only one key', async () => {
  // 1. Replaying a succeeded callback cannot overwrite the login.
  const begun = await call('', 'POST', '/v1/auth/google/begin', { challenge })
  const state = new URL(begun.body.url).searchParams.get('state')
  googleSays = claims('friend@example.com')
  assert.equal((await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${state}`)).status, 200)
  googleSays = claims('stranger@example.com')
  const replay = await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${state}`)
  assert.equal(replay.status, 400)
  assert.match(replay.body, /expired/)

  // 2. Concurrent finish calls: exactly one succeeds and inserts one key.
  const keysBefore = env.DB.db.prepare('SELECT COUNT(*) AS n FROM keys WHERE account = ?').get(friend.id).n
  const [r1, r2] = await Promise.all([
    call('', 'POST', '/v1/auth/google/finish', { login: begun.body.login, verifier }),
    call('', 'POST', '/v1/auth/google/finish', { login: begun.body.login, verifier }),
  ])
  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 404])
  const keysAfter = env.DB.db.prepare('SELECT COUNT(*) AS n FROM keys WHERE account = ?').get(friend.id).n
  assert.equal(keysAfter, keysBefore + 1)

  // 3. Replaying a cancelled/refused state cannot un-refuse it.
  const cancelled = await call('', 'POST', '/v1/auth/google/begin', { challenge })
  const cState = new URL(cancelled.body.url).searchParams.get('state')
  assert.equal((await call('', 'GET', `/v1/auth/google/callback?error=access_denied&state=${cState}`)).status, 400)
  googleSays = claims('friend@example.com')
  assert.equal((await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${cState}`)).status, 400)
  assert.equal((await call('', 'POST', '/v1/auth/google/finish', { login: cancelled.body.login, verifier })).status, 403)
})

test('someone with only the sign-in link, not the secret, collects nothing', async () => {
  const begun = await call('', 'POST', '/v1/auth/google/begin', { challenge })
  googleSays = claims('friend@example.com')
  const state = new URL(begun.body.url).searchParams.get('state')
  await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${state}`)
  const stolen = await call('', 'POST', '/v1/auth/google/finish', { login: begun.body.login, verifier: 'a guess' })
  assert.equal(stolen.status, 404)
  assert.equal((await call('', 'POST', '/v1/auth/google/finish', { login: begun.body.login, verifier })).status, 200)
})

test('your own account, made with a key, can take your email; Google then lands in it', async () => {
  const mine = (await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'Zeke' })).body
  await call(mine.key, 'POST', '/v1/push', { changes: [{ tbl: 'watch_later', key: '["v"]', data: { a: 1 }, updated_at: 1 }] })
  // An email someone else has is refused; a bad one too.
  assert.equal((await call(ADMIN, 'PATCH', `/v1/admin/accounts/${mine.id}`, { email: 'friend@example.com' })).status, 409)
  assert.equal((await call(ADMIN, 'PATCH', `/v1/admin/accounts/${mine.id}`, { email: 'nope' })).status, 400)
  const set = await call(ADMIN, 'PATCH', `/v1/admin/accounts/${mine.id}`, { email: 'Zeke@Example.com' })
  assert.equal(set.body.accounts.find((a) => a.id === mine.id).email, 'zeke@example.com')
  const { done } = await signIn('zeke@example.com')
  assert.equal(done.status, 200)
  const me = (await call(done.body.key, 'GET', '/v1/me')).body
  assert.deepEqual([me.account, me.name], [mine.id, 'Zeke'])
  // The same data, and the key it was made with still works.
  assert.equal((await call(done.body.key, 'GET', '/v1/pull?since=0')).body.changes.length, 1)
  assert.equal((await call(mine.key, 'GET', '/v1/me')).status, 200)
  // Detached, Google no longer gets in; the keys still do.
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${mine.id}`, { email: '' })
  assert.equal((await signIn('zeke@example.com')).done.status, 403)
  assert.equal((await call(mine.key, 'GET', '/v1/me')).status, 200)
})

test('removing a friend signs every one of their Macs out', async () => {
  const del = await call(ADMIN, 'DELETE', `/v1/admin/accounts/${friend.id}`)
  assert.equal(del.status, 200)
  assert.equal((await call(friend.key, 'GET', '/v1/me')).status, 401)
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) AS n FROM keys WHERE account = ?').get(friend.id).n, 0)
  // And they can't sign back in.
  assert.equal((await signIn('friend@example.com')).done.status, 403)
})

test('without a Google client, sign-in says it is not set up', async () => {
  const id = env.GOOGLE_CLIENT_ID
  delete env.GOOGLE_CLIENT_ID
  assert.equal((await call('', 'POST', '/v1/auth/google/begin', { challenge })).status, 503)
  env.GOOGLE_CLIENT_ID = id
})
