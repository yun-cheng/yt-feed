// Connect YouTube: a Mac reads its person's own subscriptions with their own
// one-hour permission, asked for through this server's Google client.

import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import worker from '../src/worker.js'
import { FakeD1 } from './d1.mjs'

const ADMIN = 'admin_key_for_the_tests_000000'
const SCOPE = 'https://www.googleapis.com/auth/youtube.readonly'
const env = {
  DB: new FakeD1(), ADMIN_KEY: ADMIN,
  GOOGLE_CLIENT_ID: 'client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret',
}
const ctx = { waitUntil() {} }
let googleSays = {}
let me, friend

const call = async (key, method, path, body) => {
  const res = await worker.fetch(new Request(`https://sync.example${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx)
  const text = await res.text()
  let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
const made = async (name) => (await call(ADMIN, 'POST', '/v1/admin/accounts', { name })).body.key

before(async () => {
  env.DB.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  me = await made('Me')
  friend = await made('Friend')
  globalThis.fetch = async (url) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token')
    return new Response(JSON.stringify(googleSays), { status: 200 })
  }
})

/** Start, and Google sends the browser back with `says`. */
async function connect(key, says, query = 'code=c0de') {
  const begun = await call(key, 'POST', '/v1/youtube/link')
  assert.equal(begun.status, 200)
  const state = new URL(begun.body.url).searchParams.get('state')
  googleSays = says
  const page = await call('', 'GET', `/v1/auth/google/callback?${query}&state=${state}`)
  return { begun, page }
}

test('the link asks Google to read YouTube, for an hour, with no refresh token', async () => {
  const { body } = await call(me, 'POST', '/v1/youtube/link')
  const u = new URL(body.url)
  assert.equal(u.searchParams.get('scope'), SCOPE)
  assert.equal(u.searchParams.get('access_type'), 'online')
  assert.equal(u.searchParams.get('redirect_uri'), 'https://sync.example/v1/auth/google/callback')
  assert.equal((await call(me, 'GET', `/v1/youtube/link/${body.link}`)).status, 202)
})

test('the Mac that started it collects the token, once', async () => {
  const { begun, page } = await connect(me, { access_token: 'ya29.me', expires_in: 3599, scope: SCOPE })
  assert.equal(page.status, 200)
  assert.match(page.body, /YouTube connected/)
  // Another account can't collect it, even knowing the id.
  assert.equal((await call(friend, 'GET', `/v1/youtube/link/${begun.body.link}`)).status, 404)
  const got = await call(me, 'GET', `/v1/youtube/link/${begun.body.link}`)
  assert.equal(got.status, 200)
  assert.equal(got.body.token, 'ya29.me')
  assert.ok(got.body.expires_in > 3500 && got.body.expires_in <= 3600)
  assert.equal((await call(me, 'GET', `/v1/youtube/link/${begun.body.link}`)).status, 404)
})

test('YouTube unticked on Google\'s page, or cancelled, says so', async () => {
  const unticked = await connect(me, { access_token: 'ya29.x', expires_in: 3599, scope: 'openid' })
  assert.equal(unticked.page.status, 400)
  const a = await call(me, 'GET', `/v1/youtube/link/${unticked.begun.body.link}`)
  assert.deepEqual([a.status, a.body.error], [403, 'no_youtube'])

  const cancelled = await connect(me, {}, 'error=access_denied')
  const b = await call(me, 'GET', `/v1/youtube/link/${cancelled.begun.body.link}`)
  assert.deepEqual([b.status, b.body.error], [403, 'cancelled'])
})

test('it needs a sync key, and a server set up for Google', async () => {
  assert.equal((await call('ytf_nobody', 'POST', '/v1/youtube/link')).status, 401)
  const saved = env.GOOGLE_CLIENT_SECRET
  delete env.GOOGLE_CLIENT_SECRET
  assert.equal((await call(me, 'POST', '/v1/youtube/link')).status, 503)
  env.GOOGLE_CLIENT_SECRET = saved
})

test('signing in to the server still works beside it', async () => {
  const page = await call('', 'GET', '/v1/auth/google/callback?code=c0de&state=nothing_like_this')
  assert.equal(page.status, 400)
  assert.match(page.body, /expired/)
})

test('YouTube callback state is single-use and concurrent finish delivers token once', async () => {
  const begun = await call(me, 'POST', '/v1/youtube/link')
  const state = new URL(begun.body.url).searchParams.get('state')
  googleSays = { access_token: 'ya29.first', expires_in: 3599, scope: SCOPE }
  assert.equal((await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${state}`)).status, 200)

  // Replay with a different token must be rejected and preserve the first token.
  googleSays = { access_token: 'ya29.second', expires_in: 3599, scope: SCOPE }
  const replay = await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${state}`)
  assert.equal(replay.status, 400)

  // Concurrent finish calls: exactly one gets the token, the other gets 404.
  const [a, b] = await Promise.all([
    call(me, 'GET', `/v1/youtube/link/${begun.body.link}`),
    call(me, 'GET', `/v1/youtube/link/${begun.body.link}`),
  ])
  const ok = [a, b].filter((r) => r.status === 200)
  const miss = [a, b].filter((r) => r.status === 404)
  assert.equal(ok.length, 1)
  assert.equal(miss.length, 1)
  assert.equal(ok[0].body.token, 'ya29.first')

  // Replaying a refused state cannot overwrite it with a token.
  const cancelled = await call(me, 'POST', '/v1/youtube/link')
  const cState = new URL(cancelled.body.url).searchParams.get('state')
  assert.equal((await call('', 'GET', `/v1/auth/google/callback?error=access_denied&state=${cState}`)).status, 400)
  googleSays = { access_token: 'ya29.hijack', expires_in: 3599, scope: SCOPE }
  assert.equal((await call('', 'GET', `/v1/auth/google/callback?code=c0de&state=${cState}`)).status, 400)
  const fin = await call(me, 'GET', `/v1/youtube/link/${cancelled.body.link}`)
  assert.deepEqual([fin.status, fin.body.error], [403, 'cancelled'])
})
