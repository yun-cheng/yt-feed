// The update manifest for a release, signed: run by the release workflow.
//
//   MAC_UPDATE_KEY=<private key PEM> node scripts/sign-update.mjs \
//     --zip yt-feed-2026.12.17.zip --name 2026.12.17 --version 2026.12.17 \
//     --url https://github.com/<owner>/<repo>/releases/download/mac-v2026.12.17/yt-feed-2026.12.17.zip
//
// Prints latest-mac.json; updates.js says what the app does with it.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { parseArgs } from 'node:util'
import updates from '../updates.js'

const { values } = parseArgs({
  options: { zip: { type: 'string' }, name: { type: 'string' }, version: { type: 'string' }, url: { type: 'string' } },
})
for (const k of ['zip', 'name', 'version', 'url']) {
  if (!values[k]) { console.error(`--${k} is missing`); process.exit(2) }
}
const key = process.env.MAC_UPDATE_KEY
if (!key) { console.error('MAC_UPDATE_KEY is not set'); process.exit(2) }

const bytes = fs.readFileSync(values.zip)
const manifest = updates.signManifest({
  name: values.name,
  version: values.version,
  url: values.url,
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
}, key)

// It has to verify with the key the app carries, or every installed copy would
// refuse it: a release signed with another key is caught here, not by users.
const pub = fs.readFileSync(new URL('../update-key.pem', import.meta.url), 'utf8')
if (!updates.verifyManifest(manifest, pub)) {
  console.error('the manifest doesn\'t verify with desktop/update-key.pem: MAC_UPDATE_KEY is another key')
  process.exit(1)
}
console.log(JSON.stringify(manifest, null, 2))
