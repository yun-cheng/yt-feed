// The player half of the Chrome extension, built into the app.
//
// In a browser, the extension does three things to the watch page's player:
// hides YouTube's overlays so the app's own bar sits on bare video (embed.css),
// boosts the volume past 100% (embed-boost.js), and tells the app both are there
// (marker.js) — which the app has to know before its first player is built,
// because whether it draws its own bar is baked into the player's URL.
//
// The window can't install a Chrome extension, but Electron runs an extension's
// content scripts with the same timing (document_start, in YouTube's frames).
// So the app loads a small one of its own, made at launch from the extension's
// own files: one copy of the stylesheet and the boost script, used by both.

const fs = require('node:fs')
const path = require('node:path')

/** The extension's files this one is made from. */
const SOURCES = ['embed.css', 'embed-boost.js', 'embed-quality.js']

const EMBEDS = ['https://www.youtube.com/embed/*', 'https://www.youtube-nocookie.com/embed/*']

function manifest() {
  return {
    manifest_version: 3,
    name: 'YT Feed player',
    version: '1.0.0',
    description: "The extension's player half, built into the Mac app.",
    content_scripts: [
      { matches: EMBEDS, all_frames: true, run_at: 'document_start',
        css: ['embed.css'], js: ['embed-boost.js'] },
      { matches: EMBEDS, all_frames: true, run_at: 'document_start',
        world: 'MAIN', js: ['embed-quality.js'] },
      // The app's own pages. Only ever loaded from this Mac, so any port.
      { matches: ['http://localhost/*', 'http://127.0.0.1/*'], all_frames: false,
        run_at: 'document_start', js: ['marker.js'] },
    ],
  }
}

// The extension's marker.js also hands its worker the app's address and an API
// key, for the buttons on youtube.com. Here the window IS the app, so all that
// is left is the flag (see frontend/src/lib/ext.ts).
const MARKER = `// Tells the app the clean player is in place (see frontend/src/lib/ext.ts).
document.documentElement.dataset.ytfeedEmbedClean = '1'
`

/** Write the extension into `outDir`, fresh, from the files in `sourceDir`. */
function buildPlayerExtension({ sourceDir, outDir }) {
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  for (const name of SOURCES) fs.copyFileSync(path.join(sourceDir, name), path.join(outDir, name))
  fs.writeFileSync(path.join(outDir, 'marker.js'), MARKER)
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest(), null, 2))
  return outDir
}

module.exports = { SOURCES, manifest, buildPlayerExtension }
