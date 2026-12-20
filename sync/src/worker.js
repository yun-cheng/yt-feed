/*
 * YT Feed sync: keeps the app's own data the same on each of your Macs.
 *
 * The server knows nothing about the app's tables. It stores rows as each Mac
 * sends them, keyed by table and row key, and keeps the newer one when two
 * Macs changed the same row (`updated_at`, last write wins). Each Mac then pulls
 * whatever reached the server after the last change it saw (`seq`), so a Mac
 * that was offline for a week catches up with one request per 500 changes.
 *
 *   POST /v1/push   { changes: [{ tbl, key, data, updated_at, deleted }] } -> { accepted, cursor }
 *   GET  /v1/pull?since=<seq>&limit=<n>                  -> { changes: [...], cursor, more }
 *   GET  /v1/me                                          -> { account, name, ai, youtube }
 *
 * Every request carries `Authorization: Bearer <sync key>`. Keys are made with
 * scripts/new-account.mjs or the admin endpoints below; the database keeps only
 * their SHA-256.
 *
 * **Sharing your AI key.** `POST /v1/ai/chat/completions` is OpenRouter's own
 * endpoint, answered with the OpenRouter key this Worker holds as a secret
 * (OPENROUTER_API_KEY), for the accounts you've allowed, up to the monthly
 * cap you set for each. Streaming passes straight through. What each request
 * cost is OpenRouter's own figure, from the usage it reports. Only the models
 * in AI_MODELS (wrangler.toml), the ones the app uses, are let through, so a
 * key can't be spent on a model priced a hundred times higher.
 *
 * **Sharing view and like counts.** `GET /v1/youtube/videos?id=<up to 50 ids>`
 * is the YouTube Data API's videos.list (statistics, snippet, contentDetails),
 * asked with the API key this Worker holds as a secret (YOUTUBE_API_KEY). A
 * Mac without a YouTube sign-in of its own fills in its counts this way. Any
 * account on this server may ask; the key reads only public video data, and
 * YouTube's own daily allowance (10,000 units, one per request) caps it.
 *
 * **Channel packs.** A channel's video list is the same for everyone, so the
 * server keeps one compressed copy per channel for every account to share:
 *
 *   GET /v1/packs/<channel id>          -> { videos, parts, bytes, updated_at }, 404 if none
 *   GET /v1/packs/<channel id>/<part>   -> that part's bytes
 *   PUT /v1/packs/<channel id>          body: the gzipped pack, header X-Videos: how many
 *
 * A Mac signing in fresh takes each channel's history from here; once a day a
 * Mac that holds more of a channel's videos than its pack sends a new one. A
 * pack is replaced only by one at least as large, so a Mac with less (a new
 * one) never shrinks it; one untouched for 30 days may be replaced by one
 * nearly as large, so counts don't go stale forever.
 *
 * **Managing accounts** (`/v1/admin/...`, with `Authorization: Bearer
 * <ADMIN_KEY>`, another Worker secret): list them with this month's AI
 * spending, add a friend by email (or make an account with a key, shown
 * once), allow or stop AI and set its cap, rename it, or delete it with
 * everything it synced. The app's Admin page does this for whoever holds the
 * admin key.
 *
 * **Signing in with Google**, for an account added by email:
 *
 *   POST /v1/auth/google/begin  { challenge }            -> { login, url }
 *   GET  /v1/auth/google/callback?code&state             (Google sends the browser here)
 *   POST /v1/auth/google/finish { login, verifier }      -> 202 until signed in, then { key, name, email }
 *
 * The app opens `url`, the person signs in with Google, and the server keeps
 * the login only if Google vouches for an email on the list. The app then
 * collects a key for this Mac with the secret whose hash it began with, so a
 * sign-in link that leaks gives nobody else a key. Needs GOOGLE_CLIENT_ID and
 * GOOGLE_CLIENT_SECRET (an OAuth client of type Web application whose
 * redirect URI is this Worker's /v1/auth/google/callback).
 */

const MAX_PUSH = 200
const MAX_PULL = 500
// A row is a watch position or a playlist entry; the largest is a translated
// caption track. Far above that, and well under D1's own 2MB.
const MAX_ROW_BYTES = 1_000_000
const MAX_PUSH_BYTES = 4_000_000
const NAME = /^[a-z_]{1,40}$/
const encoder = new TextEncoder()

export async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
})

