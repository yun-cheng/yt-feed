// The packaging script's pure parts (scripts/build-resources.mjs).

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

test('the app is built without the Google client only a maintenance script uses', async () => {
  const { appRequirements } = await import('../scripts/build-resources.mjs')
  const reqs = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'requirements.txt'), 'utf8')
  const kept = appRequirements(reqs)
  assert.doesNotMatch(kept, /google-api-python-client/)
  for (const name of ['fastapi', 'uvicorn', 'yt-dlp', 'google-auth', 'google-auth-oauthlib']) {
    assert.match(kept, new RegExp(`^${name}`, 'm'), name)
  }
})

test("the backend app never imports it, which is what makes leaving it out safe", () => {
  const appDir = path.join(__dirname, '..', '..', 'backend', 'app')
  const files = fs.readdirSync(appDir, { recursive: true }).filter((f) => f.endsWith('.py'))
  for (const f of files) {
    assert.doesNotMatch(fs.readFileSync(path.join(appDir, f), 'utf8'), /googleapiclient/, f)
  }
})

test('packaged resources include every file player.js expects in the player extension', async () => {
  const { PLAYER_FILES } = await import('../scripts/build-resources.mjs')
  const { SOURCES } = require('../player')
  assert.deepEqual(PLAYER_FILES, SOURCES)
  const extDir = path.join(__dirname, '..', '..', 'extension')
  for (const name of PLAYER_FILES) {
    assert.ok(fs.existsSync(path.join(extDir, name)), `extension/${name} exists`)
  }
})
