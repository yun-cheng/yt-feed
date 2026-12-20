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

test('AI proxy strips disallowed fields, clamps max_tokens, and forces usage tracking', async () => {
  const acct = (await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'Allowlist' })).body
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${acct.id}`, { ai_allowed: true, ai_cap_usd: 5 })

  const beforeCount = upstream.length
  const res = await ask(acct.key, {
    temperature: 0.3,
    top_p: 0.9,
    max_tokens: 999999,
    response_format: { type: 'json_object' },
    stop: ['END'],
    seed: 7,
    presence_penalty: 0.1,
    frequency_penalty: 0.2,
    usage: { include: false },
    // Disallowed OpenRouter bypass / multiplier fields:
    models: ['anthropic/claude-opus-4'],
    route: 'fallback',
    provider: { only: ['Anthropic'] },
    plugins: [{ id: 'web' }],
    n: 10,
    transforms: ['middle-out'],
    extra_sneaky: true,
  })
  assert.equal(res.status, 200)
  assert.equal(upstream.length, beforeCount + 1)
  const sent = upstream.at(-1).body
  assert.deepEqual(sent, {
    model: 'google/gemini-3.1-flash-lite',
    messages: [{ role: 'user', content: 'hi' }],
    usage: { include: true },
    max_tokens: 16384,
    temperature: 0.3,
    top_p: 0.9,
    response_format: { type: 'json_object' },
    stop: ['END'],
    seed: 7,
    presence_penalty: 0.1,
    frequency_penalty: 0.2,
  })

  // Lower-bound and fractional clamping, plus ignoring non-numeric max_tokens.
  await ask(acct.key, { max_tokens: 0 })
  assert.equal(upstream.at(-1).body.max_tokens, 1)
  await ask(acct.key, { max_tokens: -50 })
  assert.equal(upstream.at(-1).body.max_tokens, 1)
  await ask(acct.key, { max_tokens: 120.9 })
  assert.equal(upstream.at(-1).body.max_tokens, 120)
  await ask(acct.key, { max_tokens: '500' })
  assert.equal(upstream.at(-1).body.max_tokens, undefined)

  // Non-object body or missing messages are rejected before hitting OpenRouter.
  const countBeforeBad = upstream.length
  assert.equal((await call(acct.key, 'POST', '/v1/ai/chat/completions', [])).status, 400)
  assert.equal((await call(acct.key, 'POST', '/v1/ai/chat/completions', { model: 'google/gemini-3.1-flash-lite' })).status, 400)
  assert.equal(upstream.length, countBeforeBad)
})

test('stream costWatcher parses trailing usage line without final newline and charges on early cancel', async () => {
  const acct = (await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'Streams' })).body
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${acct.id}`, { ai_allowed: true, ai_cap_usd: 5 })
  const origFetch = globalThis.fetch

  try {
    // 1. Trailing data line with NO final newline.
    globalThis.fetch = async () => {
      const sse = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n' +
        'data: {"choices":[],"usage":{"total_tokens":12,"cost":0.007}}'
      const bytes = new TextEncoder().encode(sse)
      return new Response(new ReadableStream({
        start(c) { c.enqueue(bytes); c.close() },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const r1 = await ask(acct.key, { stream: true })
    assert.equal(r1.status, 200)
    const me1 = (await call(acct.key, 'GET', '/v1/me')).body.ai
    assert.equal(Math.round(me1.spent_usd * 1000), 7)
    assert.equal(me1.requests, 1)

    // 2. Client cancels stream early before usage chunk arrives -> waitUntil resolves and bills conservative fallback > 0.
    let upstreamCancelled = false
    globalThis.fetch = async () => {
      let sentFirst = false
      return new Response(new ReadableStream({
        pull(c) {
          if (!sentFirst) {
            sentFirst = true
            c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial output"}}]}\n\n'))
          }
        },
        cancel() { upstreamCancelled = true },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const resEarly = await worker.fetch(new Request('http://sync/v1/ai/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${acct.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'google/gemini-3.1-flash-lite', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    }), env, ctx)
    assert.equal(resEarly.status, 200)
    const reader = resEarly.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    await reader.cancel('client aborted')
    await settle()
    assert.equal(upstreamCancelled, true)
    const me2 = (await call(acct.key, 'GET', '/v1/me')).body.ai
    assert.equal(me2.requests, 2)
    assert.ok(me2.spent_usd > me1.spent_usd, `expected fallback charge > 0, got ${me2.spent_usd - me1.spent_usd}`)

    // 3. Client cancels AFTER usage chunk was already seen -> records exact observed usage once.
    const spentBefore3 = me2.spent_usd
    globalThis.fetch = async () => {
      let sent = false
      return new Response(new ReadableStream({
        pull(c) {
          if (!sent) {
            sent = true
            c.enqueue(new TextEncoder().encode('data: {"choices":[],"usage":{"cost":0.005}}\n\n'))
          }
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const resObserved = await worker.fetch(new Request('http://sync/v1/ai/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${acct.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'google/gemini-3.1-flash-lite', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    }), env, ctx)
    const r3 = resObserved.body.getReader()
    await r3.read()
    await r3.cancel('done early')
    await settle()
    const me3 = (await call(acct.key, 'GET', '/v1/me')).body.ai
    assert.equal(me3.requests, 3)
    assert.equal(Math.round((me3.spent_usd - spentBefore3) * 1000), 5)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('AI proxy enforces per-account concurrency limit and releases slots on completion', async () => {
  const acctA = (await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'BurstA' })).body
  const acctB = (await call(ADMIN, 'POST', '/v1/admin/accounts', { name: 'BurstB' })).body
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${acctA.id}`, { ai_allowed: true, ai_cap_usd: 5 })
  await call(ADMIN, 'PATCH', `/v1/admin/accounts/${acctB.id}`, { ai_allowed: true, ai_cap_usd: 5 })

  const origFetch = globalThis.fetch
  const gates = []
  try {
    globalThis.fetch = async (url, init) => {
      const b = JSON.parse(init.body)
      if (b.messages?.[0]?.content === 'hold') {
        await new Promise((resolve) => gates.push(resolve))
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { cost: 0.001 } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }

    const fire = (key, content) => worker.fetch(new Request('http://sync/v1/ai/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'google/gemini-3.1-flash-lite', messages: [{ role: 'user', content }] }),
    }), env, ctx)

    // Launch 3 concurrent requests for acctA (fills concurrency cap of 3).
    const inflight = [fire(acctA.key, 'hold'), fire(acctA.key, 'hold'), fire(acctA.key, 'hold')]
    // Wait a tick for all 3 to reach fetch().
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(gates.length, 3)

    // 4th concurrent request for acctA gets 429 immediately.
    const fourth = await fire(acctA.key, 'quick')
    assert.equal(fourth.status, 429)

    // Another account (acctB) is unaffected and still succeeds.
    const otherAcct = await fire(acctB.key, 'quick')
    assert.equal(otherAcct.status, 200)

    // Release the 3 held requests and verify acctA can make requests again.
    for (const release of gates.splice(0)) release()
    const results = await Promise.all(inflight)
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200])
    await settle()

    const after = await fire(acctA.key, 'quick')
    assert.equal(after.status, 200)
    await settle()
  } finally {
    for (const release of gates.splice(0)) release()
    globalThis.fetch = origFetch
  }
})