function bearer(request) {
  const header = request.headers.get('authorization') || ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

async function account(request, db) {
  const key = bearer(request)
  if (key.length < 20) return null
  const hash = await sha256(key)
  return db.prepare(`
    SELECT id, name FROM accounts WHERE key_hash = ?1
    UNION ALL
    SELECT a.id, a.name FROM keys k JOIN accounts a ON a.id = k.account WHERE k.hash = ?1
    LIMIT 1`).bind(hash).first()
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/
/** An account added by email holds no key of its own until a Mac signs in. */
const NO_KEY = () => `none:${crypto.randomUUID()}`

export const month = (now = new Date()) => now.toISOString().slice(0, 7)

/** Whether an account may use the shared key, and how much of its cap is left. */
async function aiStanding(db, id, env) {
  const access = await db.prepare('SELECT allowed, cap_usd FROM ai_access WHERE account = ?').bind(id).first()
  const used = await db.prepare('SELECT cost_usd, requests FROM ai_usage WHERE account = ? AND month = ?')
    .bind(id, month()).first()
  return {
    available: !!env.OPENROUTER_API_KEY,
    allowed: !!access?.allowed,
    cap_usd: access?.cap_usd ?? 0,
    spent_usd: used?.cost_usd ?? 0,
    requests: used?.requests ?? 0,
  }
}

async function recordCost(db, id, cost) {
  await db.prepare(`
    INSERT INTO ai_usage (account, month, cost_usd, requests) VALUES (?, ?, ?, 1)
    ON CONFLICT (account, month) DO UPDATE SET
      cost_usd = cost_usd + excluded.cost_usd, requests = requests + 1`)
    .bind(id, month(), Number.isFinite(cost) && cost > 0 ? cost : 0).run()
}

/**
 * What a call cost you, from OpenRouter's usage. `cost` is what OpenRouter
 * charged. With your own provider key on OpenRouter (BYOK) that's only its fee,
 * often 0, and the provider bills you the price itself, reported as
 * `upstream_inference_cost`. Without BYOK that price is already in `cost`.
 */
export function usageCost(usage) {
  if (!usage) return 0
  const cost = Number(usage.cost) || 0
  const upstream = usage.is_byok ? Number(usage.cost_details?.upstream_inference_cost) || 0 : 0
  return cost + upstream
}

const FALLBACK_COST_PER_BYTE = 1e-6
const FALLBACK_MIN_COST = 0.0001

/** The cost OpenRouter reported in a stream's final usage chunk, read on the
 *  way past while the stream itself goes to the app unchanged. Parses any
 *  trailing line at EOF without a final newline, and guarantees onDone runs at
 *  most once — including on early client cancel or upstream error, using a
 *  conservative fallback if usage was never observed. */
function costWatcher(upstreamBody, onDone) {
  let tail = ''
  let cost = null
  let bytesSeen = 0
  let settled = false
  const decoder = new TextDecoder()
  const reader = upstreamBody.getReader()

  const parseLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:') || !trimmed.includes('"usage"')) return
    try {
      const usage = JSON.parse(trimmed.slice(5)).usage
      if (usage) cost = usageCost(usage)
    } catch { /* not ours */ }
  }

  const processText = (text, flush = false) => {
    tail += text
    const lines = tail.split('\n')
    tail = flush ? '' : lines.pop()
    for (const line of lines) parseLine(line)
  }

  const finish = (aborted) => {
    if (settled) return
    settled = true
    const finalCost = cost !== null
      ? cost
      : (aborted ? Math.max(FALLBACK_MIN_COST, bytesSeen * FALLBACK_COST_PER_BYTE) : 0)
    onDone(finalCost)
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          processText(decoder.decode(), true)
          finish(false)
          controller.close()
          return
        }
        bytesSeen += value.byteLength
        processText(decoder.decode(value, { stream: true }), false)
        controller.enqueue(value)
      } catch (err) {
        try { processText(decoder.decode(), true) } catch { /* ignore */ }
        finish(true)
        controller.error(err)
      }
    },
    async cancel(reason) {
      try { processText(decoder.decode(), true) } catch { /* ignore */ }
      finish(true)
      try { await reader.cancel(reason) } catch { /* ignore */ }
    },
  })
}

const OPENROUTER = 'https://openrouter.ai/api/v1/chat/completions'
const MAX_AI_TOKENS = 16384
const MAX_AI_CONCURRENCY = 3
const AI_EXTRA_FIELDS = ['temperature', 'top_p', 'response_format', 'stop', 'seed', 'presence_penalty', 'frequency_penalty']
const aiInFlight = new Map()

function buildAiPayload(body) {
  const payload = {
    model: body.model,
    messages: body.messages,
    usage: { include: true },
  }
  if (body.stream !== undefined) payload.stream = Boolean(body.stream)
  if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)) {
    payload.max_tokens = Math.min(Math.max(1, Math.floor(body.max_tokens)), MAX_AI_TOKENS)
  }
  for (const field of AI_EXTRA_FIELDS) {
    if (body[field] !== undefined) payload[field] = body[field]
  }
  return payload
}

