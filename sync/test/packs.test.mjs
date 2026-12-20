// Channel packs: one compressed video list per channel, shared by every
// account on the server.

import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { gzipSync } from 'node:zlib'
import worker from '../src/worker.js'
import { FakeD1 } from './d1.mjs'

const ADMIN = 'admin_key_for_the_tests_000000'
const env = { DB: new FakeD1(), ADMIN_KEY: ADMIN }
const ctx = { waitUntil: () => {} }
const CH = 'UCabcdefghijklmnopqrstuv'
let me, friend

const call = async (key, method, path, body, headers = {}) => {
  const res = await worker.fetch(new Request(`http://sync${path}`, {
    method, headers: { authorization: `Bearer ${key}`, ...headers }, body,
  }), env, ctx)
  return res
}
const made = async (name) => {
  const res = await call(ADMIN, 'POST', '/v1/admin/accounts', JSON.stringify({ name }), { 'content-type': 'application/json' })
  return (await res.json()).key
}
// A pack of n videos, with descriptions so it's large enough to be believed.
const pack = (n, seed = 'a') => gzipSync(JSON.stringify({
  v: 1, channel_id: CH,
  videos: Array.from({ length: n }, (_, i) => ({ youtube_id: `${seed}${String(i).padStart(10, '0')}`, title: `video ${i} ${Math.random()}` })),
}))
const put = (key, body, videos) => call(key, 'PUT', `/v1/packs/${CH}`, body, { 'x-videos': String(videos) })

before(async () => {
  env.DB.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  me = await made('Me')
  friend = await made('Friend')
})

test('a pack one account sends, another takes, whole', async () => {
  assert.equal((await call(friend, 'GET', `/v1/packs/${CH}`)).status, 404)
  const body = Buffer.concat([pack(3000), Buffer.alloc(0)])
  const res = await put(me, body, 3000)
  assert.equal(res.status, 200)
  const meta = await (await call(friend, 'GET', `/v1/packs/${CH}`)).json()
  assert.equal(meta.videos, 3000)
  assert.equal(meta.bytes, body.length)
  const parts = []
  for (let i = 0; i < meta.parts; i++) {
    const r = await call(friend, 'GET', `/v1/packs/${CH}/${i}`)
    assert.equal(r.status, 200)
    parts.push(Buffer.from(await r.arrayBuffer()))
  }
  assert.deepEqual(Buffer.concat(parts), body)
  assert.equal((await call(friend, 'GET', `/v1/packs/${CH}/${meta.parts}`)).status, 404)
})

test('a large pack goes in parts of at most 1MB', async () => {
  const big = Buffer.alloc(2_500_000, 1)
  big[0] = 0x1f; big[1] = 0x8b
  const res = await put(friend, big, 5000)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).parts, 3)
  const meta = await (await call(me, 'GET', `/v1/packs/${CH}`)).json()
  const parts = []
  for (let i = 0; i < meta.parts; i++) parts.push(Buffer.from(await (await call(me, 'GET', `/v1/packs/${CH}/${i}`)).arrayBuffer()))
  assert.deepEqual(parts.map((p) => p.length), [1_000_000, 1_000_000, 500_000])
  assert.deepEqual(Buffer.concat(parts), big)
})

test('a Mac holding fewer videos never shrinks the pack', async () => {
  const res = await put(me, pack(4000), 4000)
  assert.equal(res.status, 409)
  assert.equal((await res.json()).videos, 5000)
  assert.equal((await (await call(me, 'GET', `/v1/packs/${CH}`)).json()).videos, 5000)
})

test('a pack untouched for a month may be replaced by one nearly as large', async () => {
  env.DB.db.prepare('UPDATE packs SET updated_at = ? WHERE channel_id = ?').run(Date.now() - 31 * 24 * 3600 * 1000, CH)
  assert.equal((await put(me, pack(4600), 4600)).status, 200)
  assert.equal((await put(me, pack(4500), 4500)).status, 409)
})

test('what isn\'t a pack is refused', async () => {
  const other = (path, body, headers) => call(me, 'PUT', path, body, headers)
  assert.equal((await other('/v1/packs/not-a-channel', pack(10), { 'x-videos': '10' })).status, 400)
  assert.equal((await put(me, Buffer.from('{"plain":"json"}'.repeat(10)), 5)).status, 400)
  // More videos than the bytes could hold: a count made up to keep real packs out.
  assert.equal((await put(me, pack(10), 1_000_000)).status, 400)
  assert.equal((await put(me, pack(10), 0)).status, 400)
  const huge = Buffer.alloc(16_000_001, 1); huge[0] = 0x1f; huge[1] = 0x8b
  assert.equal((await put(me, huge, 10)).status, 413)
})

test('nobody without a key of this server reads or writes packs', async () => {
  assert.equal((await call('not_a_key_of_this_server_000000', 'GET', `/v1/packs/${CH}`)).status, 401)
  assert.equal((await put('not_a_key_of_this_server_000000', pack(9000), 9000)).status, 401)
})

