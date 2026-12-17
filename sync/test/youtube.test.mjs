// Sharing view and like counts: videos.list asked with the server's YouTube
// key, for any account on the server. Google is stubbed (what `fetch` reaches).

import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import worker from '../src/worker.js'
import { FakeD1 } from './d1.mjs'

const ADMIN = 'admin_key_for_the_tests_000000'
const env = { DB: new FakeD1(), ADMIN_KEY: ADMIN, YOUTUBE_API_KEY: 'AIza-owner' }
const ctx = { waitUntil: () => {} }
const asked = []
let answer = { status: 200, body: { items: [{ id: 'dQw4w9WgXcQ', statistics: { viewCount: '12', likeCount: '3' } }] } }

before(() => {
  env.DB.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  globalThis.fetch = async (url) => {
    asked.push(new URL(String(url)))
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } })
  }
})

const call = async (key, path) => {
  const res = await worker.fetch(new Request(`http://sync${path}`, { headers: { authorization: `Bearer ${key}` } }), env, ctx)
  return { status: res.status, body: await res.json() }
}

let friend
test('an account on the server gets counts, asked with the server\'s key', async () => {
  const made = await worker.fetch(new Request('http://sync/v1/admin/accounts', {
    method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Friend' }),
  }), env, ctx)
  friend = (await made.json()).key
  const res = await call(friend, '/v1/youtube/videos?id=dQw4w9WgXcQ,abcdefghijk&hl=zh-TW')
  assert.equal(res.status, 200)
  assert.equal(res.body.items[0].statistics.viewCount, '12')
  const q = asked.at(-1)
  assert.equal(q.origin + q.pathname, 'https://www.googleapis.com/youtube/v3/videos')
  assert.equal(q.searchParams.get('id'), 'dQw4w9WgXcQ,abcdefghijk')
  assert.equal(q.searchParams.get('part'), 'statistics,snippet,contentDetails')
  assert.equal(q.searchParams.get('hl'), 'zh-TW')
  assert.equal(q.searchParams.get('key'), 'AIza-owner')
  assert.equal((await call(friend, '/v1/me')).body.youtube, true)
})

test('nobody without a key of this server gets any', async () => {
  const before = asked.length
  assert.equal((await call('not_a_key_of_this_server_000000', '/v1/youtube/videos?id=dQw4w9WgXcQ')).status, 401)
  assert.equal(asked.length, before)
})

test('only up to 50 well-formed video ids, and nothing else, reach Google', async () => {
  const before = asked.length
  const many = Array.from({ length: 51 }, (_, i) => `video${String(i).padStart(6, '0')}`).join(',')
  for (const id of ['', many, 'dQw4w9WgXcQ,../x', 'dQw4w9WgXcQ&key=mine']) {
    assert.equal((await call(friend, `/v1/youtube/videos?id=${encodeURIComponent(id)}`)).status, 400, id)
  }
  await call(friend, '/v1/youtube/videos?id=dQw4w9WgXcQ&hl=x%26key%3Dmine&part=id')
  assert.equal(asked.length, before + 1)
  assert.equal(asked.at(-1).searchParams.get('hl'), null)
  assert.equal(asked.at(-1).searchParams.get('part'), 'statistics,snippet,contentDetails')
})

test('Google\'s refusal comes back as it was, so the app can tell a used-up day', async () => {
  answer = { status: 403, body: { error: { errors: [{ reason: 'quotaExceeded' }] } } }
  const res = await call(friend, '/v1/youtube/videos?id=dQw4w9WgXcQ')
  assert.equal(res.status, 403)
  assert.equal(res.body.error.errors[0].reason, 'quotaExceeded')
})

test('a server without the key says so', async () => {
  const key = env.YOUTUBE_API_KEY
  delete env.YOUTUBE_API_KEY
  try {
    assert.equal((await call(friend, '/v1/youtube/videos?id=dQw4w9WgXcQ')).status, 503)
    assert.equal((await call(friend, '/v1/me')).body.youtube, false)
  } finally { env.YOUTUBE_API_KEY = key }
})