async function ai(request, env, ctx, acct) {
  const standing = await aiStanding(env.DB, acct.id, env)
  if (!standing.available) return json({ error: 'AI sharing isn\'t set up on this sync server' }, 503)
  if (!standing.allowed) return json({ error: 'AI isn\'t shared with this account' }, 403)
  if (standing.spent_usd >= standing.cap_usd) {
    return json({ error: `this month's AI allowance ($${standing.cap_usd.toFixed(2)}) is used up` }, 402)
  }
  let body
  try { body = await request.json() } catch { return json({ error: 'body is not JSON' }, 400) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'body must be a JSON object' }, 400)
  }
  const models = String(env.AI_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean)
  if (!models.includes(body.model)) return json({ error: `model ${body.model} isn't shared` }, 403)
  if (!Array.isArray(body.messages)) return json({ error: 'messages must be a list' }, 400)

  const active = aiInFlight.get(acct.id) || 0
  if (active >= MAX_AI_CONCURRENCY) {
    return json({ error: 'too many concurrent AI requests' }, 429)
  }
  aiInFlight.set(acct.id, active + 1)
  let released = false
  let handedOff = false
  const release = () => {
    if (released) return
    released = true
    const left = (aiInFlight.get(acct.id) || 1) - 1
    if (left <= 0) aiInFlight.delete(acct.id)
    else aiInFlight.set(acct.id, left)
  }

  try {
    // Reconstruct from an explicit allowlist and always request usage.
    const payload = buildAiPayload(body)
    const upstream = await fetch(OPENROUTER, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!upstream.ok) {
      await recordCost(env.DB, acct.id, 0)
      return new Response(upstream.body, { status: upstream.status, headers: upstream.headers })
    }
    if (payload.stream) {
      // Registered now, while the request is live: a waitUntil made from the
      // stream's end comes after Cloudflare has closed the request, and is dropped.
      let finished
      const donePromise = new Promise((resolve) => { finished = resolve })
        .then((cost) => recordCost(env.DB, acct.id, cost))
        .finally(release)
      ctx.waitUntil(donePromise)
      handedOff = true
      if (!upstream.body) {
        finished(0)
        return new Response(null, { status: 200, headers: upstream.headers })
      }
      const watched = costWatcher(upstream.body, (cost) => finished(cost))
      return new Response(watched, { status: 200, headers: upstream.headers })
    }
    const data = await upstream.json()
    await recordCost(env.DB, acct.id, usageCost(data?.usage))
    return json(data)
  } finally {
    if (!handedOff) release()
  }
}

const YT_VIDEOS = 'https://www.googleapis.com/youtube/v3/videos'
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const YT_LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/

/** videos.list with the server's key, for at most 50 public video ids. */
async function youtubeVideos(env, url) {
  if (!env.YOUTUBE_API_KEY) return json({ error: 'view counts aren\'t shared on this sync server' }, 503)
  const ids = (url.searchParams.get('id') || '').split(',').filter(Boolean)
  if (ids.length === 0 || ids.length > 50 || !ids.every((id) => VIDEO_ID.test(id))) {
    return json({ error: 'id must be 1 to 50 video ids, comma-separated' }, 400)
  }
  const ask = new URL(YT_VIDEOS)
  ask.searchParams.set('part', 'statistics,snippet,contentDetails')
  ask.searchParams.set('id', ids.join(','))
  const hl = url.searchParams.get('hl') || ''
  if (YT_LANG.test(hl)) ask.searchParams.set('hl', hl)
  ask.searchParams.set('key', env.YOUTUBE_API_KEY)
  const upstream = await fetch(ask)
  // Google's own answer, errors included: the app tells a used-up allowance
  // apart from other refusals by the reason in it.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'content-type': upstream.headers.get('content-type') || 'application/json' },
  })
}

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
const PACK_PART = 1_000_000
const MAX_PACK = 16_000_000
// Every video costs a compressed pack some bytes (its id alone doesn't
// compress); a count far beyond what the bytes could hold is a false one,
// which would otherwise keep every real pack out.
const MIN_BYTES_PER_VIDEO = 8
const PACK_STALE_MS = 30 * 24 * 3600 * 1000

const PACK_PART_RE = /^\d+$/

