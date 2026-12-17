// Make the key the Mac app's updates are signed with. Once, by the repository's
// owner, from the repository:
//
//   node desktop/scripts/update-key.mjs
//
// The private half goes straight into the repository's MAC_UPDATE_KEY secret
// (through `gh secret set`, on its stdin), so it's never written to disk or
// shown. The public half is written to desktop/update-key.pem, which every
// build of the app carries: commit it.
//
// Replacing the key (--replace) strands every installed copy: they only trust
// the key they were built with, so each needs one install by hand.

import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'

const pubFile = new URL('../update-key.pem', import.meta.url)
if (fs.existsSync(pubFile) && !process.argv.includes('--replace')) {
  console.error('desktop/update-key.pem exists already. Installed copies trust that key;')
  console.error('to replace it anyway (each copy then needs one install by hand), add --replace.')
  process.exit(1)
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
execFileSync('gh', ['secret', 'set', 'MAC_UPDATE_KEY'], {
  input: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  stdio: ['pipe', 'inherit', 'inherit'],
})
fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }))
console.log('Saved the private key as the MAC_UPDATE_KEY secret, and the public key as desktop/update-key.pem.')
console.log('Commit desktop/update-key.pem: releases built from then on can update themselves.')