test('trailing slash and malformed part paths are rejected with 404', async () => {
  for (const bad of ['', '-1', '0.5', '1e1', '0x1', ' 0 ', '0/extra']) {
    assert.equal((await call(me, 'GET', `/v1/packs/${CH}/${bad}`)).status, 404, `part=${JSON.stringify(bad)}`)
  }
  assert.equal((await call(me, 'PUT', `/v1/packs/${CH}/`, pack(5000), { 'x-videos': '5000' })).status, 404)
})

test('PUT rejects bad X-Videos and oversized Content-Length before reading body, and caps streaming bodies', async () => {
  const CH2 = 'UCzyxwvutsrqponmlkjihgfe'

  // 1. Invalid X-Videos must fail 400 without reading the body stream.
  let readBadVideos = false
  const unreadStream1 = new ReadableStream({
    pull(c) { readBadVideos = true; c.enqueue(new Uint8Array([0x1f, 0x8b])); c.close() },
  }, { highWaterMark: 0 })
  const req1 = new Request(`http://sync/v1/packs/${CH2}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${me}`, 'x-videos': 'not-a-number' },
    body: unreadStream1,
    duplex: 'half',
  })
  const r1 = await worker.fetch(req1, env, ctx)
  assert.equal(r1.status, 400)
  assert.equal(req1.bodyUsed, false)
  assert.equal(readBadVideos, false)

  // 2. Oversized Content-Length must fail 413 without reading the body stream.
  let readOversized = false
  const unreadStream2 = new ReadableStream({
    pull(c) { readOversized = true; c.enqueue(new Uint8Array(1024)); c.close() },
  }, { highWaterMark: 0 })
  const req2 = new Request(`http://sync/v1/packs/${CH2}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${me}`, 'x-videos': '10', 'content-length': String(16_000_001) },
    body: unreadStream2,
    duplex: 'half',
  })
  const r2 = await worker.fetch(req2, env, ctx)
  assert.equal(r2.status, 413)
  assert.equal(req2.bodyUsed, false)
  assert.equal(readOversized, false)

  // 3. Streaming body with no Content-Length exceeding MAX_PACK aborts early with 413.
  let chunksProduced = 0
  let cancelled = false
  const chunk = new Uint8Array(1_000_000)
  chunk[0] = 0x1f; chunk[1] = 0x8b
  const bigStream = new ReadableStream({
    pull(c) {
      if (chunksProduced >= 30) { c.close(); return }
      chunksProduced += 1
      c.enqueue(chunk)
    },
    cancel() { cancelled = true },
  })
  const r3 = await worker.fetch(new Request(`http://sync/v1/packs/${CH2}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${me}`, 'x-videos': '10' },
    body: bigStream,
    duplex: 'half',
  }), env, ctx)
  assert.equal(r3.status, 413)
  assert.equal(cancelled, true)
  assert.ok(chunksProduced <= 18, `expected early abort near 16MB, produced ${chunksProduced}MB`)
})

test('packs return ETag, enforce If-Match against torn reads, and reject mismatched part counts', async () => {
  const CH3 = 'UC1234567890123456789012'
  const v1 = Buffer.alloc(1_500_000, 1); v1[0] = 0x1f; v1[1] = 0x8b
  const put1 = await call(me, 'PUT', `/v1/packs/${CH3}`, v1, { 'x-videos': '100' })
  assert.equal(put1.status, 200)
  const metaRes = await call(friend, 'GET', `/v1/packs/${CH3}`)
  assert.equal(metaRes.status, 200)
  const meta = await metaRes.json()
  const etag1 = metaRes.headers.get('etag')
  assert.equal(etag1, `"v-${meta.updated_at}"`)

  // Part GET carries matching ETag and accepts matching If-Match.
  const p0 = await call(friend, 'GET', `/v1/packs/${CH3}/0`, undefined, { 'if-match': etag1 })
  assert.equal(p0.status, 200)
  assert.equal(p0.headers.get('etag'), etag1)

  // Replace pack -> ETag changes, so stale If-Match on part 1 gets 412 Precondition Failed.
  const v2 = Buffer.alloc(1_600_000, 2); v2[0] = 0x1f; v2[1] = 0x8b
  const put2 = await call(me, 'PUT', `/v1/packs/${CH3}`, v2, { 'x-videos': '200' })
  assert.equal(put2.status, 200)
  const etag2 = put2.headers.get('etag')
  assert.notEqual(etag2, etag1)
  const stalePart = await call(friend, 'GET', `/v1/packs/${CH3}/1`, undefined, { 'if-match': etag1 })
  assert.equal(stalePart.status, 412)
  assert.equal(stalePart.headers.get('etag'), etag2)

  // Corrupted/mismatched pack_parts count is rejected with 409 on both metadata and part GETs.
  env.DB.db.prepare('DELETE FROM pack_parts WHERE channel_id = ? AND part = 1').run(CH3)
  assert.equal((await call(friend, 'GET', `/v1/packs/${CH3}`)).status, 409)
  assert.equal((await call(friend, 'GET', `/v1/packs/${CH3}/0`)).status, 409)
})