async function readBodyCapped(request, maxBytes) {
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel('payload too large').catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function matchesIfMatch(header, etag) {
  if (header === null) return true
  const trimmed = header.trim()
  if (trimmed === '*') return true
  return trimmed.split(',').some((tag) => tag.trim() === etag)
}

async function packs(request, env, url, acct) {
  const segments = url.pathname.split('/')
  if (segments.length > 5) return json({ error: 'not found' }, 404)
  const channel = segments[3] || ''
  const part = segments[4]
  if (!CHANNEL_ID.test(channel)) return json({ error: 'not a channel id' }, 400)
  const db = env.DB

  if (request.method === 'GET' && part === undefined) {
    const meta = await db.prepare(`
      SELECT p.videos, p.parts, p.bytes, p.updated_at,
        (SELECT COUNT(*) FROM pack_parts pp WHERE pp.channel_id = p.channel_id) AS actual_parts
      FROM packs p WHERE p.channel_id = ?`).bind(channel).first()
    if (!meta) return json({ error: 'no pack for this channel' }, 404)
    if (meta.actual_parts !== meta.parts) return json({ error: 'pack incomplete' }, 409)
    const etag = `"v-${meta.updated_at}"`
    return json(
      { videos: meta.videos, parts: meta.parts, bytes: meta.bytes, updated_at: meta.updated_at },
      200,
      { etag },
    )
  }
  if (request.method === 'GET') {
    if (!PACK_PART_RE.test(part)) return json({ error: 'no such part' }, 404)
    const n = Number(part)
    if (!Number.isSafeInteger(n) || n < 0) return json({ error: 'no such part' }, 404)
    const row = await db.prepare(`
      SELECT p.parts, p.updated_at,
        (SELECT COUNT(*) FROM pack_parts pp WHERE pp.channel_id = p.channel_id) AS actual_parts,
        pp.data
      FROM packs p
      LEFT JOIN pack_parts pp ON pp.channel_id = p.channel_id AND pp.part = ?2
      WHERE p.channel_id = ?1`).bind(channel, n).first()
    if (!row) return json({ error: 'no such part' }, 404)
    if (row.actual_parts !== row.parts) return json({ error: 'pack incomplete' }, 409)
    const etag = `"v-${row.updated_at}"`
    if (!matchesIfMatch(request.headers.get('if-match'), etag)) {
      return json({ error: 'pack changed' }, 412, { etag })
    }
    if (n >= row.parts || !row.data) return json({ error: 'no such part' }, 404)
    // D1 hands a BLOB back as bytes or as an array of numbers; either makes these.
    return new Response(new Uint8Array(row.data), {
      headers: { 'content-type': 'application/octet-stream', etag },
    })
  }
  if (request.method !== 'PUT' || part !== undefined) return json({ error: 'not found' }, 404)

  const rawVideos = request.headers.get('x-videos')
  const videos = rawVideos !== null && /^\d+$/.test(rawVideos.trim()) ? Number(rawVideos.trim()) : NaN
  if (!Number.isSafeInteger(videos) || videos < 1 || videos * MIN_BYTES_PER_VIDEO > MAX_PACK) {
    return json({ error: 'X-Videos must be how many videos the pack holds' }, 400)
  }
  const rawLength = request.headers.get('content-length')
  if (rawLength !== null) {
    const declared = /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : NaN
    if (!Number.isSafeInteger(declared) || declared < 0) return json({ error: 'invalid content-length' }, 400)
    if (declared > MAX_PACK) return json({ error: 'pack too large' }, 413)
  }
  const body = await readBodyCapped(request, MAX_PACK)
  if (body === null) return json({ error: 'pack too large' }, 413)
  if (body.length < 18 || body[0] !== 0x1f || body[1] !== 0x8b) return json({ error: 'a pack is gzipped' }, 400)
  if (videos * MIN_BYTES_PER_VIDEO > body.length) {
    return json({ error: 'X-Videos must be how many videos the pack holds' }, 400)
  }
  const meta = await db.prepare('SELECT videos, parts, bytes, updated_at FROM packs WHERE channel_id = ?')
    .bind(channel).first()
  if (meta) {
    const stale = Date.now() - meta.updated_at > PACK_STALE_MS
    if (videos < (stale ? Math.floor(meta.videos * 0.9) : meta.videos)) {
      return json({ error: 'the stored pack holds more videos', videos: meta.videos }, 409)
    }
  }
  const updatedAt = Math.max(Date.now(), (meta?.updated_at ?? 0) + 1)
  const parts = Math.ceil(body.length / PACK_PART)
  const statements = [db.prepare('DELETE FROM pack_parts WHERE channel_id = ?').bind(channel)]
  for (let i = 0; i < parts; i++) {
    statements.push(db.prepare('INSERT INTO pack_parts (channel_id, part, data) VALUES (?, ?, ?)')
      .bind(channel, i, body.slice(i * PACK_PART, (i + 1) * PACK_PART)))
  }
  statements.push(db.prepare(`
    INSERT INTO packs (channel_id, videos, parts, bytes, updated_at, account) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (channel_id) DO UPDATE SET videos = excluded.videos, parts = excluded.parts,
      bytes = excluded.bytes, updated_at = excluded.updated_at, account = excluded.account`)
    .bind(channel, videos, parts, body.length, updatedAt, acct.id))
  await db.batch(statements)
  return json({ videos, parts, bytes: body.length }, 200, { etag: `"v-${updatedAt}"` })
}

// ── Managing accounts ────────────────────────────────────────────────

async function isAdmin(request, env) {
  const key = bearer(request)
  if (!env.ADMIN_KEY || key.length < 20) return false
  // Compared as hashes: equal-length strings, so the time taken says nothing.
  return (await sha256(key)) === (await sha256(env.ADMIN_KEY))
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return 'ytf_' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function listAccounts(db) {
  const { results } = await db.prepare(`
    SELECT a.id, a.name, a.created_at, e.email,
      (a.key_hash NOT LIKE 'none:%' OR EXISTS (SELECT 1 FROM keys k WHERE k.account = a.id)) AS signed_in,
      COALESCE(x.allowed, 0) AS ai_allowed, COALESCE(x.cap_usd, 0) AS ai_cap_usd,
      COALESCE(u.cost_usd, 0) AS ai_spent_usd, COALESCE(u.requests, 0) AS ai_requests,
      (SELECT COUNT(*) FROM rows r WHERE r.account = a.id AND r.deleted = 0) AS rows
    FROM accounts a
    LEFT JOIN emails e ON e.account = a.id
    LEFT JOIN ai_access x ON x.account = a.id
    LEFT JOIN ai_usage u ON u.account = a.id AND u.month = ?
    ORDER BY a.created_at`).bind(month()).all()
  return results.map((r) => ({ ...r, ai_allowed: !!r.ai_allowed, signed_in: !!r.signed_in }))
}

async function admin(request, env, url) {
  const db = env.DB
  const id = url.pathname.split('/')[4] || ''
  if (request.method === 'GET' && !id) return json({ accounts: await listAccounts(db), month: month() })
  let body = {}
  if (request.method === 'POST' || request.method === 'PATCH') {
    try { body = await request.json() } catch { return json({ error: 'body is not JSON' }, 400) }
  }
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : undefined
  if (request.method === 'POST' && !id && body.email !== undefined) {
    // A friend, by email: they sign in with Google, so there's no key to show.
    const email = String(body.email).trim().toLowerCase()
    if (!EMAIL.test(email)) return json({ error: 'that isn\'t an email address' }, 400)
    if (await db.prepare('SELECT 1 FROM emails WHERE email = ?').bind(email).first()) {
      return json({ error: `${email} is already on the list` }, 409)
    }
    const cap = body.ai_cap_usd === undefined ? 5 : Number(body.ai_cap_usd)
    if (!(Number.isFinite(cap) && cap >= 0 && cap <= 1000)) return json({ error: 'ai_cap_usd must be between 0 and 1000' }, 400)
    const acct = { id: crypto.randomUUID(), name: name || email, email }
    await db.batch([
      db.prepare('INSERT INTO accounts (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)')
        .bind(acct.id, acct.name, NO_KEY(), Date.now()),
      db.prepare('INSERT INTO emails (email, account) VALUES (?, ?)').bind(email, acct.id),
      db.prepare('INSERT INTO ai_access (account, allowed, cap_usd) VALUES (?, ?, ?)')
        .bind(acct.id, body.ai_allowed === false ? 0 : 1, cap),
    ])
    return json({ ...acct, accounts: await listAccounts(db) }, 201)
  }
  if (request.method === 'POST' && !id) {
    const key = newKey()
    const acct = { id: crypto.randomUUID(), name: name || '' }
    await db.prepare('INSERT INTO accounts (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)')
      .bind(acct.id, acct.name, await sha256(key), Date.now()).run()
    return json({ ...acct, key }, 201)
  }
  if (!id || !(await db.prepare('SELECT 1 FROM accounts WHERE id = ?').bind(id).first())) {
    return json({ error: 'no such account' }, 404)
  }
  if (request.method === 'PATCH') {
    if (body.email !== undefined) {
      // Attach a Google email to an account, a key-made one included, so
      // signing in with Google lands in it; empty detaches it. Its keys stay.
      const email = String(body.email || '').trim().toLowerCase()
      if (email && !EMAIL.test(email)) return json({ error: 'that isn\'t an email address' }, 400)
      const holder = email && await db.prepare('SELECT account FROM emails WHERE email = ?').bind(email).first()
      if (holder && holder.account !== id) return json({ error: `${email} belongs to another account` }, 409)
      const steps = [db.prepare('DELETE FROM emails WHERE account = ?').bind(id)]
      if (email) steps.push(db.prepare('INSERT INTO emails (email, account) VALUES (?, ?)').bind(email, id))
      await db.batch(steps)
    }
    if (name !== undefined) await db.prepare('UPDATE accounts SET name = ? WHERE id = ?').bind(name, id).run()
    if (body.ai_allowed !== undefined || body.ai_cap_usd !== undefined) {
      const cap = body.ai_cap_usd === undefined ? null : Number(body.ai_cap_usd)
      if (cap !== null && !(Number.isFinite(cap) && cap >= 0 && cap <= 1000)) {
        return json({ error: 'ai_cap_usd must be between 0 and 1000' }, 400)
      }
      await db.prepare(`
        INSERT INTO ai_access (account, allowed, cap_usd) VALUES (?1, COALESCE(?2, 0), COALESCE(?3, 0))
        ON CONFLICT (account) DO UPDATE SET
          allowed = COALESCE(?2, allowed), cap_usd = COALESCE(?3, cap_usd)`)
        .bind(id, body.ai_allowed === undefined ? null : (body.ai_allowed ? 1 : 0), cap).run()
    }
    return json({ accounts: await listAccounts(db) })
  }
  if (request.method === 'DELETE') {
    await db.batch([
      db.prepare('DELETE FROM rows WHERE account = ?').bind(id),
      db.prepare('DELETE FROM ai_access WHERE account = ?').bind(id),
      db.prepare('DELETE FROM ai_usage WHERE account = ?').bind(id),
      db.prepare('DELETE FROM emails WHERE account = ?').bind(id),
      db.prepare('DELETE FROM keys WHERE account = ?').bind(id),
      db.prepare('DELETE FROM logins WHERE account = ?').bind(id),
      db.prepare('DELETE FROM accounts WHERE id = ?').bind(id),
    ])
    return json({ deleted: id, accounts: await listAccounts(db) })
  }
  return json({ error: 'not found' }, 404)
}

// ── Signing in with Google ────────────────────────────────────────────

const LOGIN_TTL = 10 * 60 * 1000
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token'

const callbackUrl = (url) => `${url.origin}/v1/auth/google/callback`

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
function page(title, text, status = 200) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>YT Feed</title><body style="font:16px system-ui;background:#0f0f0f;color:#eee;display:grid;place-items:center;min-height:90vh;margin:0">
<div style="max-width:420px;padding:24px"><h2 style="margin:0 0 8px">${escape(title)}</h2><p style="color:#aaa;line-height:1.5">${escape(text)}</p></div>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

/** The claims in an ID token Google sent straight back over TLS, which is
 *  all the checking such a token needs (Google's own advice). */
function idClaims(token) {
  const part = String(token || '').split('.')[1] || ''
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
  try {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch { return {} }
}

async function googleBegin(request, env, url) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({ error: 'Google sign-in isn\'t set up on this sync server' }, 503)
  }
  let body
  try { body = await request.json() } catch { return json({ error: 'body is not JSON' }, 400) }
  const challenge = String(body.challenge || '')
  if (!/^[0-9a-f]{64}$/.test(challenge)) return json({ error: 'challenge must be a SHA-256, in hex' }, 400)
  const db = env.DB
  await db.prepare('DELETE FROM logins WHERE created_at < ?').bind(Date.now() - LOGIN_TTL).run()
  const login = crypto.randomUUID()
  const state = newKey().slice(4)
  await db.prepare('INSERT INTO logins (id, state, challenge, created_at) VALUES (?, ?, ?, ?)')
    .bind(login, state, challenge, Date.now()).run()
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: callbackUrl(url), response_type: 'code',
    scope: 'openid email', state, prompt: 'select_account',
  })
  return json({ login, url: `${GOOGLE_AUTH}?${q}` })
}

