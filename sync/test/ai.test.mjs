// Sharing the AI key, and managing accounts: the Worker over SQLite standing in
// for D1, with OpenRouter stubbed (the stub is what `fetch` reaches).
//
// The tests run in order: each builds on what the ones before it did.

import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import worker, { usageCost } from '../src/worker.js'
import { FakeD1 } from './d1.mjs'

const ADMIN = 'admin_key_for_the_tests_000000'
const env = {
  DB: new FakeD1(), ADMIN_KEY: ADMIN, OPENROUTER_API_KEY: 'sk-or-owner',
  AI_MODELS: 'google/gemini-3.1-flash-lite, deepseek/deepseek-v4-flash',
}
const pending = []
const ctx = { waitUntil: (p) => pending.push(p) }
const settle = () => Promise.all(pending.splice(0))
const upstream = []  // what reached "OpenRouter"

before(() => {
  env.DB.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    upstream.push({ url, auth: init.headers.authorization, body })
    if (body.stream) {
      const sse = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n' +
        'data: {"choices":[],"usage":{"total_tokens":9,"cost":0.004}}\n\ndata: [DONE]\n\n'
      // Split mid-line, as a network would.
      const bytes = new TextEncoder().encode(sse)
      return new Response(new ReadableStream({
        start(c) { c.enqueue(bytes.slice(0, 50)); c.enqueue(bytes.slice(50)); c.close() },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Hi' } }], usage: { cost: 0.01 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
})

const call = async (key, method, path, body) => {
  const res = await worker.fetch(new Request(`http://sync${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx)
  const text = await res.text()
  await settle()
  let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
const ask = (key, extra = {}) => call(key, 'POST', '/v1/ai/chat/completions',
  { model: 'google/gemini-3.1-flash-lite', messages: [{ role: 'user', content: 'hi' }], ...extra })

let friend

test('only the admin key manages accounts', async () => {
  assert.equal((await call('not_the_admin_key_0000000000000', 'GET', '/v1/admin/accounts')).status, 401)
  const made = await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'Friend' })
  assert.equal(made.status, 201)
  assert.match(made.body.key, /^ytf_[A-Za-z0-9_-]{40,}$/)
  friend = made.body
  assert.equal((await call(friend.key, 'GET', '/v1/me')).body.name, 'Friend')
  // A sync key isn't an admin key.
  assert.equal((await call(friend.key, 'GET', '/v1/admin/accounts')).status, 401)
})

test('a new account gets no AI until it is allowed', async () => {
  const res = await ask(friend.key)
  assert.equal(res.status, 403)
  assert.equal(upstream.length, 0)
  const me = (await call(friend.key, 'GET', '/v1/me')).body.ai
  assert.deepEqual(me, { available: true, allowed: false, cap_usd: 0, spent_usd: 0, requests: 0 })
})

test('allowed, it uses the owner key, and what it spends is counted', async () => {
  const set = await call(ADMIN, 'PATCH', `/v1/admin/accounts/${friend.id}`, { ai_allowed: true, ai_cap_usd: 0.02 })
  assert.equal(set.status, 200)
  const res = await ask(friend.key)
  assert.equal(res.status, 200)
  assert.equal(res.body.choices[0].message.content, 'Hi')
  assert.equal(upstream[0].auth, 'Bearer sk-or-owner')
  assert.deepEqual(upstream[0].body.usage, { include: true })  // so the cost comes back
  const row = (await call(ADMIN, 'GET', '/v1/admin/accounts')).body.accounts.find((a) => a.id === friend.id)
  assert.deepEqual([row.ai_allowed, row.ai_cap_usd, row.ai_spent_usd, row.ai_requests], [true, 0.02, 0.01, 1])
})

test('a stream passes through whole, and its cost is read from the last chunk', async () => {
  const res = await ask(friend.key, { stream: true })
  assert.equal(res.status, 200)
  assert.match(res.body, /"Hel".*"lo".*\[DONE\]/s)
  const me = (await call(friend.key, 'GET', '/v1/me')).body.ai
  assert.equal(Math.round(me.spent_usd * 1000), 14)
  assert.equal(me.requests, 2)
})

test('the cap stops it for the rest of the month', async () => {
  await ask(friend.key)  // 0.014 -> 0.024, past the 0.02 cap
  const res = await ask(friend.key)
  assert.equal(res.status, 402)
  assert.match(res.body.error, /\$0\.02/)
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${friend.id}`, { ai_cap_usd: 5 })
  assert.equal((await ask(friend.key)).status, 200)
})

test('only the models the app uses get through', async () => {
  const before = upstream.length
  const res = await ask(friend.key, { model: 'openai/gpt-7-pro' })
  assert.equal(res.status, 403)
  assert.equal(upstream.length, before)
})

test('stopping AI takes effect at once, and bad caps are refused', async () => {
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${friend.id}`, { ai_allowed: false })
  assert.equal((await ask(friend.key)).status, 403)
  assert.equal((await call(ADMIN, 'PATCH', `/v1/admin/accounts/${friend.id}`, { ai_cap_usd: -1 })).status, 400)
  assert.equal((await call(ADMIN, 'PATCH', '/v1/admin/accounts/nobody', { ai_allowed: true })).status, 404)
})

test('deleting an account takes its key and everything it synced', async () => {
  await call(friend.key, 'POST', '/v1/push', { changes: [{ tbl: 'watch_later', key: '["v"]', data: { a: 1 }, updated_at: 1 }] })
  assert.equal((await call(ADMIN, 'GET', '/v1/admin/accounts')).body.accounts.find((a) => a.id === friend.id).rows, 1)
  assert.equal((await call(ADMIN, 'DELETE', `/v1/admin/accounts/${friend.id}`)).status, 200)
  assert.equal((await call(friend.key, 'GET', '/v1/me')).status, 401)
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) AS n FROM rows').get().n, 0)
})

test('without the OpenRouter secret, sharing says it is not set up', async () => {
  const made = (await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'X' })).body
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${made.id}`, { ai_allowed: true, ai_cap_usd: 1 })
  const key = env.OPENROUTER_API_KEY
  delete env.OPENROUTER_API_KEY
  assert.equal((await ask(made.key)).status, 503)
  env.OPENROUTER_API_KEY = key
})

test('with your own provider key on OpenRouter, the provider\'s price is what counts', () => {
  // As OpenRouter reports a BYOK call: its fee 0, Google's price upstream.
  assert.equal(usageCost({ cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 3.5e-6 } }), 3.5e-6)
  assert.equal(usageCost({ cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.002 } }), 0.0021)
  // Without BYOK the price is already in `cost`; the upstream figure repeats it.
  assert.equal(usageCost({ cost: 0.002, is_byok: false, cost_details: { upstream_inference_cost: 0.002 } }), 0.002)
  assert.equal(usageCost(undefined), 0)
})
