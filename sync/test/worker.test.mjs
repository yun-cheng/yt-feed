// The sync server's Worker, called as Cloudflare calls it, over real SQLite
// standing in for D1 (test/d1.mjs). `wrangler dev` runs the same Worker in
// Cloudflare's own runtime; the backend's tests talk to that (see README.md).
//
// The tests run in order: each builds on what the ones before it pushed.

import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import worker from '../src/worker.js'
import { newAccount } from '../scripts/new-account.mjs'
import { FakeD1 } from './d1.mjs'

const env = { DB: new FakeD1() }
let alice, bob

before(async () => {
  env.DB.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  alice = newAccount('Alice')
  bob = newAccount("Bob's")
  await env.DB.prepare(alice.sql).run()
  await env.DB.prepare(bob.sql).run()
})

const mf = { dispatchFetch: (url, init) => worker.fetch(new Request(url, init), env) }

const call = async (who, method, path, body) => {
  const res = await mf.dispatchFetch(`http://sync${path}`, {
    method, headers: { authorization: `Bearer ${who.key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}
const push = (who, changes) => call(who, 'POST', '/v1/push', { changes })
const pull = (who, since = 0, limit) => call(who, 'GET', `/v1/pull?since=${since}${limit ? `&limit=${limit}` : ''}`)
const row = (key, data, at, deleted = false) => ({ tbl: 'watch_history', key, data, updated_at: at, deleted })

test('a wrong or missing key gets nothing', async () => {
  assert.equal((await call({ key: 'ytf_not-a-real-key-at-all-000000' }, 'GET', '/v1/me')).status, 401)
  const res = await mf.dispatchFetch('http://sync/v1/pull?since=0')
  assert.equal(res.status, 401)
  const me = (await call(alice, 'GET', '/v1/me')).body
  assert.deepEqual([me.account, me.name, me.ai.allowed], [alice.id, 'Alice', false])
  assert.equal((await call(bob, 'GET', '/v1/me')).body.name, "Bob's")
})

test('what one Mac pushes, the other pulls, in order', async () => {
  const sent = await push(alice, [row('["v1"]', { position_seconds: 10 }, 1000), row('["v2"]', { position_seconds: 20 }, 1000)])
  assert.deepEqual(sent.body, { accepted: 2, cursor: 2 })
  const got = await pull(alice)
  assert.deepEqual(got.body.changes.map((c) => [c.key, c.data.position_seconds, c.seq]), [['["v1"]', 10, 1], ['["v2"]', 20, 2]])
  assert.equal(got.body.cursor, 2)
  assert.deepEqual((await pull(alice, 2)).body, { changes: [], cursor: 2, more: false })
})

test('the newer change wins, whichever arrives first', async () => {
  await push(alice, [row('["v1"]', { position_seconds: 99 }, 3000)])
  // An older change that arrives late (a Mac that was offline) is dropped.
  const late = await push(alice, [row('["v1"]', { position_seconds: 50 }, 2000)])
  assert.equal(late.body.accepted, 0)
  const all = (await pull(alice)).body.changes
  assert.equal(all.find((c) => c.key === '["v1"]').data.position_seconds, 99)
})

test('a deletion travels as a tombstone, and a later change brings the row back', async () => {
  await push(alice, [row('["v2"]', null, 4000, true)])
  let v2 = (await pull(alice)).body.changes.find((c) => c.key === '["v2"]')
  assert.deepEqual([v2.deleted, v2.data], [true, null])
  await push(alice, [row('["v2"]', { position_seconds: 5 }, 5000)])
  v2 = (await pull(alice)).body.changes.find((c) => c.key === '["v2"]')
  assert.deepEqual([v2.deleted, v2.data.position_seconds], [false, 5])
})

test('a changed row moves to the end, so pulling from a cursor finds it', async () => {
  const before = (await pull(alice)).body.cursor
  await push(alice, [row('["v1"]', { position_seconds: 120 }, 6000)])
  const since = (await pull(alice, before)).body.changes
  assert.deepEqual(since.map((c) => c.key), ['["v1"]'])
})

test('accounts never see each other', async () => {
  await push(bob, [row('["v1"]', { position_seconds: 1 }, 99999)])
  assert.deepEqual((await pull(bob)).body.changes.map((c) => c.data.position_seconds), [1])
  assert.ok((await pull(alice)).body.changes.every((c) => c.data?.position_seconds !== 1))
})

test('a long backlog comes in pages', async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ tbl: 'bookmarks', key: `g${i}`, data: { i }, updated_at: 7000 }))
  assert.equal((await push(bob, many)).body.accepted, 150)
  let since = 0; let pages = 0; let seen = 0; let more = true
  while (more) {
    const b = (await pull(bob, since, 60)).body
    seen += b.changes.length; since = b.cursor; more = b.more; pages += 1
  }
  assert.deepEqual([seen, pages], [151, 3])
})

test('bad pushes are refused whole', async () => {
  for (const bad of [
    [{ tbl: 'Robert"); DROP', key: 'k', data: {}, updated_at: 1 }],
    [{ tbl: 'x', key: '', data: {}, updated_at: 1 }],
    [{ tbl: 'x', key: 'k', data: {}, updated_at: -1 }],
    [{ tbl: 'x', key: 'k', data: 'text', updated_at: 1 }],
    [{ tbl: 'x', key: 'k', data: { s: 'x'.repeat(1_000_001) }, updated_at: 1 }],
    Array.from({ length: 201 }, (_, i) => ({ tbl: 'x', key: `k${i}`, data: {}, updated_at: 1 })),
  ]) {
    const res = await push(alice, bad)
    assert.ok(res.status === 400 || res.status === 413, JSON.stringify(res.body))
  }
  assert.ok((await pull(alice)).body.changes.every((c) => c.tbl === 'watch_history'))
})

test('row size uses UTF-8 byte length and push enforces total aggregate payload cap', async () => {
  // 350,000 3-byte CJK chars -> UTF-16 length ~350k (< 1MB), but UTF-8 byte length ~1.05MB (> 1MB).
  const overUtf8 = await push(alice, [row('["utf8-big"]', { s: '中'.repeat(350_000) }, 10000)])
  assert.equal(overUtf8.status, 400)
  assert.match(overUtf8.body.error, /row too large/)

  // 5 rows of 900,000 ASCII bytes each (each <= 1MB, aggregate ~4.5MB > 4MB MAX_PUSH_BYTES).
  const bigBatch = Array.from({ length: 5 }, (_, i) => row(`["agg-${i}"]`, { s: 'a'.repeat(900_000) }, 10000))
  const overTotal = await push(alice, bigBatch)
  assert.equal(overTotal.status, 413)
  assert.ok((await pull(alice)).body.changes.every((c) => !c.key.startsWith('["agg-')))
})

test('push reports rejected rows when older or equal timestamps lose conflict', async () => {
  await push(alice, [row('["conflict-1"]', { position_seconds: 100 }, 20000)])
  const mixed = await push(alice, [
    row('["conflict-1"]', { position_seconds: 50 }, 15000),  // older -> rejected
    row('["conflict-2"]', { position_seconds: 10 }, 20000),  // new -> accepted
  ])
  assert.equal(mixed.status, 200)
  assert.equal(mixed.body.accepted, 1)
  assert.deepEqual(mixed.body.rejected, [{ tbl: 'watch_history', key: '["conflict-1"]' }])
  assert.equal(typeof mixed.body.cursor, 'number')

  // Equal timestamp is also rejected.
  const tied = await push(alice, [row('["conflict-2"]', { position_seconds: 11 }, 20000)])
  assert.equal(tied.status, 200)
  assert.equal(tied.body.accepted, 0)
  assert.deepEqual(tied.body.rejected, [{ tbl: 'watch_history', key: '["conflict-2"]' }])
})