async function googleCallback(env, url) {
  const db = env.DB
  const state = url.searchParams.get('state') || ''
  const login = state && await db.prepare(
    'SELECT id FROM logins WHERE state = ? AND created_at >= ? AND account IS NULL AND refused = 0',
  ).bind(state, Date.now() - LOGIN_TTL).first()
  if (!login) return youtubeCallback(env, url, state)
  if (url.searchParams.get('error') || !url.searchParams.get('code')) {
    await db.prepare('UPDATE logins SET refused = 1 WHERE id = ? AND account IS NULL AND refused = 0')
      .bind(login.id).run()
    return page('Not signed in', 'Google sign-in was cancelled. You can close this tab.', 400)
  }
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: url.searchParams.get('code'), client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: callbackUrl(url), grant_type: 'authorization_code',
    }),
  })
  const claims = res.ok ? idClaims((await res.json()).id_token) : {}
  const email = String(claims.email || '').toLowerCase()
  const issuer = ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)
  if (!res.ok || !issuer || claims.aud !== env.GOOGLE_CLIENT_ID || claims.email_verified !== true || !email) {
    await db.prepare('UPDATE logins SET refused = 1 WHERE id = ? AND account IS NULL AND refused = 0')
      .bind(login.id).run()
    return page('Couldn\'t sign in', 'Google didn\'t confirm an email address. Try again from YT Feed.', 400)
  }
  const listed = await db.prepare('SELECT account FROM emails WHERE email = ?').bind(email).first()
  const updated = await db.prepare(
    'UPDATE logins SET email = ?, account = ?, refused = ? WHERE id = ? AND account IS NULL AND refused = 0',
  ).bind(email, listed?.account ?? null, listed ? 0 : 1, login.id).run()
  if (!updated.meta?.changes) {
    return page('That sign-in expired', 'Go back to YT Feed and start again.', 400)
  }
  if (!listed) {
    return page('Not on the list', `${email} hasn't been added to this sync server. Ask the person who runs it to add this address, then sign in again.`, 403)
  }
  return page('Signed in', `Signed in as ${email}. Go back to YT Feed; you can close this tab.`)
}

