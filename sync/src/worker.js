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
 *   GET  /v1/me                                          -> { account, name }
 *
 * Every request carries `Authorization: Bearer <sync key>`. Keys are made with
 * scripts/new-account.mjs; the database keeps only their SHA-256.
 */

const MAX_PUSH = 200
const MAX_PULL = 500
// A row is a watch position or a playlist entry; the largest is a translated
// caption track. Far above that, and well under D1's own 2MB.
const MAX_ROW_BYTES = 1_000_000
const NAME = /^[a-z_]{1,40}$/

export async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

async function account(request, db) {
  const header = request.headers.get('authorization') || ''
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (key.length < 20) return null
  return db.prepare('SELECT id, name FROM accounts WHERE key_hash = ?').bind(await sha256(key)).first()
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
  if (data && data.length > MAX_ROW_BYTES) return 'row too large'
  return { tbl: c.tbl, key: c.key, data, updated_at: c.updated_at, deleted }
}

async function push(request, db, acct) {
  let body
  try { body = await request.json() } catch { return json({ error: 'body is not JSON' }, 400) }
  const changes = Array.isArray(body?.changes) ? body.changes : null
  if (!changes) return json({ error: 'changes must be a list' }, 400)
  if (changes.length > MAX_PUSH) return json({ error: `at most ${MAX_PUSH} changes a request` }, 413)
  const rows = []
  for (const [i, c] of changes.entries()) {
    const row = checkChange(c)
    if (typeof row === 'string') return json({ error: `change ${i}: ${row}` }, 400)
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
  const accepted = results.reduce((n, r) => n + (r.meta?.changes || 0), 0)
  const top = await db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM rows WHERE account = ?').bind(acct.id).first()
  return json({ accepted, cursor: top.seq })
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
  async fetch(request, env) {
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`
    if (route === 'GET /') return json({ service: 'yt-feed-sync' })
    if (!['POST /v1/push', 'GET /v1/pull', 'GET /v1/me'].includes(route)) {
      return json({ error: 'not found' }, 404)
    }
    const acct = await account(request, env.DB)
    if (!acct) return json({ error: 'unknown sync key' }, 401)
    if (route === 'GET /v1/me') return json({ account: acct.id, name: acct.name })
    if (route === 'POST /v1/push') return push(request, env.DB, acct)
    return pull(url, env.DB, acct)
  },
}
