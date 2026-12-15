// Make a sync account: one per person, used on all of that person's Macs.
//
//   npm run account -- "Zeke"            on your Cloudflare database
//   npm run account -- "Zeke" --local    on the one `npm run dev` serves
//
// Prints the sync key once. It goes into each Mac's Settings → Connections →
// Sync key; the database keeps only its SHA-256, so a lost key means a new
// account (and a fresh sync), not a recovered one.

import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'

export function newAccount(name) {
  const key = `ytf_${randomBytes(32).toString('base64url')}`
  const id = randomUUID()
  const hash = createHash('sha256').update(key).digest('hex')
  const quoted = String(name).replaceAll("'", "''")
  const sql = `INSERT INTO accounts (id, name, key_hash, created_at) VALUES ('${id}', '${quoted}', '${hash}', ${Date.now()})`
  return { id, key, hash, sql }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const args = process.argv.slice(2)
  const local = args.includes('--local')
  const name = args.find((a) => !a.startsWith('--')) || ''
  const { key, sql } = newAccount(name)
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'ytfeed-sync', local ? '--local' : '--remote', '--command', sql],
    { stdio: ['ignore', 'ignore', 'inherit'] })
  console.log(`Sync account made${name ? ` for ${name}` : ''}. Its key, shown this once:\n\n  ${key}\n`)
  console.log('Paste it into Settings → Connections → Sync key on each Mac.')
}