async function googleFinish(request, env) {
  let body
  try { body = await request.json() } catch { return json({ error: 'body is not JSON' }, 400) }
  const db = env.DB
  const row = await db.prepare('SELECT * FROM logins WHERE id = ? AND created_at >= ?')
    .bind(String(body.login || ''), Date.now() - LOGIN_TTL).first()
  if (!row || row.challenge !== await sha256(String(body.verifier || ''))) {
    return json({ error: 'no such sign-in, or it expired' }, 404)
  }
  if (row.refused) {
    const claimed = await db.prepare('DELETE FROM logins WHERE id = ? AND refused = 1').bind(row.id).run()
    if (claimed.meta?.changes !== 1) return json({ error: 'no such sign-in, or it expired' }, 404)
    return json({ error: row.email ? `${row.email} isn't on this sync server's list` : 'sign-in was cancelled', email: row.email }, 403)
  }
  if (!row.account) return json({ pending: true }, 202)
  // Atomically claim the login before minting a key so concurrent finish calls
  // can never both succeed.
  const claimed = await db.prepare('DELETE FROM logins WHERE id = ? AND account IS NOT NULL AND refused = 0')
    .bind(row.id).run()
  if (claimed.meta?.changes !== 1) {
    return json({ error: 'no such sign-in, or it expired' }, 404)
  }
  const acct = await db.prepare('SELECT name FROM accounts WHERE id = ?').bind(row.account).first()
  if (!acct) return json({ error: 'no such sign-in, or it expired' }, 404)
  const key = newKey()
  await db.prepare('INSERT INTO keys (hash, account, created_at) VALUES (?, ?, ?)')
    .bind(await sha256(key), row.account, Date.now()).run()
  return json({ key, name: acct.name || row.email, email: row.email })
}

// ── Connect YouTube ──
//
// A Mac reads its person's own subscriptions and playlists with their own
// permission, asked for through this server's Google client: Macs carry no
// Google client of their own. The Mac starts it with its sync key, Google
// sends the browser back to the same callback as signing in, and the access
// token waits for that account's Mac to collect it, once. It lasts an hour and
// can't be renewed: no refresh token is asked for, so nothing here can read
// anyone's YouTube account after that hour.

const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly'

async function youtubeLinkBegin(env, url, acct) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({ error: 'Google sign-in isn\'t set up on this sync server' }, 503)
  }
  const db = env.DB
  await db.prepare('DELETE FROM youtube_links WHERE created_at < ?').bind(Date.now() - LOGIN_TTL).run()
  const link = crypto.randomUUID()
  const state = newKey().slice(4)
  await db.prepare('INSERT INTO youtube_links (id, state, account, created_at) VALUES (?, ?, ?, ?)')
    .bind(link, state, acct.id, Date.now()).run()
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: callbackUrl(url), response_type: 'code',
    scope: YOUTUBE_SCOPE, state, access_type: 'online', prompt: 'select_account consent',
  })
  return json({ link, url: `${GOOGLE_AUTH}?${q}` })
}

async function youtubeCallback(env, url, state) {
  const db = env.DB
  const link = state && await db.prepare(
    'SELECT id FROM youtube_links WHERE state = ? AND created_at >= ? AND token IS NULL AND refused IS NULL',
  ).bind(state, Date.now() - LOGIN_TTL).first()
  if (!link) return page('That sign-in expired', 'Go back to YT Feed and start again.', 400)
  const refuse = async (why, title, text) => {
    await db.prepare(
      'UPDATE youtube_links SET refused = ? WHERE id = ? AND token IS NULL AND refused IS NULL',
    ).bind(why, link.id).run()
    return page(title, text, 400)
  }
  if (url.searchParams.get('error') || !url.searchParams.get('code')) {
    return refuse('cancelled', 'Not connected', 'Connecting YouTube was cancelled. You can close this tab.')
  }
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: url.searchParams.get('code'), client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: callbackUrl(url), grant_type: 'authorization_code',
    }),
  })
  const got = res.ok ? await res.json() : {}
  if (!got.access_token) {
    return refuse('failed', 'Couldn\'t connect', 'Google didn\'t answer as expected. Try again from YT Feed.')
  }
  // Google lets people untick what an app asks for.
  if (!String(got.scope || '').split(' ').includes(YOUTUBE_SCOPE)) {
    return refuse('no_youtube', 'YouTube wasn\'t ticked',
      'YT Feed needs to see your YouTube account to bring in your subscriptions and playlists. Start again from YT Feed and leave that box ticked.')
  }
  const lasts = Math.min(Number(got.expires_in) || 3600, 3600)
  const updated = await db.prepare(
    'UPDATE youtube_links SET token = ?, expires_at = ? WHERE id = ? AND token IS NULL AND refused IS NULL',
  ).bind(got.access_token, Date.now() + lasts * 1000, link.id).run()
  if (!updated.meta?.changes) {
    return page('That sign-in expired', 'Go back to YT Feed and start again.', 400)
  }
  return page('YouTube connected', 'Go back to YT Feed: your subscriptions are on their way. You can close this tab.')
}

async function youtubeLinkFinish(env, url, acct) {
  const db = env.DB
  const id = url.pathname.split('/')[4] || ''
  const row = await db.prepare('SELECT * FROM youtube_links WHERE id = ? AND account = ? AND created_at >= ?')
    .bind(id, acct.id, Date.now() - LOGIN_TTL).first()
  if (!row) return json({ error: 'no such connection, or it expired' }, 404)
  if (!row.token && !row.refused) return json({ pending: true }, 202)
  const claimed = await db.prepare(
    'DELETE FROM youtube_links WHERE id = ? AND account = ? AND (token IS NOT NULL OR refused IS NOT NULL)',
  ).bind(row.id, acct.id).run()
  if (claimed.meta?.changes !== 1) {
    return json({ error: 'no such connection, or it expired' }, 404)
  }
  if (row.refused) return json({ error: row.refused }, 403)
  return json({ token: row.token, expires_in: Math.max(0, Math.floor((row.expires_at - Date.now()) / 1000)) })
}

/** The change as stored, or a reason it can't be. */
function checkChange(c) {
  if (!c || typeof c !== 'object') return 'not an object'
  if (typeof c.tbl !== 'string' || !NAME.test(c.tbl)) return 'bad tbl'
  if (typeof c.key !== 'string' || !c.key || c.key.length > 500) return 'bad key'
  if (!Number.isSafeInteger(c.updated_at) || c.updated_at <= 0) return 'bad updated_at'
  const deleted = c.deleted ? 1 : 0
  const data = deleted ? null : JSON.stringify(c.data ?? null)
  if (!deleted && (c.data === null || typeof c.data !== 'object')) return 'bad data'
  const dataBytes = data ? encoder.encode(data).byteLength : 0
  if (dataBytes > MAX_ROW_BYTES) return 'row too large'
  const bytes = dataBytes + encoder.encode(c.key).byteLength
  return { tbl: c.tbl, key: c.key, data, updated_at: c.updated_at, deleted, bytes }
}

async function push(request, db, acct) {
  let body
  try { body = await request.json() } catch { return json({ error: 'body is not JSON' }, 400) }
  const changes = Array.isArray(body?.changes) ? body.changes : null
  if (!changes) return json({ error: 'changes must be a list' }, 400)
  if (changes.length > MAX_PUSH) return json({ error: `at most ${MAX_PUSH} changes a request` }, 413)
  const rows = []
  let totalBytes = 0
  for (const [i, c] of changes.entries()) {
    const row = checkChange(c)
    if (typeof row === 'string') return json({ error: `change ${i}: ${row}` }, 400)
    totalBytes += row.bytes
    if (totalBytes > MAX_PUSH_BYTES) return json({ error: `push exceeds ${MAX_PUSH_BYTES} bytes` }, 413)
    rows.push(row)
  }
  // One transaction (a D1 batch). Each statement numbers its row one past the
  // account's newest, so two Macs pushing at once still get distinct, ordered
  // numbers. A change older than what's stored is dropped, and keeps no number.
  const upsert = db.prepare(`
    INSERT INTO rows (account, tbl, row_key, data, updated_at, deleted, seq)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT COALESCE(MAX(seq), 0) + 1 FROM rows WHERE account = ?1))
    ON CONFLICT (account, tbl, row_key) DO UPDATE SET
      data = excluded.data, updated_at = excluded.updated_at,
      deleted = excluded.deleted, seq = excluded.seq
    WHERE excluded.updated_at > rows.updated_at`)
  const results = rows.length
    ? await db.batch(rows.map((r) => upsert.bind(acct.id, r.tbl, r.key, r.data, r.updated_at, r.deleted)))
    : []
  let accepted = 0
  const rejected = []
  for (let i = 0; i < results.length; i++) {
    if (results[i].meta?.changes) {
      accepted += results[i].meta.changes
    } else {
      rejected.push({ tbl: rows[i].tbl, key: rows[i].key })
    }
  }
  const top = await db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM rows WHERE account = ?').bind(acct.id).first()
  return json(rejected.length ? { accepted, cursor: top.seq, rejected } : { accepted, cursor: top.seq })
}

async function pull(url, db, acct) {
  const since = Number(url.searchParams.get('since') || 0)
  const limit = Math.min(Number(url.searchParams.get('limit') || MAX_PULL), MAX_PULL)
  if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    return json({ error: 'bad since or limit' }, 400)
  }
  const { results } = await db.prepare(
    `SELECT tbl, row_key AS key, data, updated_at, deleted, seq FROM rows
     WHERE account = ? AND seq > ? ORDER BY seq LIMIT ?`,
  ).bind(acct.id, since, limit + 1).all()
  const more = results.length > limit
  const page = results.slice(0, limit)
  return json({
    changes: page.map((r) => ({
      tbl: r.tbl, key: r.key, updated_at: r.updated_at, deleted: !!r.deleted,
      data: r.data === null ? null : JSON.parse(r.data), seq: r.seq,
    })),
    cursor: page.length ? page[page.length - 1].seq : since,
    more,
  })
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`
    if (route === 'GET /') return json({ service: 'yt-feed-sync' })
    if (route === 'POST /v1/auth/google/begin') return googleBegin(request, env, url)
    if (route === 'GET /v1/auth/google/callback') return googleCallback(env, url)
    if (route === 'POST /v1/auth/google/finish') return googleFinish(request, env)
    if (url.pathname.startsWith('/v1/admin/accounts')) {
      if (!(await isAdmin(request, env))) return json({ error: 'not the admin key' }, 401)
      return admin(request, env, url)
    }
    const isPacks = url.pathname.startsWith('/v1/packs/')
    const isLink = /^\/v1\/youtube\/link\/[^/]+$/.test(url.pathname) && request.method === 'GET'
    if (!isPacks && !isLink && !['POST /v1/youtube/link', 'POST /v1/push', 'GET /v1/pull', 'GET /v1/me', 'POST /v1/ai/chat/completions', 'GET /v1/youtube/videos'].includes(route)) {
      return json({ error: 'not found' }, 404)
    }
    const acct = await account(request, env.DB)
    if (!acct) return json({ error: 'unknown sync key' }, 401)
    if (isPacks) return packs(request, env, url, acct)
    if (route === 'POST /v1/youtube/link') return youtubeLinkBegin(env, url, acct)
    if (isLink) return youtubeLinkFinish(env, url, acct)
    if (route === 'GET /v1/me') {
      return json({
        account: acct.id, name: acct.name, ai: await aiStanding(env.DB, acct.id, env), youtube: !!env.YOUTUBE_API_KEY,
      })
    }
    if (route === 'GET /v1/youtube/videos') return youtubeVideos(env, url)
    if (route === 'POST /v1/ai/chat/completions') return ai(request, env, ctx, acct)
    if (route === 'POST /v1/push') return push(request, env.DB, acct)
    return pull(url, env.DB, acct)
  },
}
