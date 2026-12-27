# Frontend — YT Feed

A single-page React app that renders the ranked feed, channel/playlist pages,
search, and downloads. Its signature feature is the **hover preview**: hovering a
card plays the real YouTube video (muted) inline with custom captions and
scrubbing.

---

## Stack

| Concern | Choice |
|---|---|
| UI | **React 19** + **TypeScript** |
| Build/dev | **Vite 6** (`@vitejs/plugin-react`) |
| Styling | **Tailwind CSS v4** (via `@tailwindcss/vite`, no config file) |
| Video preview | **YouTube IFrame Player API** (loaded on demand) |
| Tests | **Vitest** + **Testing Library** (jsdom) |
| Routing | none — hand-rolled on the **History API** (see below) |

Dependencies: [`package.json`](package.json).

---

## Run

```bash
cd frontend
npm install
npm run dev        # Vite dev server on :5173
```

The dev server proxies `/api` → `http://localhost:8000` (see
[`vite.config.ts`](vite.config.ts)), so the backend must be running for data.

```bash
npm run build      # tsc typecheck, then vite build → dist/
npm run preview    # serve the production build
npm test           # vitest run
npm run test:e2e   # Playwright in headless Chrome, on its own app (see Tests)
```

---

## How it's built

### Entry

`main.tsx` mounts `<App/>` inside an `ErrorBoundary` and `StrictMode`, and pulls
in `index.css` (Tailwind + a few custom keyframes/utilities).

The tab icon is `public/favicon.svg`, the sidebar's `LogoMark` drawn the same:
an emerald play button with a black triangle, not YouTube's red and white, so a
tab of this app doesn't pass for a YouTube one. The colour lives in both files
(`LOGO_COLOR` in `Sidebar.tsx`); change them together.

### Theme (`lib/theme.ts`, `index.css`)

Dark or light, chosen by the `theme` setting (Settings → Appearance), or
`system` to follow the device and switch when it does. Dark is the default.

- **Every color is a variable.** Components never write a hex value: the
  neutrals are `shade-*`, named for their dark-theme value (`bg-shade-27` is
  #272727 in the dark theme), and the colors are `tint-*`, named the same way.
  `index.css` gives each one a value per theme, under `[data-theme]`, and the
  light scale runs the other way, so a class keeps its role in both:
  `text-shade-aa` is secondary text on either page. Tailwind's `white` and
  `black` swap in the light theme, which turns the `bg-white/10` hovers, the
  `ring-white/10` edges and the white active chip into their light versions
  with no change to the components. The palette's pale text shades
  (`text-blue-400`, `text-amber-300`…) take their deep counterparts there.
- **Nothing you read is dimmer than `shade-99`.** That is 4.5:1 or better on
  the page, its panels and its chips in both themes; anything longer than a
  label, like a channel's description, takes `shade-aa` or brighter. Dimmer
  is only for what isn't read: disabled controls, `·` separators, empty-state
  icons.
- **Anything over a picture stays dark.** A thumbnail, the player and
  everything drawn on them (badges, captions, controls, the panel on the video)
  carry `data-theme="dark"`, which puts that subtree back on the dark values.
  A new surface over a video wants the same attribute on its container. The
  `scrim` color is black in both, for dialog backdrops.
- **Applied before the first paint.** The setting arrives with
  `/api/settings`, after the page has drawn once, so `lib/theme.ts` keeps a
  copy in localStorage and `index.html`'s inline script applies it at load. A
  live switch holds transitions off for the one style recalculation, so the
  page changes all at once rather than fading across element by element.
- **`test/theme.test.ts`** fails on a hex value in a class, and on a token no
  theme defines, which Tailwind would otherwise answer with no rule at all.

### `App.tsx` is the hub

There is **no router library**. `App.tsx` holds essentially all page state and
does client-side routing itself:

- A `Page` union — `'feed' | 'channel' | 'channels' | 'playlist' | 'playlists' |
  'downloads' | 'search' | 'watchlater' | 'imported' | 'history' | 'local' |
  'localfolder'`. Note there is deliberately
  **no `'watch'`** — `/watch/:id` is an overlay, not a page (see below), and
  `/local/:folderId/:videoId` is the same arrangement over a folder page.
- On navigation it calls `history.pushState` with a URL built by `buildPath(...)`;
  a `popstate` listener parses the URL back into state, so **back/forward work**
  and every view is deep-linkable.
- **Every filter and sort is in the URL**, so a refresh — or a pasted link —
  restores the exact view: `tags`, `age`, `sort`, `shorts`,
  `watch`, `label` (a channel's topic chip), `hidden` (show hidden channels),
  and `q` — the search on `/search`, and the same search confined to one channel
  on a channel page. See "URL state" below.
- Data is fetched from `/api/*` into React state (`fetchFeed`, `fetchTags`, …);
  the feed is paged by `offset`/`limit` with a load-more trigger (`loadMoreFeed`).
  Every call goes through `apiFetch` (`lib/api.ts`) — a drop-in `fetch` wrapper
  that shows an error toast on a failed request, so nothing fails silently.
  High-frequency background calls (hover captions/storyboards, the topic-build
  poll) opt out with `{ quiet: true }`.

### Language (`lib/i18n.ts`, `locales/`)

The app's own text comes in English, 繁體中文 (Taiwan), 日本語, 한국어, ไทย and
Tiếng Việt, chosen by the `app_language` setting (Settings → Language); `auto`
takes the first language the browser lists that the app has (any Chinese reads
繁體中文), or English.

- **Keyed by the English.** A message is written as `t('Watch later')`, so the
  source reads as it always did and English needs no table: a string missing
  from a table in `locales/` shows in English. `{name}` placeholders are filled
  from the second argument. `tn(n, '{n} video', '{n} videos')` picks a count's
  form; `tc('sort', 'Watched')` is for English that means two things (a sort
  order on History, a watch status elsewhere) and looks up `sort|Watched` first.
- **Module state, and a remount to change it.** `t` is called from plain
  helpers (`timeAgo`, `rangeLabel`, `formatCount`) as well as components, so
  the language is a module variable rather than context. `DefaultsLoader` keys
  the app by it, and saving a new language remounts everything below — the URL
  brings you back to the same page. The last language used is kept in
  localStorage, so the sign-in screen and the loading screen are already in it.
- **Call `t` when rendering, never at module load.** A constant built with `t`
  at import time is frozen in whatever language was current then. Lists of
  options (sorts, watch statuses, lengths, page names, tag groups) keep their
  English labels and are translated where they're drawn; since the catalogue
  test can't see those keys in a `t('…')` call, `locales/dynamic.ts` lists them,
  along with the settings spec's labels and descriptions, which arrive from the
  backend in English.
- **Numbers and times.** In Chinese, counts use 萬 and 億 (35.6萬) the way
  YouTube writes them there; the other languages take their short forms from
  `Intl`'s compact notation (35.6万, 35.6만, 12 Tr). One decimal at most, and
  none when it's a 0: 168K and 168萬, as `Intl` writes them too. Dates format for the
  language's locale (`locale()`: `zh-TW`, `ja-JP`…). The time slider's ticks
  use a short form (1月, 1สป, 1tu) to fit between their neighbours, and its
  heading the long one (過去 1 個月). A new tick label is worth checking at
  desktop width: the last tick is right-aligned against a centred one, so a
  long word for "all" runs into "1y" — Thai says ตลอด and Vietnamese hết there
  for that reason.
- **The catalogue test** (`test/i18n.test.ts`) scans the source for every
  `t('…')` / `tn(…)` and fails, for each language, on one with no entry, on
  an entry nothing uses any more, and on a translation that drops one of its
  English's placeholders.

What stays English: text the backend writes (error details, the archive
status line, notification bodies), YouTube's own data, and your tag names.

### URL state

Pages keep **separate** sort / window / watch-status state — a channel page's
sort isn't the feed's — but the URL carries **one** `sort`, `age` and `watch`.
The page being shown owns them; every other page's copy sits at its own default.
`lib/pageDefaults.ts` holds those defaults, and the `USES_*` sets say which
controls a page actually has, so a param a page can't change is never written.

The defaults come in two layers. `BUILT_IN_DEFAULTS` is the app's table, argued
for entry by entry. Over it sit your overrides, the `page_defaults` setting
edited under **Settings → Pages**. Only the fields you changed are stored, so a
page you never touched follows the built-in value. `defaultsFor(page)` reads the
two together, and everything else asks it: the URL's omit-if-default rule, a
cold load, the resets on arriving at a channel / History / a playlist, Home,
and a preset coming off.

- **Loaded before the first render.** `DefaultsLoader` (inside `SignInGate`)
  fetches `/api/settings` and installs the overrides before `App` mounts. `App`
  reads the URL into state on that first render, and a param equal to the
  default is absent from the URL, so the default decides what a plain link means.
  A failed read falls back to the built-ins.
- **Applied the moment you save.** Every page's view stays live until you change
  it, so `applyPageDefaults` resets the view of each page whose default moved,
  plus the feed's watch selection if its default moved. Watch Later and Imported
  share that selection, so they have no watch default of their own
  (`SHARES_FEED_WATCH`); the editor says so rather than offering one.
- **The editor** (`PageDefaultsEditor`) reuses each page's own `TimeSortControls`
  (`stacked` for the narrow column) and saves once per pause while you drag.
  Setting a field back to its built-in value removes the override
  (`withDefault`).

Each page's pair lives in one `views` record keyed by page (`PageView = {age,
sort}`), rather than a `useState` per page per control. The bar reads
`views[page]`, so adding a page's controls is a row in a table instead of two
more pieces of state and two more branches in the ternary that used to pick
between them. A channel page grows one more pill, **Relevance**, while a search
is narrowing it — Meilisearch's own order for the hits, which means nothing
without a query, so it appears and disappears with one. The Channels page grows
the same pill while its own filter is on; its relevance is worked out on the
server (`match_channels`), and `sort=relevance` is what asks for that order.

A search **borrows** that bar (`useSearchSort`, one hook for both pages):
starting one switches to Relevance (a search is a question about words, and
answering it in like-count order buries the video you typed the words for), and
ending one puts back the sort that was in force before. Only the two edges act,
so a sort picked mid-search stands, and a link that arrives carrying its own
`sort` is left exactly as it came.

`TimeSortControls` holds the matching sort table (`PAGE_SORTS`)
and renders the slider only when a window is passed to it — a page absent from
that table has no control bar at all.

Those same sets feed `pageFilters(page, shorts)`, which is what the **sidebar**
renders from — so a filter is either usable *and* in the URL, or in neither. The
Videos/Shorts column is the one that lives in the **top bar** instead, at its left
end: it decides what kind of list the page is, not which part of it you see.
It's the watch page's Info / Comments switch in miniature — two equal halves, and
its words go under a 48rem header (the header is the `@container`), leaving the
icons:

| page | Videos/Shorts | watch status | length | tags | topics | show hidden |
|---|---|---|---|---|---|---|
| feed | ✓ | ✓ | ✓ | ✓ | | ✓ |
| channel | ✓ | ✓ | ✓ | | ✓ | |
| history | ✓ | ✓ | ✓ | ✓ | | |
| watchlater | | ✓ | ✓ | ✓ | | |
| imported | | ✓ | ✓ | | | |
| playlist | | ✓ | ✓ | | | |
| channels | | | | ✓ | | |
| downloads / playlists / search / local | | | | | | |

The reasoning: tags live on **channels**, so they can't filter a page of videos
from channels you don't follow (imported), and a channel page swaps them for
that channel's own topics. Watch status needs a list of videos, which the
channels page isn't, and neither is a runtime. Videos↔Shorts needs a list
that's actually split that way.
Downloads, Playlists and Search do no sidebar filtering at all, so their filter
panel is empty.

- **Values equal to the page's default are omitted**, so ordinary URLs stay
  short — and the same value can be worth writing on one page and not another
  (`age=0-3` is the feed's default but not a channel's, whose default is `0-30`).
- `buildPath(state)` takes an object, not a positional list — there are ten
  fields now, and it's the one place that knows what a page's URL looks like.
- `q` is written on the search page, a channel page and every library page,
  and the page it sits on is what it means:
  on `/search` it's the search, and on a channel page it's that same search
  **confined to the channel** — which is the channel page filtered by text.
  A `?q=` on a channel page therefore *is* the scope (there is nowhere else it
  could be confined to), so the URL never names the channel twice. The box's
  "In this channel" is one button in two states — lit, with a check, when the
  scope is on — rather than a control that renames itself to the channel: the
  name is already on the page, and a button whose words change is a different
  button.
- The library pages — Channels, History, Watch Later, Downloads, Imported and a
  playlist (`SEARCHABLE_PAGES`, which also holds each button's words: "In
  history", "In this playlist", …) — have the same scope, and `?q=` on one of
  them is it. They filter on the client (`filterByText`: every word, anywhere
  in the title or channel name, case- and width-folded), since each already
  holds its whole list; a channel page is paged, so its search runs on the
  server — and so does the Channels page, which filters channels instead of
  videos: `?q=` goes to `/api/channels`, which matches the name (typos and
  Chinese segmentation included, via Meilisearch) and the topics. It is the one
  page that takes the scope automatically: a list of channels is all the box
  there could mean, so typing filters from the first keystroke — after the same
  `scopedQuery` pause a channel page takes — and the button is for widening back
  out. A search begun on one of them remembers where it came from
  (`searchFrom`), so the results page still offers to confine it back. The
  scope (`searchPage`) drops the moment you leave that page — an effect on
  `[page]`, which is safe here because a cold load of `/history?q=` *is* that
  page and has nothing to wipe — and opening another playlist drops it too.
  Text left in the box without the scope on stays out of the page's URL.
- `stateFromUrl()` is the inverse, and is used by **both** the cold load and
  `popstate`, so the two can't drift apart.
- **Navigations only name their page.** `setPage` / `selectChannel` push the
  bare path; the `syncUrl` effect then `replaceState`s the full query once the
  state has settled. Nothing else has to know the param list.
- Filters that reset on a fresh visit (a channel's watch status and topic label,
  History's and a playlist's watch status) are cleared **by the navigation**, not by an effect on
  `[page]`/`[channelId]` — an effect would also fire on a cold load and wipe the
  very value the URL just restored. A reload isn't a fresh visit.

#### `?t=` is the one param that isn't view state

`/watch/:id?t=300` starts the overlay 300 seconds in. It's a **handoff**, not a
filter: something that already knew the position saying so, once. The browser
extension's watch-page button is what writes it, passing YouTube's own playback
position so the app picks up mid-video instead of restarting.

That difference is why it's parsed by `parseStartAt` alongside `videoId` in
`parsePath` rather than by `parseQuery` with the sort and the window. Those
describe a view and survive every filter change; this one is **spent on
arrival**:

- `WatchPage` reads it once, into a ref, on mount. It's keyed by video id, so a
  different video gets a fresh instance and "start here" can't apply twice.
- `App` `replaceState`s it out of the URL as soon as the overlay has it.
  Otherwise it outlives its usefulness — half an hour later a refresh would jump
  back to the handoff point, when history has been recording where you actually
  are the whole time.
- It **beats stored history** and skips the near-the-end rule that would
  otherwise restart a nearly-finished video. Landing on the credits is exactly
  what you asked for if that's where you were.
- Whole non-negative seconds only. YouTube's own `1m30s` spelling is rejected
  rather than half-understood, and an empty `?t=` is absent rather than zero —
  `Number('')` is `0`, which would read as a deliberate "start at the top" and
  override the resume position it was meant to leave alone.

### Watch history

Every video remembers where you stopped. `WatchPage` reports its position every
10s while the player is actually PLAYING, and once more on the way out — through
the effect cleanup, with `keepalive` so the last report survives the page being
torn down. Reopening the video seeks straight back there.

The pieces that aren't obvious:

- **Two things race on open** — the saved position and the player itself, either
  can land first. `resumeAt` stays `null` until the fetch answers (so "not loaded
  yet" is distinct from "start at 0"), and the seek runs as soon as both exist.
  `onReady` fires inside the creation effect, before the position may have
  arrived, so it can't own this on its own; instead it bumps `playerGen`, which
  is the ready signal the seek effect keys off.
- **The seek is once per PLAYER, not once per page.** The embed can be rebuilt
  under us — a blocked unmuted autoplay is replaced by a muted player, and that
  one starts at 0 with the old seek already spent. A one-shot `resumedRef` meant
  the position survived only when no rebuild happened, which is exactly why a
  refresh always worked and a click sometimes didn't: a cold load has no gesture,
  so it starts muted from the first build and never rebuilds. `resumedForRef`
  remembers *which* generation it resumed for, so the replacement gets its own
  seek.
- **A finished video restarts.** Resuming within `RESUME_TAIL_SEC` of the end
  would drop you onto the credits, so that case seeks to 0 instead.
- **The card's bar is `watchProgress`, not `progress`** — `VideoCard` already
  uses `progress` for the hover preview's own playhead. The bar renders only
  while the card is idle; hovering hands that strip to the preview's scrubber.
  It always fills to the CURRENT position, never to `watched`: you rewatch
  things, and a bar stuck full from the first time round would tell you nothing
  about where you are in the rewatch. `watched` only fills it as a fallback when
  the duration is unknown and there's no ratio to compute.
- **A finished video gets a "Watched" badge** top-left, since the bar alone
  can't say it: a rewatch pulls the bar back to wherever you are now, and a
  video abandoned at 95% looks identical to one seen through. Idle-only, like
  the bar.
- **A saved video names its playlists** under the same corner, in the same
  badge: the first by name, the rest as `+N`, all of them in its tooltip.
  `playlistStore` holds one map for the whole library
  (`GET /api/playlists/memberships`), fetched at start and again on every
  `playlists-changed`. On a playlist's own page that playlist is left off,
  since every card there would say it.
- **Your labels and fields follow, as badges in the same corner** — one for
  the labels (a tag, then `comedy, rewatch`), then one per field, its name
  dimmed before its values (`Cities Tokyo, Kyoto`) — written in the watch
  page's Notes tab (see "Notes on a video"). Each is cut to the badge's width;
  its tooltip has the rest. The note itself stays off the card. `notesStore`
  holds one map for the library (`GET /api/notes`), fetched at start, and the
  Notes tab writes each save's answer back into it, so the card you return to
  already shows it.
- **The page obeys the global controls**, like the feed does: the Videos/Shorts
  switch and the sidebar's tag selection, plus its own watch-status selection
  (see below). Both are applied
  client-side in `App` (`visibleHistory`) since the list is already loaded, and
  the tag rule — OR within a group, AND across groups — is the exported
  `filterByTags`, shared with Watch Later so a filtered library can't disagree
  with a filtered feed. `HistoryPage` takes the filtered list plus `totalCount`,
  which is what tells "nothing watched yet" from "nothing matches".
- **`App` holds one `progressById` map** built from the history list and passed
  to every grid, rather than each page fetching its own. It refetches whenever
  the watch overlay closes, which is exactly when a position has changed — that's
  what makes the card behind the overlay show its new bar immediately.

### The watch-status filter

A sidebar section — unwatched / in progress / watched — derived from watch
history rather than stored: no entry means never opened, an entry means started,
an entry with `watched` means finished. **Watched is off by default**: the home
feed is for finding something to watch, and things you've already seen are noise
there.

- It is carried in the URL as `watch=` like every other filter, and **also**
  mirrored to localStorage — that's the fallback for a cold load with no `watch`
  param, so your last choice is remembered when you just open the app.
  `watch=none` is an explicit "no filter"; an absent param means "use the
  page's default", and the two aren't the same.
- The **feed and a channel page apply it server-side** (`watch=` on
  `/api/tags/feed` and `/api/channels/{id}/videos`) so `total` and the paging stay
  honest. Watch Later, Imported and History are already-loaded lists, so they use
  `filterByWatchStatus` on the client.
- **Watch Later and Imported share the global selection**; History, a channel
  page and a playlist each keep their own (see below).
- Selecting **every** status — or **none** — means "don't filter", matching both
  the tag filter and the backend, so an empty selection can't leave you staring
  at a blank page.
- **A channel page gets its own selection too**, cleared each time you open a
  channel — you open one to see what it has, not what's left of it, and one
  channel's filter shouldn't follow you to the next. The sidebar swaps the global taxonomy for that
  channel's topic chips there, but the watch-status section stays.
- **A playlist gets its own selection**, empty when you open one and cleared
  by each `selectPlaylist`: a playlist is a set you chose whole, so the default
  is all of it rather than the feed's unwatched-and-in-progress.
- **History gets its own selection**, not the global one — which hides watched
  videos, backwards on a page whose whole job is listing what you've watched.
  `unwatched` can't match anything there either, so that chip isn't offered. The
  selection starts **empty** (no filter) and is reset to empty by every
  navigation to the page, so it always opens showing everything and a filter you
  set last time can't ambush you — but a reload of a `?watch=` URL keeps it, a
  refresh being a continuation rather than a fresh visit. Toggling it there
  leaves the feed's selection alone, and vice versa.

### A tag chip is split: only this, or not this

One pill, two hit zones. The **body** (`🀄 chinese 90`) says *show only this*;
the **`−` segment** beside it says *hide this*. Each is its own undo — clicking
the state a tag is already in clears it — and switching sides is one click, with
no stop in between.

Deliberately **not** a 50/50 split, and deliberately not right-click:

- The common action keeps the big target. An unmarked half-and-half split on a
  ~28px chip makes two opposite outcomes a coin flip on touch.
- The divider makes the seam something you can **see** rather than something you
  have to be told about.
- Right-click would have been invisible, would have meant hijacking the context
  menu (which this app does nowhere else), and — since this sidebar renders on
  mobile — would have left exclusion with no way to reach it on a phone.
- A single cycling button was the first attempt. It made clearing an *include*
  pass through *exclude* on the way, which changes `selectedTags` and so fires a
  wasted feed refetch and a visible list swap.

- **One list, not two.** The selection stays a flat `string[]`, with an
  exclusion spelled `-chinese` — so the URL, the `tags=` query param and every
  consumer keep the shape they had. `isExcluded` / `tagName` read it, and
  `setTagState` is the transition, exported so both directions are testable
  without the component. A tag already set the other way is flipped **in place**
  rather than appended, so the filter pills don't reshuffle under the cursor.
- **Only the first character is the marker.** Tag names contain hyphens
  (`film-tv`, `real-estate`, `language-learning`) and none of them start with one.
- **An exclusion is a flat veto**, not part of the OR-within-a-group rule: a
  channel carrying it is out whatever else it carries. Two crossed-out chips are
  AND-NOT — grouped the other way, "not Chinese OR not Japanese" would be true of
  everything and narrow nothing.
- **Excluding alone still filters.** With nothing selected *for*, `allowed` is
  `null` rather than the empty set — "all of it except these" is a filter; an
  empty set would be a blank page.
- **The × on a filter pill clears, it doesn't cycle.** A pill you clicked to be
  rid of turning into its own opposite is the one thing that row must not do, so
  it calls `clearTag` rather than `toggleTag`.
- **A crossed-out chip's count excludes its own ban**, and so says how many
  channels you're hiding. Measured against itself the number could only ever be
  0, which is the one thing it can't usefully say.
- **Each zone says what it is**: `data-state` (`off` / `on` / `excluded`) on the
  body, `data-exclude` on the segment, and an `aria-label` on the segment so a
  screen reader gets "Hide chinese" rather than a bare minus sign. Two hit zones
  means two real `<button>`s, so exclusion stays reachable by keyboard and by
  touch — at the cost of doubling the tab stops through the tag list.
- **`onExcludeTag` is optional.** The channel-page sidebar swaps the taxonomy
  for that channel's topics and passes none, so the segment is inert there
  rather than broken.

### The summarised filter

A one-chip sidebar section under the watch statuses: **Summarised**, on or off.
One direction on purpose — "not summarised" is very nearly every video there is,
which narrows nothing worth the chip.

- **The split is the watch filter's, for the same reason.** The feed and a
  channel page are paged from the server, so they send `summarised=true` and the
  filter runs before ranking and paging (`total` counts what you'll be shown).
  Watch Later, History, Imported and a playlist hold their whole list already, so
  they use `filterBySummarised` on the client.
- **The client half reads the map the cards already read** — `summaryStore`'s
  `useSummarisedIds()`. That Set is rebuilt when the store changes rather than in
  the selector: `useSyncExternalStore` compares snapshots by identity, so a Set
  built per read would be a new object every render and never settle.
- **`done` only, on both sides.** A job still running has nothing to read yet and
  one that errored has nothing at all. The backend's `summarised_video_ids` is
  the single definition, shared by both endpoints so the word can't come to mean
  two things on two pages.
- **URL-only, unlike the watch statuses.** "Show me the ones I've had
  summarised" is a look at a list rather than a standing preference: it shouldn't
  still be on tomorrow, and a link should carry it (`?summarised=1`).
- **Not on the Channels page**, which lists channels — a channel has no summary.

### The length filter

Four chips under the watch statuses — **Under 5 min**, **5–10 min**, **10–20
min**, **Over 20 min** — multi-select, and read exactly as the watch statuses
are: none on, or all four on, is *no filter*, so an empty row can never leave
you staring at a blank page.

- **The cuts are 5 / 10 / 20, not YouTube's 4 / 20.** It started at YouTube's,
  for the familiarity, and moved because that put *half* this library in the
  middle chip — 31 / 52 / 17, against 37 / 23 / 24 / 17 for these — and a chip
  holding half of everything narrows almost nothing, which is the one thing a
  filter is for.
- **Closed in Shorts mode.** Every Short is a couple of minutes at most, so the
  buckets would be one chip that keeps the lot and three that can only empty the
  page. `pageFilters` takes the mode alongside the page for this — the only
  thing besides the page that can close a section — and only where the mode
  governs the list: Watch Later, Imported and a playlist never split into Videos
  and Shorts, so their buckets stay open. Hiding the chips isn't enough on its
  own, so `modeLengths` sets the selection aside as well: a filter still in force
  with nothing on screen to turn it off is the one thing these rules exist to
  prevent. *Set aside*, not cleared — the URL goes on carrying it, so switching
  back to Videos (or reloading) finds the chips as you left them.
- **The bounds are half-open**: 5:00 begins "5–10" rather than ending "under 5",
  so no video is in two buckets. The table is `VIDEO_LENGTHS` +
  `LENGTH_BOUNDS` in `App.tsx` and `LENGTH_BUCKETS` in `routers/tags.py`; the
  two have to agree, because…
- **…the split is the summary filter's, for the same reason.** The feed and a
  channel page are paged, so they send `?length=` and the backend filters in the
  WHERE — before the window cap, so the cap is spent on videos you asked for and
  `total` counts what you'll be shown. The loaded lists use `filterByLength`.
- **A video of unknown length is in no bucket.** A missing duration arrives as
  `0`, and 0 is "we never probed it", not "under five minutes" — filing it in
  the shortest bucket would quietly stuff every unprobed video there. It comes
  back the moment you stop filtering, which is the only honest place for it.
- **One selection for every page**, unlike the watch statuses, which History and
  a channel page keep their own copies of. "I have twenty minutes" is about you,
  not about the list you happen to be looking at.
- **The bounds are in the names** (`under5`, `5to10`, `10to20`, `over20`),
  because they *are* the meaning of a bucket. Move one and the old name retires
  with the old range: an unknown name is dropped rather than 422'd, so a saved
  preset loses the filter out loud instead of quietly coming to mean a range
  its owner never chose.
- **URL-only** (`?length=under5,over20`), like the summary filter and for the
  same reason: a length is a mood this afternoon, not a standing preference.

### Filter presets

A sidebar selection, named and put back on with one click. The section sits
above the watch statuses in both sidebar branches, because it's the shortcut
past everything below it: the chips build a selection, this puts one back on.
`lib/presets.ts` holds the model and the calls; `App.tsx` owns the state.

- **A preset is a filter set and nothing else** — no page, no sort, no window.
  So one preset ("unwatched, not Shorts") works on the feed, History and Watch
  Later rather than being one preset per page. Applying it walks `pageFilters`
  and skips whatever this page doesn't offer.
- **Only the pages with the full filter set show the section** — tags, watch
  status, length and summaries: the feed, Watch Later and History
  (`offersPresets`). Imported, a playlist and a channel page have no tags, so a
  preset there could only be half-worn. Judged without the Shorts mode, so
  switching to Shorts doesn't make the section vanish.
- **`watch: null` ≠ `watch: []`.** Saved from a page with no watch chips, a
  preset has nothing to say about the statuses and mustn't clear them the first
  time it lands somewhere that has them. An empty list is the explicit "no watch
  filter", the same distinction the URL spells `?watch=none`.
- **An empty watch list is still something to save.** Turning every status
  chip off is a selection — the pages open on unwatched-and-in-progress, so
  "show me the lot" is a state you asked for — and `hasAnyFilter` counts it,
  which is what puts the Save button there and lets such a preset light up as
  the one in force. A null list stays nothing, being the preset with no opinion.
- **The lengths run the other way**, because *their* empty list is the default:
  no chip on is "any length", which is what you get without asking, so a preset
  holding only that would restore nothing. Null still means "saved somewhere
  with no length chips" and is still passed through untouched.
- **`captureFilters` records only what the page showed.** `showHidden` is live
  state even on History, which has no switch for it — saving there would
  otherwise smuggle in a value you never set.
- **`forPage` trims what this page can't wear.** History has no *Unwatched*
  chip, so a preset carrying it drops it on the way in; otherwise a filter would
  be in force with nothing on screen to show it or turn it off. Both applying
  and the is-this-one-on comparison go through it, so the two can't disagree.
- **`isActive` fails a preset that sets a section the page isn't showing.**
  Otherwise a preset of tags plus the default statuses would light up on a page
  with no tag chips, looking applied while half of it isn't. A null watch or
  length list is skipped, matching what applying it does. Only one chip lights
  up — two presets that select the same thing are one filter under two names.
- **Clicking the chip that's on takes it off** (`takeOffPreset`): each section
  it set goes back to the page's default, and a null watch or length is left
  alone, as applying leaves it.
- **A preset belongs to the page it was put on.** Tags, summaries and lengths
  are one selection for every page, and the feed and Watch Later share a watch
  selection, so without this a preset applied on the feed would still be in
  force on Watch Later. `setPage`, `selectChannel` and `selectPlaylist` take the
  active one off on the way out (through `leavePresetRef`, since they're
  declared before the presets). Back restores it with the rest of the URL.
- **The `×` arms before it fires**, and only the zone itself reddens. Colouring
  the whole chip would paint it in the excluded-tag palette, which in this
  sidebar already means "not this" — a pending delete would read as a
  reverse-select.
- **Server-side, not localStorage**, like Watch Later and hidden channels: a
  preset is about how you look at your library, not about this browser.

### The time window

`TimeRangeSlider.tsx` is a two-handled slider over a fixed ladder of day
boundaries, and `lib/timeWindow.ts` is the model both it and the URL agree on:

```
days:    0     1     3     7    14    30    90   180   365    ∞
label:  now   1d    3d    1w    2w    1m    3m    6m    1y   all
index:   0     1     2     3     4     5     6     7     8    9
```

A window is a `TimeRange` — a `{lo, hi}` pair of **indices** — which the wire
format spells in days: `?age=3-14`. Indices are what the slider moves in and
what keeps the short windows reachable, since the ladder is spaced by index
rather than by days; 1d and 1y are one notch apart either way.

This replaced eight preset buttons plus a narrow/wide toggle. Those could only
reach ranges anchored at 0 ("wide") or exactly one notch wide ("narrow") — 15 of
the pairs the ladder allows. Naming both edges reaches all of them, and the
toggle disappears into the question "is `lo` at 0?".

**The last rung is unbounded.** `TICK_DAYS` ends in `Infinity`, spelled `all` on
the wire: `?age=0-all` is "All time", `?age=30-all` is "Older than 1m". It costs
almost nothing to carry because the range arithmetic is entirely by index —
`clampRange` never looks at a day count — so only the four functions that
translate an index into days know it exists. Two of them have a trap worth
knowing: `parseAge` special-cases the token before calling `nearestTick`,
because `|∞ − ∞|` is `NaN` and would compare false against every rung and land
on index 0; and `nearestTick` can never *return* the rung, so a hand-edited
`?age=0-99999` still means the past year rather than quietly meaning everything.

Three ways to set it, and the third is why the button row isn't missed:

- **Drag a thumb** — move one edge.
- **Keyboard** — Radix gives the thumbs arrow keys and ARIA for free.
  `minStepsBetweenThumbs={1}` (backed by `clampRange`) keeps the band from
  collapsing to a window that selects nothing.
- **Click a tick label** — sets the older edge, keeping the recent one when it
  still fits. That's the one-click "just show me the past week" move.

The track is notched at every interior tick, cut in the page colour so the
notches read over the filled range and the empty track alike. The ends are the
track's own edges and need none. `now` is the origin, never an older edge, so
it's a marker rather than a button.

Radix's slider is the one third-party UI component in the app. It was worth it
for the keyboard and ARIA handling; what it does **not** do is drag the filled
band as a unit to sweep a fixed-width window through time. That was cut, and
it's purely additive on top of the same controlled value if it's ever wanted.
Floating UI (`@floating-ui/react-dom`) is the other library here, and it places
things rather than drawing them. It is used only by `lib/popover.ts`.

### The library pages

Watch Later, Imported, Downloads, History and **one playlist** are lists **you
built**, not a stream of what's new, and they share one control bar because they
share one shape. All five open on **All time**, sorted by the order the list
keeps itself in — labelled for what that order means on each: `Saved`, `Added`,
`Added`, `Watched`, `Order`. That token is `recent` everywhere, because it means
the same thing everywhere; only the word differs.

A playlist is the newest member and the one whose label is doing the most work.
`Order` rather than `Added` because an imported playlist's order is *YouTube's*,
reproduced deliberately by spacing `added_at` a second apart on import — so
`recent`, which leaves the order alone, is the option that preserves it. It's
also why the default matters more here than anywhere else: any other opening sort
would silently destroy the one thing the import went to trouble to keep.

Note the split: **one playlist** gets this bar, the **playlists grid** doesn't.
The grid lists playlists, not videos, so there's nothing for a video sort or a
video window to act on. That's why `playlist` no longer folds into the
`playlists` top-bar variant the way `localfolder` folds into `local`.

A playlist offers no **tag** filter, for the same reason Imported doesn't: tags
are attached to channels you follow, and a playlist can hold anything.

The reason for both defaults is the same. A list you assembled has no "too old
to bother with" — you put something there to come back to it, so a three-day
window would hide nearly all of it on the first visit, and ranking it by likes
answers a question about the videos rather than about your list.

**Their window filters a different date.** The feed and a channel page window by
publish date, because they're asking what's new. A library page windows by the
moment a row *joined the list* — `created_at` on Watch Later, Imported and
Downloads, `watched_at` on History. `filterByTime(items, age, stampOf)` takes
that accessor as an argument, which is the whole point: windowing History by
publish date would drop a decade-old video you watched an hour ago, and it
wouldn't agree with the sort sitting right next to it.

**A playlist is the exception, and it earns it.** It windows by `published_at`,
like the feed and a channel page. An imported playlist has every row stamped
within the same second — the import wrote them all at once — so windowing by
"when it joined the list" can only ever answer *all* or *none*. That's not a
filter, it's a dead control. A playlist is shaped like a channel page rather
than like a queue: a body of videos spanning years, where "the ones from this
year" is the question worth asking, and where the answer agrees with the Newest
/ Oldest sorts beside it.

The API still serves a playlist item's `added_at` as `created_at` — the same
name the other library pages use for the same moment — because it's what the
list's own `Order` depends on, even though nothing windows by it.

Two details in `lib/timeWindow.ts`:

- `stampMs` assumes **UTC** for a zoneless timestamp. The API writes
  `datetime.utcnow().isoformat()`, and `new Date` reads a zoneless *datetime* as
  local — enough to push something you saved this morning out of a `1d` window.
  A bare date has the opposite rule (already UTC by spec), so only the `T` form
  is corrected. A stamp that carries its own zone (`Z`, `+00:00`) is read as
  written; some `published_at` values arrive that way. Every place that turns a
  server stamp into a time goes through it: the window, the Newest/Oldest sort,
  `timeAgo` and the notification bell.
- A row with **no** stamp is kept, on every window. Missing means the field
  predates the row, not that the row is infinitely old, and dropping it would
  make it unreachable even at "All time".

### Adding a channel (`AddChannelDialog.tsx`, `lib/channels.ts`)

The feed is the videos of the channels the app holds, and a subscription isn't
the only way one can get there. Two entry points, one pair of calls
(`lib/channels.ts`, shared with the extension's service worker):

- **The Channels page** has an *Add channel* button. Paste a link, an `@handle`
  or a bare id, press *Look up*, and the resolved channel appears as a card —
  avatar, subscriber count, description — before anything is written. Two steps
  rather than one because a handle is easy to mistype into a *different real
  channel*, and a picture answers "is this the one I meant?" in a way a spinner
  can't. A hand-added channel's card also grows a remove button (an in-place
  confirm, because removing takes its videos with it); a subscribed one doesn't,
  since the server refuses those.
- **`/channel/:id` for a channel we don't hold** used to say "Channel not
  found." and stop. It now looks the channel up and renders its real header with
  an *Add to your feed* button, over **`ChannelBrowse.tsx`**: the channel's
  videos, Shorts, streams and playlists straight off YouTube, in YouTube's own
  orders. You get here from the uploader of an imported video, or from a channel
  in a YouTube search. Our time window, sorts and sidebar filters work on videos
  the library holds, so `App` puts them away while it's up (`onHeldChange`).
  Which list is showing is `lib/channelBrowse.ts`, kept in the URL (`tab`,
  `order`, `list`), so back steps out of a playlist.

Both channel pages draw that header through **`ChannelHeader.tsx`**, which is
where the avatar, name, subscriber count, description (with its own Show
more/less, since the measurement that gates it is a fact about that element) and
the Open-on-YouTube link live. The pages differ only in what hangs off it, so it
takes three slots: `aside` for the tag editor, `children` for the archive
readout, and `actions` for the Add button. It was extracted rather than written
that way — the first version of the not-yet-added page copied the markup, which
is how two headers quietly stop looking alike.

**Neither waits for the videos.** `POST /api/channels/add` returns as soon as the
channel exists, carrying `scanning: true`; `ChannelPage` re-fetches every 3s
while `channel.scanning` holds, and the empty grid says "Fetching this channel's
recent videos…" rather than "No videos in this time range" — a distinction the
page can only make because the server sends the flag. The poll re-arms off a
tick counter: every refetch replaces `channel` with an equal-looking object, so
nothing in the effect's deps would otherwise change.

The topic build waits for the same flag. Asked for while the scan is still
running, it would read a channel with no videos and settle on "no topics" for
good, so `initChannelLabels` skips the build while `scanning` holds, and the
first refetch after the scan finishes starts it.

`apiFetch` gained `quietStatuses` for this: the channel page's 404 is now its own
normal path (it's how the page learns the channel isn't ours), so it shouldn't
raise an error toast, while everything else still does. That's the difference
between it and the blanket `quiet`.

### The Imported page

`/imported` lists videos added by pasting a link (`ImportedPage.tsx`), rendered
by the **same `VideoRow`** the home feed uses — so the cards, the hover preview
and every action (watch, download, save to playlist, watch later) are identical;
only the source of the list differs. `ImportDialog.tsx` is the paste modal, and
the TopBar grows an **Import** button at the top right on this page only.

Three deliberate differences from the feed:

- **A library control bar, not the feed's.** It opens on all time and on import
  order (`Added`), and its window filters by when you imported something rather
  than when it was published — see "The library pages" below.
- **Its own remove action.** The card menu shows "Remove from imported"
  (`onRemoveImported`), alongside the existing playlist/download variants.
- **The watch status is its only sidebar filter.** Tags are attached to
  channels, and these videos come from channels you don't follow, so no tag
  could ever match one; and it's a single flat list, so there's no Videos↔Shorts
  split either.

### Local folders

`/local` lists directories on the **backend's** machine (`LocalPage.tsx`);
`/local/:id` is one folder's videos (`LocalFolderPage.tsx`); `/local/:id/:videoId`
plays one (`LocalWatchPage.tsx`), as an overlay over the grid — the same
arrangement `/watch/:id` has over the feed.

The path is **typed, not picked**. A browser file picker hands back a sandboxed
handle, and the process that has to open the directory is the backend, which may
not even be on this machine. What it needs is a path in its own filesystem.

A local video is deliberately **not a `VideoItem`** (`lib/local.ts` has its own
types): it has no channel, no stats and no `youtube_id`, and dressing it as one
would push it through the embed, watch history and playlists, none of which have
anything to work with. So `LocalFolderPage` has its own card — same shape as the
feed's (thumbnail, duration badge, resume bar, play-on-hover) so the two feeds
feel like one app, without VideoCard's channel/YouTube machinery.

What IS shared is the player: `LocalControls.tsx` (extracted from `WatchPage`,
along with `localPlayer()` and the `PlayerApi` type) is the same control bar a
downloaded video plays in — so the scrub preview, the shared volume and the
shortcuts behave identically whichever kind of local file you're watching.

Two things the folder page does that the other libraries don't:

- **It polls while `scanning`.** Durations are measured backend-side by ffprobe,
  which on a cloud-synced drive streams the whole file down; the listing returns
  first and durations fill in (see the backend README's "Local folders").
- **Hovering only starts a preview after 400ms**, and opening a video clears it.
  Each preview is a real range request against a file that may be streaming from
  the cloud, so sweeping the grid mustn't start twenty of them — and one left
  running behind the overlay would hold a second stream of the very file the
  player is reading.

### Auto-refresh

A visibility-aware timer periodically **re-reads** the feed (`fetchFeed` +
`fetchTags`) to pick up whatever the backend's scheduler last scraped — a plain
data refresh, no scraping on the client.

### Components

```
components/
  Sidebar.tsx / TopBar.tsx        chrome: nav, the Videos/Shorts switch, search
                                  box (with the "in this channel" scope at its
                                  right-hand end), tag
                                  filters, saved filter presets
                                  (on a channel page the sidebar swaps the
                                  global taxonomy for that channel's topic chips)
  TimeSortControls.tsx            the time-window slider + sort pills (plus
                                  Relevance, while a search narrows the page)
  TimeRangeSlider.tsx             two-handled window picker (see "The time window")
  VideoCard.tsx                   the card + hover preview (the complex one)
  VideoRow.tsx                    list-row variant
  ChannelPage.tsx / ChannelsPage.tsx
                                  ChannelPage takes a `q`: a search confined to
                                  this channel filters the page in place, so the
                                  window, sort, topics and watch statuses go on
                                  applying to what it finds. ChannelsPage takes
                                  one too and refetches the grid for it; the
                                  matching and ranking are the server's
  ChannelHeader.tsx               avatar/name/subs/description/YouTube link —
                                  shared by the held and not-yet-added pages
  ChannelBrowse.tsx               a channel you don't follow: YouTube's lists of
                                  it, a search inside it, a playlist opened
  AddChannelDialog.tsx            paste a link or @handle, preview, add
  ChannelTags.tsx                 per-channel label editor (apply/remove/suggest)
  ChannelArchive.tsx              how much of a channel's history is held, and
                                  the button that fetches the rest
  SettingsPage.tsx                renders itself from the spec /api/settings
                                  serves — adding a setting is a backend change.
                                  A `choice` is a menu; saving a language, a
                                  caption default, the playback speeds or a
                                  shortcut applies it at once.
                                  Badges the ones scoped to the whole machine,
                                  and shows the extension's API key to copy
  SecretField.tsx                 the `secret` setting's control: an API key
                                  you can save into but never read out of. The
                                  API returns {set, hint} and never the value,
                                  so it starts empty however set the key is —
                                  which is why Save is explicit, Clear is its
                                  own button, and Test exists
  PageDefaultsEditor.tsx          the `page_defaults` setting's control: each
                                  page's opening window, sort and watch filter
  DefaultsLoader.tsx              holds the app back until your settings load
                                  (page defaults, language, caption languages),
                                  and remounts it when the language changes
  People.tsx                      who shares this app; adds someone and hands
                                  back the login link to send them. Composes the
                                  link from window.location.origin — the API
                                  can't, see its comment
  SignInGate.tsx                  wraps the app: shows it, the way in, or —
                                  when nobody owns this deployment yet — the way
                                  to claim it. Gates on /api/auth/me's
                                  `resolved`, so a one-account machine never
                                  sees it
  SetupPage.tsx                   the first screen of a fresh deployment: the
                                  token from the server's log, and optionally a
                                  Google OAuth client. Claiming creates the
                                  owner and signs this browser in
  PlaylistPage.tsx / PlaylistsPage.tsx
  SaveToPlaylist.tsx              the Save to… menu: your playlists, last
                                  edited first (held in place until it
                                  reopens), under a filter field focused on
                                  open (Enter saves to the last one left; a
                                  name nothing matches becomes New playlist's),
                                  then New playlist. A search keeps the menu at
                                  its full height
  DownloadsPage.tsx               the offline library — cards open the watch
                                  overlay, which plays the file from disk
  ImportedPage.tsx                videos added by URL — the same VideoRow the
                                  feed uses, so cards and actions are identical
  ImportDialog.tsx                the paste-links modal (opened from TopBar)
  HistoryPage.tsx                 what you've watched, same VideoRow again
  LocalPage.tsx                   local folders: the list, and the add-by-path box
  LocalFolderPage.tsx             one folder's video files, as its own card grid
  LocalWatchPage.tsx              player for a local file (/local/:id/:videoId)
  LocalControls.tsx               our control bar + the <video>→PlayerApi adapter.
                                  Drives a file on disk, and the embed too when
                                  the clean-embed extension is installed
  SpeedsEditor.tsx                the playback-speed list, on the settings page
  ShortcutsEditor.tsx             every shortcut and the key it's on; rebinds by
                                  listening for the key you press
  PlayerMarks.tsx                 bookmarks (`b`) and a video's saved A–B loops
                                  (`[`, `]`, `\`): state, shortcuts, the actions
                                  behind the bar's two buttons, their two menus
                                  (one row for both, `MenuMarkRow`), the note
                                  box (`NoteBox`), and the marks drawn on the
                                  progress bar (ours, or a rail over the embed's)
  SearchPage.tsx
  WatchPage.tsx                   in-app player (/watch/:id) — the embed, or the
                                  downloaded file with our own control bar;
                                  keyboard controls, our own captions (language
                                  switcher, dual subtitles, AI translation),
                                  metadata, description, topic chips
  CaptionLookup.tsx               a word in a paused caption looked up: the
                                  highlight in the line, and the tip of its
                                  dictionary entries (see "Looking a word up")
  AskPanel.tsx                    Ask: a conversation about the video, answered
                                  from its transcript. Shares the right-hand
                                  panel with the transcript, one tab each, and
                                  is the panel over the video's Ask AI tab
  Comments.tsx                    the watch page's Comments tab, beside Info,
                                  and the panel over the video's — fetched
                                  only when you open one of them
  VideoPanel.tsx                  the panel over the video: Info, Chapters,
                                  Bookmarks, Repeat, Notes, Comments, Chat,
                                  Transcript and Ask AI down one side of the
                                  picture
  NotesPanel.tsx                  the panel's Notes tab: labels, fields of
                                  several values, and a note, saved as you type
  ChatReplay.tsx                  a finished stream's chat replay: the fetch
                                  (useChatReplay), the list, and the panel's
                                  Chat tab
  ChatOverlay.tsx                 the same chat floating over the video, moved
                                  and sized by dragging
  Danmaku.tsx                     the same chat flying across the picture
                                  (彈幕), and its button and settings on the bar
  DanmakuPhrases.tsx              what the chat is saying together, counted at
                                  the picture's right while it flies
  ProblemNotice.tsx               the line at the top when sync, scans, backups
                                  or the backend stop working, with the button
                                  that mends it; most serious first, and a
                                  dismissed one is said again a day later
  Backups.tsx                     the library's backups, in Settings
  Toaster.tsx                     the app's single toast surface: errors, and
                                  the removals you can still take back
  NotificationBell.tsx            the bell in every TopBar: what finished while
                                  you were on another page
hooks/
  audioStore.ts                   shared, persisted preview VOLUME
  chatNames.ts                    whether a stream's chat shows who wrote each
                                  message — one switch for the tab and overlay
  toastStore.ts                   tiny global toast store: API errors, and
                                  undo offers (pushUndo)
  notificationStore.ts            the bell's rows + unread count, slowly polled
  summaryStore.ts                 which videos have a long summary, and which
                                  are having one written — polled only while
                                  something is running
  playlistStore.ts                which playlists each video is saved in —
                                  the cards' playlist badge
  notesStore.ts                   each video's labels and fields — the
                                  card's badges for them
lib/
  api.ts                          apiFetch — fetch wrapper that surfaces failures
  title.ts                        useDocumentTitle — the browser tab's title:
                                  the video over the page, else which channel,
                                  playlist or folder, else the page's sidebar
                                  name, then "- My Feed". The feed is the app's
                                  name alone
  popover.ts                      usePopover — where a small menu opens (Floating
                                  UI): below its button, or above it when
                                  there's more room there, and scrolling when
                                  neither side fits. The Save menu and a card's ⋮
  undo.ts                         the removals you can take back: delete, then
                                  offer the server's receipt back
  presets.ts                      saved sidebar filter sets: the model + its calls
  ext.ts                          is the clean-embed extension installed?
  quality.ts                      YouTube's quality names → "1080p"
  local.ts                        local-folder types + fetch helpers
  storyboard.ts                   YouTube's scrub sprite sheets → one frame
  frameGrab.ts                    useFileFrames — stills from a file at given
                                  moments: bookmark, passage and chapter pictures
  chapters.ts                     a video's chapters: which one a moment is in,
                                  and the mask that cuts the track between them
  captionLines.ts                 which caption lines are up at a moment: word
                                  by word, or stitched into whole sentences
  captionSplit.ts                 a long caption with no word timing (the AI
                                  translation) cut into timed pieces
  captionPrefs.ts                 how captions look (on, mode, each track's place, size),
                                  kept across videos
  captionSlots.ts                 what a click in the caption menu's Main / Second
                                  columns does to the two slots
  dictionary.ts                   /api/dictionary, remembered per line, and an
                                  entry's one run of text split into lines
  time.ts                         formatTime — the player clock; timeAgo — "5m ago" on cards and the watch page
  i18n.ts                         t / tn / tc and the current language (see "Language")
  captionDefaults.ts              the caption languages every video opens with
  channelCaptions.ts              captions remembered per channel (the caption_memory setting)
  chatOverlay.ts                  where the floating chat sits and how it looks,
                                  as shares of the player; kept per browser
  danmaku.ts                      彈幕's settings (kept per browser) and its lanes
  chatPhrases.ts                  the phrases a chat repeats, who said them and when
  trueClock.ts                    the player's real speed and time when it's
                                  wrong about them (another extension's speed)
  richText.tsx                    YouTube free text (descriptions, comments):
                                  URLs as links, timestamps as seek buttons;
                                  formatCount (1.2M, or 35.6萬 in Chinese)
  markdown.tsx                    the slice of Markdown a model writes, rendered
                                  — leaves go through richText, so a timestamp
                                  inside a bullet still seeks
locales/
  zh-Hant.ts                      繁體中文, keyed by the English it replaces
  ja.ts, ko.ts, th.ts, vi.ts      日本語, 한국어, ไทย, Tiếng Việt — the same keys
  dynamic.ts                      keys that reach t() through a variable
e2e/                              the Playwright suite and the scratch app it
                                  runs against (see Tests → End-to-end)
```

---

## The hover preview (`VideoCard.tsx`)

The most intricate component. When a card is hovered it lazily creates a
YouTube IFrame player over the thumbnail and drives it directly:

- **Always starts muted.** Muted autoplay is the only kind browsers reliably
  allow — an unmuted autoplay without a fresh gesture just wedges buffering.
- **Click the video to unmute** *that* preview. A real click is the gesture the
  autoplay policy requires, so unmuting an already-playing muted video is
  reliable (no spinner/wedge). Clicking before it has loaded arms the unmute so
  it applies the moment playback starts (a second click while still loading
  opens it instead, so a slow preview can't trap you). Once unmuted, a further
  click **opens the watch overlay**. Buttons, the progress bar, the title, and
  the ⋮ menu keep their own behavior and never unmute-or-open.
  Modifier/middle-clicks open YouTube in a new tab natively.
- **Mute is per-video**; only **volume** is shared and persisted, via
  `hooks/audioStore.ts` (a tiny `useSyncExternalStore`). Every value it takes is
  **snapped to a multiple of 5** (`VOLUME_STEP`), so a drag can't leave it on 48.
  **Balanced volume** is kept with it — see the control bar below.
- The thumbnail is held over the player until real frames render (avoids a blank
  card during the ~1–2s embed load), with a dim-to-black loading cue.
- Captions are **rendered by us** from the `/api/feed/captions` transcript (not
  YouTube's embed captions), and the scrub bar uses `/api/feed/storyboard`
  frames. Idle players are torn down shortly after the cursor leaves so audio
  can't linger.
- **Downloaded videos** (the Downloads page) play the **local file** in the same
  card via a `<video>` element behind the same player interface (`localSrc` /
  `localOnly`), so they preview and scrub fully offline.
- **Shorts** render as portrait (9:16) cards; a sidebar toggle switches the feed
  and channel pages between long-form videos and Shorts.
- **Keyboard while hovering**: `m` toggles mute, `c` toggles captions.

> If you change the mute/preview logic, read the comments in `VideoCard.tsx`
> first — most of them document a specific browser autoplay-policy constraint
> that was found the hard way.

---

## The watch overlay (`WatchPage.tsx`)

Opening a video plays it in-app at `/watch/:id`: a full-bleed player with
page-level keyboard controls and our own captions, plus title / channel / stats /
description below. The player is the YouTube embed, or — if the video has been
downloaded — the file on disk (see [Downloaded videos](#downloaded-videos-play-from-disk)).

**It's an overlay, not a page.** It renders outside the page switch as a
`fixed inset-0` layer above everything, so the page you came from stays mounted
underneath with its **scroll position and loaded videos intact**. Browser back
just removes the overlay and you're exactly where you were — on any page, with
no refetch. That's why `Page` has no `'watch'`: `selectedVideoId` drives the
overlay and the underlying `page` is never touched when opening or closing it.
`popstate` distinguishes three cases — open overlay / close overlay (leave the
page alone) / real page navigation — and `syncUrl` leaves the `/watch` URL alone
while it's open.

The middle case is gated on `overlayOpenRef`, which means *the overlay is open
over a page we navigated from* rather than merely *the overlay is open*. The
difference is a **refresh on a video**: the overlay comes back, but nothing is
behind it — `parsePath` reports `page: 'feed'` for a `/watch/:id` URL because
that's the sensible default when there's no history to say otherwise. Treating
the next back as a close would leave you on that default feed instead of the
channel page you actually came from, so the ref starts `false` on a cold load
and back rebuilds the previous page from its URL like any other navigation.
That branch also clears `selectedVideoId`: the URL it's going to has no video in
it, so an overlay still open is one we're leaving, not one we're closing.

Other details:

- **Volume is shared with previews** both ways: the store's volume is applied on
  ready, live changes follow, and using the embed's own volume control mirrors
  back to the store. The store snaps to `VOLUME_STEP`, so an embed-side 48 is
  written back to the embed as 50 — a no-op set emits no store update, and
  without that write the two would sit two points apart forever.
- **Autoplay**: unmuted when a page gesture allows it (so it plays with sound
  immediately), muted otherwise (e.g. a cold-loaded `/watch` link). A *blocked*
  unmuted autoplay doesn't error — it wedges on a buffering spinner — so a
  watchdog notices playback never started within ~4s and rebuilds the player
  muted, which always plays.
- **Up next**: when the video ends, a card over the player offers the same
  channel's next video **forward in time**, and a next button in the control bar
  goes there without waiting for the end — see below.
- **Metadata**: renders instantly from the clicked card's `VideoItem`, then
  enriches from `/api/feed/video/:id` (the only source on a cold load).
- **Description**: its own fetch from `/api/feed/description/:id` (the backend
  scrapes it on demand and never stores it), in a separate effect so a slow
  fetch can't hold up the title and stats. Collapsed to four lines with a
  `...more` toggle that appears only when the text really overflows. Clicking
  the collapsed box expands it, the way YouTube does; collapsing is the button's
  job alone, so a stray click while reading can't shut it. Links are clickable
  and stop propagation, and a click that ends a text selection counts as a drag.
- **Keyboard**: a single window-level handler drives the player through the
  IFrame API, so shortcuts work wherever focus is on the page — not only while
  the iframe holds focus. `space`/`k` play-pause, `m` mute, `f` fullscreen (of
  our box, so overlays and shortcuts survive it), `←`/`→` ±5s, `j`/`l` ±10s,
  `↑`/`↓` volume (the embed doesn't map these itself), `c` captions, `g` the
  panel on the video, `n` 彈幕, `p` pin,
  `,`/`.` playback speed (YouTube's two keys, without the shift it asks for), and
  the marks below (`b`, `[`, `]`, `\`). **Every one of those is a default, not a
  wire**: the handler asks `lib/shortcuts.ts` what a key *means* and the answer
  comes from the `shortcuts` setting, so a rebound key moves in all three
  handlers at once (see "Shortcuts are a setting" below). We focus our
  box, not the iframe, and pull focus back whenever a click lands in the video —
  a cross-origin iframe otherwise swallows its own keys. A brief volume HUD shows
  while adjusting, when the control bar, which shows the volume too, is down.

  Every shortcut is a **bare** key: both handlers (here and `PlayerMarks`) return
  early on `metaKey`/`ctrlKey`/`altKey`. They match on `e.key`, so without that
  guard `⌘C` reads as `c` — and `preventDefault` on it means **you cannot copy
  text out of the app**. `⌘F`, `⌘K`, `⌘M` went the same way, and on a Mac `⌘[`
  and `⌘]` are back and forward. Pinned in `PlayerMarks.test.tsx`.
- **Bookmarks and A–B repeat** (`PlayerMarks.tsx`): `b` marks the moment, `[` and
  `]` set the ends of the passage that's repeating, `\` stops it. Both drive the
  player through `PlayerApi`, so they behave the same over the embed and over a
  file on disk, and both are stored per video, so they're still there next time.
  - **Both also have a control-bar button**, because a feature that lives only on
    a shortcut is one you have to have been told about — and these are the only
    marks on the bar you can't otherwise put there. The hook hands the buttons
    the same actions the key handler calls, so the two ways of asking can't
    drift apart. In our row they follow the clock, while the caption, 彈幕 and
    panel buttons open the right-hand group, where YouTube keeps CC (`rightControls`;
    the caption menu opens leftwards from there). Floating over YouTube's
    chrome, all four sit in a row on the left: caption, panel, then these.
  - **Each opens its menu on hover and acts on a click**, the way CC does. The
    bookmark button's click marks or clears this moment; its menu
    (`BookmarkMenu`) lists the video's bookmarks to jump to (the menu stays open —
    you hop through marks to find the one you meant). The
    repeat button's click turns the repeat on or off (`toggleRepeat`): off stops
    the running passage and keeps it, as `\` does; on resumes the newest passage
    you marked, from its top, or starts one here when there are none. A touch
    has no hover, so there a tap opens the menu, and the menus' own rows do what
    the click would. The row that repeats the button's click — the bookmark
    menu's *Bookmark this moment* / *Clear this bookmark*, the repeat menu's
    *Stop repeating* — appears only when a tap opened the menu. Both menus sit
    flush on their buttons, with no gap for the pointer to fall through on the
    way up, and treat their button as inside, so pressing it doesn't shut a menu
    that hover opened.
  - **The two menus draw their rows alike** (`MenuMarkRow`), and like the
    panel's Bookmarks and Repeat tabs: the picture, when it is (a time, or a
    passage's range), then its note — or, dimmer, what was found there: what's
    being said at that moment, else the chapter. A passage that isn't looping
    says so under its range. On hover, a pencil writes the note and an × drops
    the mark. The running passage's row is lit.
  - **A mark's note is written in place** (`NoteBox`): the row becomes a box,
    Enter keeps it (Shift+Enter is a new line), clicking away keeps it too, and
    Escape leaves it as it was without reaching the player. A bookmark's note
    is `setBookmarkNote`, a passage's `setLoopNote`; both land at once and are
    sent on, and one written while the mark's own POST is still out is sent
    under the real id once it arrives. While a menu has a note open, the
    pointer leaving doesn't shut it (`menuNoteOpen`); when the note is done,
    the menu closes if the pointer has gone, and a press outside keeps the
    note before closing. On the bar, a noted bookmark's tooltip is its note.
  - **One end is enough to repeat** (`loopBounds`). An unpinned A means the start
    of the video and an unpinned B means the end of it, which is what each key
    reads as on its own: `[` is "repeat from here", `]` is "repeat up to here".
    Requiring both made the first press a keystroke that visibly did nothing.
    The ends are resolved against the length the player reports **at each tick**,
    not once when the loop was pinned — the embed doesn't know the duration for a
    moment after it's handed a video, and until it does, a loop with no B simply
    doesn't run (`duration` of 0 is "ask me again", not a video of no length).
    Two consequences worth knowing: the tick also takes the player **ending** as
    reaching B, since a player can stop a hair short of the duration it reported
    and then nothing ever passes it.
  - **`looping` and `loopStage` are different questions**, and the button asks
    both. `looping` is whether the video is actually repeating — true with one
    end pinned. `loopStage` is what the *next* press does. A one-ended loop is
    ordinarily both at once: running, and still offering to pin the other end, so
    the button carries the underline and the A/B badge together.
  - **A video keeps as many passages as you mark** (`SavedLoop`, `/loops`), and
    the button's menu lists them (`LoopMenu`). It used to cycle — pin one
    end, pin the other, clear — but once a video can hold several, the question
    stopped being "what's the next step" and became "which one", and that has
    as many answers as you've marked. The cycle lives on in
    the keyboard, which is where it was always faster.
    - **`active` is what a bookmark doesn't need.** A bookmark is a point, so
      marks coexist; a loop is a mode, so only one passage repeats at a time.
      `[`, `]` and `\` all act on that one: pinning an end with nothing running
      *opens* a passage, so a video you've never looped behaves as it always did,
      and every press after that moves that passage's ends rather than piling up
      new ones.
    - **Stopping is not deleting.** `\`, the repeat button and the running
      passage's row set `active: false` and keep the passage — it's work, and
      the key that turns the repeat off shouldn't throw it away. The × in the
      menu deletes, and promotes nothing in its place.
    - **The menu closes when you choose a passage to work on** (switching to one,
      or starting a new one) and stays open otherwise: once you've picked one you
      want to hear it and the panel sits over the video, but pinning, deleting
      and stopping are all things you may do twice in a row.
    - **Switching seeks to the top of the passage.** You picked it to hear it,
      and a switch that left you outside would make you wait for the loop to come
      round before anything happened.
    - **A passage that hasn't reached the server carries a negative id**, the way
      a fresh bookmark does. Nothing is sent under one; the POST that made it
      reconciles whatever happened while it was in flight — an end moved goes out
      under the real id, and one deleted in the meantime is deleted from the
      server too.
  - **The button still says how far along the pinning is** (`loopStage`: idle →
    arming → running). Armed, a small **A** or **B** names the end still open,
    which is the one thing the list can't tell you at a glance; repeating, the
    caption button's underline. Both in white, like the loop's markers on the
    bar.
  - **On the bar, the other passages are faint.** Their markers are drawn at
    40% opacity and take no clicks — switching is the menu's job, and every hit
    area over the embed is a pixel of YouTube's own scrubber taken.
  - **Clearing a bookmark** is the same button, which says which of the two it's
    about to do: it fills in and reads *Clear this bookmark* while the play head
    is standing on one (`markHere`, polled at 500ms against a 2s tolerance — the
    position moves on its own, so it can't be derived; it's a boolean, so it
    costs a render only as you cross a mark, and the toggle sets it itself rather
    than waiting for the next tick). Clicking a tick seeks exactly to the moment
    it marks, so **click the tick, then press the button** clears one without
    hunting for the moment by hand.
  - **Passages persist** (`/api/bookmarks/{videoId}/loops`), including which one
    was running. A loop is work on a passage — the bar of music, the sentence in
    the other language — and that work is about the video, not about the sitting
    that pinned it. Every change goes through `writeLoops`, so what's on screen
    and what's stored can't drift; it writes `loopsRef` itself rather than waiting
    for the next render, because two presses can land inside one. The load is a
    round trip and `[` gets pressed the moment the passage arrives, so it
    **doesn't land on passages marked since** — the press wins.
  - **Bookmarks persist** (`/api/bookmarks`, keyed by the video id — YouTube's or
    a local one). Pressing `b` within 2s of an existing mark **removes** it, so a
    second press undoes the first; the list is already in hand, so that decision
    needs no round-trip. A new mark renders immediately under a temporary id and
    swaps in the saved row — a mark that appears a beat after the keypress reads
    as a dropped one.
  - **The loop is session state**, cleared when the video changes: it's about
    this sitting, not the video. Either end can be set first and either can be
    moved afterwards; the loop simply stays inactive until the pair makes sense
    (B after A, ≥0.5s apart), so neither key is ever a press that does nothing.
    A 200ms timer of its own sends the play head back to A at B — the caption
    tick can't do it, since that only exists while captions are on. A loop ending
    at the very end of the video hits B as the video ENDS, which leaves a seek
    paused, so the tick nudges it back into play.
  - **Both live on the progress bar** (`MarkTrack`) — that's the axis they're
    positions on, and anywhere else you have to translate a timestamp back into a
    place in the video. But only one of the two is a **mark**, because a bookmark
    is a **point** and a loop is a **mode**. The bookmark is a **pin**, drawn
    the way PotPlayer draws its bookmarks (`BookmarkPin`): white,
    square-shouldered with a point at the foot, centred on the track and taller
    than it, so it stands out above and below the bar and shows over the red
    fill and the bare track alike. 8×12px
    (`BOOKMARK_WIDTH`, twice a chapter cut, so the two never read as each
    other), with a hairline shadow against a bright frame. Everything the marks
    wear is white; the bookmark button says you're standing on one by filling
    in.
  - **Each moment shows its picture** (`MomentThumb`): a bookmark in its menu
    (80px) and the panel's Bookmarks tab (96px), a passage — its start, or the
    top of the video when A is open — in the repeat menu (80px) and the panel's
    Repeat tab (96px), and a chapter in the chapter menu (80px) and the
    panel's Chapters tab (96px). Off a file it's the exact frame:
    `useFileFrames` (`lib/frameGrab.ts`) walks one detached `<video>` through
    the moments, draws each to a canvas and keeps it as a small JPEG for the
    session — only once the menu or the tab is showing, and keyed on the moments
    asked for, so each frame grabbed doesn't restart the walk. Streamed, it's
    the storyboard tile nearest the moment, the scrub popup's own source;
    `/api/feed/storyboard` is fetched for a video with any of the three even
    where the bar isn't ours. With neither, the mark it wears on the bar stands
    in — the pin, the ▶ — or, for a chapter, an empty tile.
  - **The loop is bracketed, as PotPlayer brackets it** (`LoopMark`, taken
    from PotPlayer's skin sprites): a white **▶** at A and **◀** at B, pointing
    in at the passage. Each stands with its flat side on its moment and its
    point in the passage, the bookmark pin's height (12px, 6px wide) and
    hairline shadow, centred on the track. The bar itself is left alone — no
    veil, no cuts — so the fill and the chapter cuts read the same with a loop
    running as without. Markers and pins sit over the thumb (`z-10`), so a mark
    stays visible while the play head stands on it.
  - **Seeking out of a running passage stops the repeat**, keeping the passage
    as `\` does. Clicking the bar past B or before A, a skip, a chapter or a
    transcript line all mean "go there", and being thrown back to A would undo
    it. The tick tells that apart from playback reaching B by how the head got
    out: a step from inside of at most `PLAYED_STEP_SEC` (1.5s — one 200ms tick
    at 5×, with room for a late timer) while playing, or the video ending, is
    playback, and goes back to A; anything else from inside is a seek. A head
    that was never inside (a video reopened past its B) is brought back to A, as
    before, and a player rebuilt under the tick (a blocked autoplay does that)
    starts its reading afresh rather than counting its 0:00 as a seek out.
  - **Inside a running passage the red fill starts at A**, not at the start
    of the video: what's been played is this pass through the passage, so the
    bar reads as progress through it. Outside the passage, or with none
    running, the fill is the whole video's (`fillFrom` in `LocalControls`).
    Only our own bar does this — over a bare embed the fill is YouTube's.
  - **A half-set loop shows its one marker**, from the first press: it claims
    only that you pinned this moment. The button's A/B letter says which end is
    still open.
  - **The pin and its hit area are siblings**, both placed on the moment
    against the track, so the pin centres on the track itself rather than on
    the hit area. The hit area stays at 12px
    wide though the pin is 8px — no wider, since over the embed
    these sit on YouTube's own scrubber and every pixel of hit area is a pixel
    of its bar we've taken. Being over the bar, the hover also
    raises the scrub preview of the exact frame the bookmark holds.
  - **Every mark is clickable** and jumps to itself — on our own bar that beats
    the bar's own click, which would only land near the mark (the press stops
    propagating, so the bar doesn't also treat it as a scrub). Each tick sits in
    a wider invisible hit area, since a few pixels is not a target.
  - **Over the embed** the bar is inside the iframe, so `EmbedMarkRail` lays the
    same marks over it, at a **constant** distance up from the player's bottom
    (76px — measured at 73px on a 560px-wide player, 74 at 800, ~78 at 1280). It
    was a share of the height first, which drifted further out the bigger the
    window got: 10% of a 1080px-tall player is 108px, half a control bar too
    high. Its marks are the only pixels that take the pointer, and they sit on
    YouTube's scrubber: swallowing a click meant for it is the price of being
    able to click a mark at all, paid at the handful of x positions you put one
    on.
  - Each keypress also leaves a brief line saying what it did; a shortcut you
    can't tell fired is one you stop trusting, and the chrome is often hidden.

- **Our chrome fades like a player's** (`chromeAwake`): the control bar over a
  local file, and the caption button, pin and mark rail over the embed, are up
  while the pointer is on the player *and moving*, and whenever playback isn't
  running — a paused player keeps its controls, and buffering counts as running
  so a stall doesn't raise them and drop them again. Playing state comes from the
  1s volume poll, which already asks; no second timer. An open caption menu pins
  the chrome, since a button fading out from under its own menu would be absurd.
  - The **stillness** half is what makes fullscreen work. Leaving the player was
    the only signal at first, which is no signal at all in fullscreen: the player
    is the whole screen, the pointer never leaves it, and the chrome sat there
    forever against a video whose own controls had long since gone.
  - Stillness is measured from the last mouse move over the player, or shortcut
    key pressed. Over a local file every move reaches us already. A cross-origin
    iframe keeps its own mouse events, so over the **embed** a sheet (`absolute
    inset-0 z-10`) is laid over the video for exactly as long as the chrome is
    down, to catch that first movement — without it, moving the pointer brought
    YouTube's controls back and left ours hidden, and in fullscreen nothing
    brought them back at all.
  - The sheet unmounts the moment it wakes anything, so it can only ever swallow
    one gesture, and when that gesture is a click we do what the click was going
    to do anyway: play/pause, through the same `PlayerApi`. One case escapes — a
    double-click begun while the chrome was down toggles play instead of leaving
    fullscreen, because the second click lands after the sheet is gone. `f` and
    Esc still do it.
  - A mousemove also *sets* "pointer is over the player", not just the activity
    stamp: entering fullscreen by keyboard makes the player the whole screen
    without the pointer ever crossing its edge, so `mouseenter` never fires.
- **Our own controls over the embed** — `EMBED_OWN_CONTROLS` at the top of
  `WatchPage.tsx`, now `hasCleanEmbed()` (`lib/ext.ts`) rather than a constant.
  It passes `controls: 0` to the embed and renders `LocalControls` against
  `playerRef` instead, so one bar serves both sources: the marks go on a track we
  own (no rail, no measured offset), and the fade can't drift out of step with
  controls that no longer exist — the sheet can simply stay, seeing every move.
  - **It needs the extension** (`extension/` at the repo root). `controls: 0`
    removes only the control *bar*; the channel avatar and title on top, and the
    share / "More videos" / watch-on-YouTube row along the bottom, have no switch
    (`modestbranding` and `showinfo` are both dead). Nothing in a page can reach
    into a cross-origin iframe to remove them — a content script can, so that's
    what the extension is. Without it, YouTube's chrome would sit *over* our bar,
    so we keep YouTube's controls and lay the marks on its rail instead.
  - The capability is read **once at module scope**, deliberately: `controls` is
    a playerVar baked into the iframe URL at construction, so it has to be
    settled before the first player is built and must not change under one.
    Install or remove the extension, then reload.
  - YouTube's quality / speed / subtitle menus go with its bar. Our captions are
    unaffected. The bar shows the **resolution** it settled on (see below), but
    can't change it.
  - The scrub preview keeps its frames, from a different source. A file on disk
    is seeked directly; the embed's frames aren't ours to seek, so YouTube's
    **storyboard** sprite sheets stand in — the same `/api/feed/storyboard` the
    cards use, scaled to the popup's width so the two look identical. A video
    with no storyboards falls back to the timestamp alone. The same sheets are
    the pictures of bookmarks, passages and chapters, so a video with any of
    those fetches them even over YouTube's own bar.
  - **Chapters** cut the track into segments, YouTube-style, and the scrub
    preview names the chapter under the cursor above its timestamp. They arrive
    with the description (`/api/feed/description`, yt-dlp's `chapters`). The cut
    is a CSS mask on the rail layer alone (`chapterMask` in `lib/chapters.ts`),
    so the track and fill stay single elements and the play head, hover line
    and marks — drawn outside that layer — are never cut. Each cut is 4px
    (`CHAPTER_GAP`), twice YouTube's: what shows through it is the dark shading
    behind the controls, and at 2px that read as a black line rather than a
    break. Over a bare embed YouTube's own bar already shows them, so only our
    bar draws them.
  - **The chapter button** sits after the bookmark and repeat buttons, as
    YouTube puts it after the clock: `• the chapter playing ›`, truncated to
    the room left in the row. A click opens the panel on Chapters, or closes it
    when it's already there; hovering lists the chapters (`ChapterMenu`), each
    its picture, time and title, the playing one lit and centred on
    opening. It shows seven rows where the other menus show four — chapters
    run to dozens where marks run to a few — or fewer in a player too short
    for that, stopping 12px short of its top (`room`); a row jumps there and leaves the menu open, as the bookmark menu
    does. It keeps its own half-second tick (`barChapter`) that sets state
    only when the chapter changes, rather than waking the page's play-head
    tick, which would redraw the whole page twice a second for a label that
    moves a few times a video; hovering reads the play head afresh, so the
    list opens on a chapter just sought to. Our bar only, like the cuts, and
    only once the bar is 50rem wide (a container query on it, `@container/controls`):
    narrower, the clock and the buttons leave the title a few pixels.
- **Captions**: rendered by us from the `/api/feed/captions` transcript (the
  embed's own captions can't be positioned or styled). YouTube's own are taken
  off as its captions module loads (`hideYouTubeCaptions`, on `onApiChange`):
  it puts them up by itself when it thinks a viewer wants them, and remembers
  having been asked once. Over YouTube's own bar only the first time, so its CC
  button still works. The style is cloned from
  youtube.com's player (measured): per-line `rgba(8,8,8,.75)` box, weight 400,
  grayscale smoothing, size scaled to the player via container queries. Auto
  tracks reveal word-by-word from the per-word timing and roll two lines
  (overlapping cues), pinned left so words don't shift; manual subs appear whole,
  centered, full-width.
- **Caption menu (two columns)**: a CC button sits at the head of our bar's
  right-hand group — or, over a bare embed, in its bottom-left row next to the
  built-in share / watch-later. Hovering it opens the picker (flush above the
  button, so the pointer can climb into it); clicking it turns the captions on
  and off, the same as `c`. A touch has no hover, so a tap opens the menu
  instead — as does a click on a video with no track yet, where the menu's offer
  to transcribe is all there is. The picker is **two columns** — **Main** |
  **Second**. Each column lists every language
  this video actually **provides** among English / 中文 / 日本語 / 한국어 / ไทย /
  Tiếng Việt (`/api/feed/caption-langs`) — uploaded subs or the original ASR track, not
  YouTube's on-the-fly auto-translations — plus the AI translation (below). There's
  no "Off" row: an empty slot **is** off, and clicking the active row toggles it off
  (the `c` shortcut still hides everything). A saved language is only honoured on a
  video that actually offers it (`effCaptionLang`) — otherwise the backend hands back
  a machine *translation* of another track, which once surfaced as a Japanese
  transcript on a video with no Japanese captions. The default is kept for the
  next video that does have it.
- **Which languages a video opens on**: the `caption_lang` / `caption_lang2`
  settings (Settings → Language, `lib/captionDefaults.ts`), saved to your
  account, so they follow you to another browser. A pick made on a video lasts
  for that video; the next one opens on your defaults again. How captions look —
  on or off, word-by-word, position, size — is still remembered per browser.
- **Captions per channel**: the `caption_memory` setting (Settings → Language,
  `lib/channelCaptions.ts`). `last_video`, the default, is the behaviour above.
  `channel_on` keeps on/off for each channel; `channel_tracks` keeps the two
  slots' picks too, the AI translation included — so a channel you watch with
  English + Chinese opens that way, and one you watch without captions opens
  without them. A channel with nothing remembered opens as the last video had
  them. What's kept is in localStorage (`ytfeed:caption-channels`, by channel
  id), applied once the video's channel is known (at once from a card, after
  `/api/feed/video` on a cold load). Only a change made on the video is saved:
  opening one doesn't set its channel. Tracks kept under `channel_tracks` stay
  stored through a switch to `channel_on`, so switching back finds them.
- **Caption display (position, size, reset)**: a **Display** section under the two
  columns, because it applies to both. **Position** puts the block at the top or the
  bottom of the player — top is for a video whose own subtitles are burned in along
  the bottom, or one whose lower third carries the diagram. **Size** is a multiplier
  on YouTube's 2.5%-of-player-width, 50% – 300% in **10% steps** — YouTube's own
  ladder jumps 100 → 150 → 200, which on a player this wide are different decisions
  rather than adjustments. Everything else in the block is in `em` or a share of the
  width, so the box, its padding and the word-by-word line's fixed width all grow
  with the text. **Reset** returns those two
  and only those two — the language picks are choices about *what* you're reading and
  losing them is not what anyone means by resetting the position. Both persist with
  the rest of the caption prefs.
  - **Clearing the control bar** is the whole reason the bottom offset isn't a
    constant. Ours comes to ~4.5rem (bottom padding + button row + the progress
    bar's hit area) and the captions sit at 4.75rem while it's up, dropping to
    1.5rem when it fades — the old flat 3.5rem drew the text straight through the
    progress track. YouTube's bar can be neither measured nor watched from outside
    the iframe, so that one keeps a fixed `max(11%, 5.5rem)`: 11% tracks the bar on
    a big player, and the floor covers a short one, where the embed scales its bar
    *up* into that 11%.
- **Main + Second (dual subtitles)**: the two slots overlay two tracks stacked in the
  player — e.g. original + translation for language learning. The **Main** track is
  always the primary (top) line; the **Second** sits beneath it (the *slot*, not the
  content, decides the order). Both share one renderer (`CaptionBlock`), and the menu
  stays open so both can be set in one pass. A slot can't hold the same track as the
  other, and there's never a Second without a Main, so the picks stay consistent
  (`lib/captionSlots`, committed by `setSlots`): toggling the Main off promotes the
  Second up; picking the Second's language as Main clears the Second; picking the
  Main's language as Second swaps the two; and a new Main pushes the one it replaces
  into an empty Second, so picking a translation keeps the original beneath it.
- **A position per slot**: each column of the menu ends in its slot's edge (top
  or bottom), pinned to the column's foot so the two line up, so a translation can sit at the top while the
  spoken line keeps the bottom. Sharing an edge, they stack as one block, Main
  first; apart, each is its own block at its own inset. A preference saved before
  the Second had an edge of its own (`pos2`) puts it wherever the Main was.
- **Looking a word up** (`CaptionLookup.tsx`, `lib/dictionary.ts`): while the
  video is paused, rest the pointer on a word in either track and, after a
  quarter-second, its entries open in a tip over the player — above the line, or
  below it for captions at the top — with the term highlighted in the line.
  - **The server finds the term.** The page sends the whole line and the index
    of the character under the pointer (`caretPositionFromPoint`, then which side
    of the caret the point is on); the Mac's dictionaries say what the term is,
    so "ice cream" highlights whole, "ran" opens "run", and an unspaced Chinese
    line is cut into its words without the page knowing how. See the backend's
    "Dictionary look-ups".
  - **A section per dictionary**, in the order Dictionary.app has them ticked.
    Each starts folded to a preview — the headword and the first lines, fading
    out — and opens from its name or the preview. Every word starts folded
    again; what you open is for that word.
  - **A bar on the edge nearest the word** — the bottom of a tip above the
    line, the top of one below it — holds Copy, Search Google and Dictionary
    for the word as the caption has it. Dictionary hands `dict://<word>` to
    Dictionary.app (the browser asks the first time) and the page stays put.
    Only the entries scroll, so the bar stays where the pointer just came
    from; it's darker than the entries so it reads as the tip's own. Which
    edge faces the word is decided where the tip is placed (`data-side`), and
    the column reverses for it.
  - **A word in no dictionary** still opens, with the bar alone under "Not in
    your dictionaries" — Copy and Search Google, no Dictionary, and only as
    wide as that. The server finds nothing, so the browser cuts the word
    (`wordAt`, `Intl.Segmenter`): its word list, not the dictionaries', which
    is close enough for a search. Off a word — a space, a comma — nothing opens.
  - **The bar holds still.** Copy keeps the width of its wider label, so
    turning into "Copied" moves nothing. The tip is 20rem, or wider where a
    language's labels need it (Thai, Vietnamese); the entries take its width
    without adding to it (`w-0 min-w-full`), so a long line wraps instead of
    widening the tip. Too narrow a player for even that, and the bar wraps.
  - **Lines go back to taking the pointer** while paused (`pointer-events` on
    the text only, not the block), so a click on one would land nowhere; it
    plays, as a click on the rest of a paused video does. The folds leave
    focus with the player, so Space still plays rather than toggling one.
  - **An entry is one run of text**, and `formatDefinition` finds its seams:
    the head (`word | pronunciation |`, both pronunciations for 譯典通, zhuyin
    untangled from a Chinese head and the Cangjie code after it dropped), parts
    of speech, numbered senses, sub-senses, examples, and sections like ORIGIN or
    譯典通's 片語 and 同義. The thesaurus separates its examples with `|` too, so
    a "head" that runs into a part of speech is no head.
  - **Asked once per term.** Answers are kept per line, and a pointer moving
    within a term already answered, or over a gap already found empty, asks
    nothing. A server with no dictionary answers 503 once, and the page stops
    asking for the visit.
- **Generate captions**: on a video with **no track at all**, the menu has no
  languages to list — so instead of the two columns it shows one row, "⚡ Generate
  captions", and the caption button appears for that alone (`offerGenerate`). It
  is the only place captions are ever chosen, so it is the only place the offer
  can live. Pressing it POSTs to `/api/feed/captions-generate/:id` and then polls
  every 2s, rendering cues **as they land** — a job runs at ~8.6x realtime, so the
  transcript outruns the play head almost immediately and waiting for it to finish
  would buy nothing. Progress is drawn in **seconds of audio** (`covered` /
  `duration`), which is what the work is actually measured in, not requests.

  Two things the polling has to get right. A running job **writes captions**, and
  the probe that decides whether to make the offer **reads them** — so `genOwned`
  hands ownership of that state to the poll the moment a job starts, or the first
  window of cues would reset the progress it is reporting. And a job found already
  running (another tab, or a reload mid-transcription) is **adopted** rather than
  merely displayed, since a percentage that never moves is worse than none.

  The lines themselves are the backend's business, not this component's: they
  arrive already cut to a readable width at punctuation, and already in
  Traditional Chinese, so nothing here has to know that Whisper's segments run to
  fifteen seconds or that it writes Simplified.

  When it finishes, the language menu is refetched: the generated track takes its
  place as an ordinary language (`generated: true`, and `native` too, since it is
  what `/captions` serves), and from then on this video behaves like any other —
  including being AI-translatable, which for a Simplified-Chinese transcript is
  most of the point.

- **AI translate**: a **Chinese** row (with an "AI" badge) in either column, offered
  whenever the source track isn't already Chinese. Unlike a real track it can fill
  **either slot** — as Main it shows the translation alone (the source track is still
  fetched, to translate *from*, but not displayed); as Second it rides under whatever
  Main shows. It comes from `/api/feed/captions-translate` — the source track run
  through an LLM into Traditional Chinese — and streams **as playback approaches,
  like video buffering**: a run of sentences is fetched when the translated span
  doesn't reach `AI_LOOKAHEAD_SEC` past the play head, so the first lines land in
  seconds regardless of video length and a stretch nobody watches is never translated
  (or paid for). A seek needs no special case — it lands somewhere uncovered and the
  same check fetches *there* instead of restarting at 0:00.

  It arrives as whole **sentences** with the time span each covers, not per-cue text,
  because a cue's mid-clause split point doesn't survive translation (see the
  backend's `_to_sentences`) — so it renders one complete sentence at a time against a
  source that may still be rolling word-by-word. Each leaves the screen at its
  `until`, when its source lines do, not at `end`, where the next sentence starts:
  the read-ahead walks `end`, so a translated stretch has no holes, but a line shown
  through the silence after it reads as out of step. The row shows "翻譯中…" while a
  request is in flight. As Main it translates the video's own track, from the
  language spoken when the uploaded subtitles are all in another (the backend's
  `_spoken_track`); as Second, whatever Main shows.

  It is **never restored from saved prefs** in either slot — unlike the other caption
  settings it's an explicit per-video opt-in, because auto-firing it would spend
  tokens and latency on every video you open without asking.
- **Word-by-word vs whole sentences**: a word-segment track (auto captions, per-word
  timing) shows as **two rows** in its column — the plain label renders whole
  **sentences**, and **"… (word-by-word)"** reveals words as they're spoken
  (left-aligned, following the per-word timing). Two rows rather than a nested toggle,
  so both display modes read as ordinary picks. `captionMode` is global — it drives
  whichever slot holds a word-segment track — so the split appears in **both** columns
  for any language known to carry per-word timing (accumulated in `wordSegLangs` as
  tracks load, so it stays available even when the track isn't the one displayed).
  Whole-cue tracks (manual / translated subs, word-less ASR) and the AI translation
  stay a single row — they're already whole lines, so word-by-word would do nothing.

  Whole-sentence mode stitches cues: `toSentences` (`lib/captionLines.ts`) flattens
  them to a word stream (sentence ends fall mid-cue) and breaks at `. ! ? 。 ！ ？`
  (not after a title or abbreviation like `Mr.` or `e.g.`, as in the backend's
  `_to_sentences`), centered, each shown until the next begins. A stitched sentence can run far past
  what's readable in one block (183 characters over 11s, in one measured case), so
  an over-long one is chunked to roughly two subtitle lines' worth (~84 Latin / ~36
  CJK, since CJK is much denser).

  Pieces are sized **evenly**, not greedily filled to the cap. Greedy filling breaks
  at the last comma before the cap, which emits a runt whenever a sentence's only
  comma is near the start, and leaves a few stray words as the tail — on one video
  that produced 10 pieces under 25 characters (`'If you or I did that,'`,
  `'anything.'`, `'the tokens.'`). Instead `toSentences` decides up front how many
  pieces are needed and places each break nearest its ideal length, with a comma
  scoring a modest bonus rather than forcing the break. Same video: 0 runts.

  Here every piece takes an **exact** start from its own token — no interpolation.
  Whole-cue tracks arrive pre-split by their author and aren't chunked.

  The AI translation is chunked too, by `splitTimed` (`lib/captionSplit.ts`), to the
  same limits and with the same even sizing. It is translated a whole sentence at a
  time — that's what makes it read well — so a Chinese sentence carries only its own
  start and end, and a long one used to stand as one tall block while the English
  beside it moved through its pieces. Each piece's time is therefore a **guess**:
  its share of the span is its share of the characters. Breaks fall at word
  boundaries (`Intl.Segmenter`, since Chinese writes no spaces), never in front of
  a closing mark or after an opening one, with a punctuation mark preferred. The
  guess is acceptable because no piece of a translation maps to a stretch of the
  source anyway — clauses swap places — and the transcript keeps the whole
  sentences.
- **Transcript**: the caption track as readable prose, in its own panel beside the
  video's details. Opened from its own button in the Info tab's actions, after
  Save, and offered only when the video has captions. Each row is a whole
  **sentence** with its timestamp and seeks there on click — `toSentences(cues,
  false)`, i.e. the same stitching the caption block uses but with the
  display-width chunking off, since the panel has the width to hold a sentence and
  the chunked pieces read like broken prose.

  The row at the play head is highlighted and the panel **follows along**, but
  scrolls only its own box (`scrollIntoView` would drag the whole details column
  with it) and centres by measuring rects, not `offsetTop` — the row's
  `offsetParent` is an ancestor of the box, so `offsetTop` is in the wrong
  coordinate space. The jump is deliberately **instant**: a smooth scroll emits
  scroll events the whole way down, and for most of that trip the active row is
  off-screen, so the scroll-away detector below reads it as the reader moving and
  cancels the scroll it just started.

  Scrolling so the active row leaves the box stops the auto-scroll (nothing should
  fight a reader), and raises a **Sync to video** button that re-centres and
  resumes — round, crosshair only, the same kind as back-to-top, in the box's
  bottom-right corner. Because our own centering leaves the row centred, that check needs no
  flag to tell programmatic scrolls from real ones.

  A **globe** button in the panel header opens the languages the video provides
  (the `/caption-langs` list) plus an AI **Chinese** option, the same offer the
  caption menu makes. The transcript's track is **independent of the on-video captions** —
  reading along in one language while the video subtitles in another is the point —
  so picking a real language fetches that track into its own buffer, defaulting to
  the caption cues when they match (no extra request). The **AI transcript**
  differs from the AI captions in one way: it translates the *whole* video rather
  than staying ahead of the play head, since a transcript is read and searched end
  to end. It streams in batches (rendered as they land, `翻譯中…` while more is
  coming, a batch cap as a runaway guard), resumes from what's already translated
  on reopen rather than replaying from 0:00, and stops once the video is covered.

  **Search** filters the lines rather than merely marking them — the point is to
  find a moment and click into it — with the match highlighted in each surviving
  row. `Esc` clears the query (and on an empty field blurs, handing the keyboard
  back to the player); a second press on the lit **Transcript** action closes
  the panel. Following stands down while searching.

  **Layout**: below `lg` the panel is a tab of the details switch (see *The
  details header*), and the transcript has no box of its own there — it runs its
  full length in the column, and following the play head scrolls the column
  (`transcriptScroller`, the nearest ancestor that scrolls). **Sync to video**
  then has no box to sit in, so the same button joins back-to-top at the
  column's bottom right. At `lg` and up with the overlay pinned, the details
  pane stops scrolling as a whole and becomes a fixed-height two-column row:
  everything about the video on the left (title, stats, actions, description),
  the transcript full-height on the right, each scrolling independently. The
  panel is a chat's width, a fixed 28rem — transcript lines and a conversation
  both read best narrow — and the details take the rest, up to their own
  1100px cap.

  The position ticker that drives the caption reveal also feeds the transcript, at
  500ms instead of 120ms when only the transcript needs it: its highlight moves
  once a sentence, so the caption rate would be ~8 renders per useful change.
- **Persisted**: on/off and style are saved to localStorage
  (`ytfeed:caption-prefs`) and re-applied on the next video/session — the overlay
  seeds its state from them on mount. The languages come from your defaults, and
  the AI translation from nowhere: restoring it would translate every video you
  open. The one exception is a channel remembered with its tracks (*Captions per
  channel*, above), where you left it on for that channel.
- Non-embeddable videos (`onError` 101/150) show an "Open on YouTube" fallback.

### Live broadcasts

A stream that is on air is a different shape of thing: no total to run towards,
and a far end that keeps moving. The bar reads that off the player rather than
off the video row — `playerIsLive()` asks `getVideoData().isLive` over the embed,
and on a `<video>` asks whether the source has an end at all (an endless one
reports `Infinity` for its duration, which `getDuration` otherwise flattens to
0). Liveness is a property of the *moment*: a stream that was live an hour ago is
a recording now, and a stored flag would be stale by however long it has been
since the last sync. It's polled with everything else, so a broadcast that ends
under you turns back into an ordinary video with an ordinary clock — when the
embed notices. Watched from behind the edge, it can keep saying `isLive` after
the broadcast is over, so a player in state 0 counts as a recording whatever the
flag says: a broadcast still on air can't end under you, its edge keeps moving
ahead of the play head.

- **The clock becomes a LIVE pill.** The elapsed time still shows, counted from
  when the broadcast went on air — the same direction a recording's clock runs,
  minus the total there isn't one of. Not a countdown from the edge: that number
  runs backwards while the picture runs forwards.
- **The dot is the tell.** Red at the edge, grey once you've fallen behind, which
  is the distinction the word "LIVE" can't make on its own — the stream is live
  either way. Clicking the pill seeks to the edge *and plays*, since one way to
  be behind is to have paused.
- **`LIVE_EDGE_SEC` is 10, never 0.** The play head trails the edge by a few
  seconds even when you've done nothing but press play — that gap is the buffer,
  and a tighter threshold would leave the button lit permanently.
- **The track is the elapsed broadcast**, so scrubbing back into YouTube's rewind
  window works exactly as it does on a recording; the play head can read a hair
  *past* the edge (the two are sampled a moment apart), so the fill is clamped.
- **The track holds its length.** Following the edge, it would slide the fill,
  the marks and every click target under you as you watched half an hour
  behind. So it keeps the length it had, and catches up to wherever the edge has
  got to only when you play into its end (or jump to live). At the edge that's
  every few seconds, which is the track keeping pace. The pill and its red dot
  go by the real edge, not the held length.
- **The speed menu stays.** Behind the edge, faster is how you catch up. At it,
  the player can't go faster than the broadcast airs, so the poll drops anything
  above 1× back to 1× within `LIVE_EDGE_SEC`, as YouTube's own player does.
- **The resume seek is confirmed, not just issued.** A seek made at `onReady`
  can be thrown away by the player's own startup, and live is where that bites:
  a live player puts itself at the broadcast's edge the moment playback really
  begins, so a resume that lands first is simply gone — an hour from where you
  paused rather than the few seconds a recording would cost. So the effect waits
  for state 1 and, if the position isn't within `RESUME_CONFIRM_SEC` of what it
  asked for, asks once more. The window is wide on purpose: playback has moved
  on by however long it took to start, and this is telling a seek that landed
  from one that vanished, not measuring anything.
- **It resumes like anything else, and the existing rule is why.** A
  broadcast's position means the same thing a recording's does — this far in
  from the start of the stream — so pausing 20 minutes back and refreshing
  returns you to the pause rather than to the edge. No special case: watching at
  the edge puts the play head *at* the stored end, which is precisely what the
  near-the-end rule declines to resume from, and a live player given no seek
  opens where it always does. Paused well behind, the gap is wide and the resume
  runs. One rule, both answers.
- **What live must never do is finish the video.** At the edge the play head is
  at the "end" by definition, so the ordinary 90% test would mark a stream
  watched ten seconds after you joined it. The report carries `live: true` and
  the backend keeps `watched` off (see `routers/history.py`); once the stream has
  aired, the same id reports as a recording and the flag is decided normally.
  Reaching the end is reported once on its own (the regular report only fires
  while playing), since for a broadcast watched behind the edge that ending is
  the first moment the player stops saying live.

### Up next (`/api/feed/next/:id`)

When a video ends, a card over the player offers the same channel's next video
**forward in time**. Forward, not "most popular next": that's the order YouTube's
own up-next never offers, and it's the one that lets you work through a channel.
On the channel's newest video there's nothing ahead and no card. Clicking it
dispatches the same `app:watch` event a card's plain-click sends, so the overlay
swaps video exactly as if you'd clicked it in the feed. It never autoplays.

- **Fetched on arrival, not at the end**, so the card is already in hand the
  moment the video finishes instead of appearing a beat afterwards.
- **The end is polled**, not taken from an event: `getPlayerState() === 0` every
  500ms. The embed and a downloaded file answer through the same `PlayerApi`, so
  one code path covers both and nothing here needs to know which it's holding.
- **A running A–B loop suppresses it.** The loop reaches the end deliberately,
  every lap; being handed the next video each time would be the opposite of what
  the loop is for.
- **Playing again takes the card away** and re-arms the dismissal, so a replay or
  a seek back into the video gets it again at the next ending.
- **It follows the channel page's filters.** That page stays mounted behind the
  overlay, so its filters are still the ones in force — pick a topic, a window,
  or "unwatched", and the chain stays inside the list you were actually browsing.
  `App` builds them into a query string (`watchNextFilter`) and passes it as
  `nextFilter`; every other surface sends nothing and gets the plain
  next-in-time. The filters narrow **which** videos are eligible, never the
  order — which is why `sort` is deliberately not among them.
- **The same suggestion is a button in the control bar**, where YouTube puts it:
  right after play/pause (`nextControl`, which `LocalControls` only places — the
  page owns it, because only the page knows what comes next). Hovering it shows
  the very card you'd otherwise have waited for, anchored above the bar and
  `pointer-events-none` so it can hang over the video without ever swallowing a
  click meant for the player. One request feeds both, so the button costs
  nothing extra, and it's absent when there's nothing ahead — a button that
  can't go anywhere is worse than no button. Only in **our** bar: without the
  extension the embed keeps YouTube's controls, and there's nowhere to put it.

### Ask (`AskPanel.tsx`)

A conversation about the video, answered from its own transcript (the backend
half is `routers/ask.py`). Reached from its button in the pinned actions as
**Ask AI**, under the sparkle every product uses for "a model did this" — a
speech bubble would read as chat with a person, and the point is that it isn't
one. It shares the right-hand panel with the transcript — **one slot** —
because they are two ways of reading the same thing and the page should not
have two shapes for that. Their two buttons in the pinned actions are the whole
of its controls: a press opens one (lit while its panel is open), a press on the
other switches, and a press on the lit one closes the slot, so the panel carries
no header of its own. Below `lg` both are tabs of the details switch instead —
see the next section. It is also the Ask AI tab of the panel over the video
(`inPanel`), where it fills the column with its question box at the foot.

Four things it does that are worth knowing before changing it:

- **It streams.** The reply arrives as server-sent events, one JSON frame per
  `data:` line, read off `res.body.getReader()` — `apiFetch` returns a real
  `Response`, so nothing there needed changing. A network chunk is not a whole
  frame, so the tail of the buffer is held back until its blank line arrives.
  This is the whole reason the endpoint isn't an ordinary JSON POST: the useful
  measurement is when the FIRST word lands, not the last.
- **Answers are Markdown** (`lib/markdown.tsx`) — headings, bullets, bold, one
  level of nesting. A summary of a 40-minute video is a list of sections, and
  rendering it as prose was the difference between "readable at a glance" and a
  paragraph nobody finishes. Hand-rolled rather than a dependency for one
  reason: the leaves go through `linkify`, so a timestamp inside a bullet is
  still a seek button. A library would need a custom text renderer wired in to
  manage that, at which point only the parse is being borrowed.
- **Citations are not parsed separately.** Answers write timestamps as plain
  `[12:34]` and land in the same `linkify` the description and comments use. One
  behaviour for every timestamp on the page, and no second parser to keep in
  step.
- **A question that never reached the model goes back in the box.** The backend
  saves nothing before the first token, so leaving the question in the thread
  would show a turn that a reload wouldn't. A partial answer is the opposite
  case: both sides keep what arrived.
- **The play head rides along.** Each question carries `at`, which only matters
  on a video too long to fit in one prompt — there the transcript is read around
  where you are standing, and the panel says which span that was. It tells the
  *model* nothing — only which bytes it is handed.
- **The two openers are named for how much comes back** — *Short summary* and
  *Long summary* — because that is the only way they differ and the only thing
  worth choosing between. It is also what decides the wait (a few seconds against
  half a minute, since the whole cost of an answer is how much of it there is to
  write), but the wait is a consequence, not the choice. They used to be
  "Summarise this video" and "What are the key points?", which is the same
  request twice and gave the same answer twice.

The `…` entry is gated on the video having captions, the same gate the transcript
uses and for the same reason: the answers are read off that track.

### A summary you walk away from (`summaryStore.ts`, `NotificationBell.tsx`)

Both summaries the panel offers — **Short** and **Long**, named for how much
comes back, the same naming and the same two questions — asked for from any
card's `…` menu and written while you carry on. The card labels itself in the corner where the
*Watched* badge lives — **Summarising**, then **Summarised**, or **Summary
failed** — and the bell says when it landed.

- **The status is a global store, not a prop.** The label belongs to the *card*,
  and cards are rendered by eight different pages; threading `summaryStatus`
  through every one of them to reach one badge is a worse trade than a module the
  card reads directly. Same `useSyncExternalStore` shape as `toastStore`.
- **Polling exists only while something is running.** A finished library is a
  static map, and asking the server about it on a timer would be traffic that
  cannot change its answer. The bell polls slowly on its own (a minute) purely as
  the fallback for a job started in another tab — the real signal is
  `summaryStore` calling `refreshNotifications()` the moment a job it was
  watching flips to done.
- **Both entries stay offered, including after a summary exists.** The other
  length is still worth asking for, and a menu that collapsed to "Summarise
  again" would hide it. While one is running both are disabled, and the spinner
  sits on the length actually running — which is what the job row's `length` is
  for.
- **The click writes the label, not the round trip.** `startSummary` marks the
  video running before the request goes out and lets the server's answer
  overwrite it, so the badge appears on the press. A refusal takes the label back
  off.
- **Rows about a video show its cover.** A thumbnail identifies which video a
  row is about faster than the title beside it does, which is the whole job of a
  list you scan. It comes down on the row itself rather than being looked up, so
  it survives the video leaving the library; a row without one — another `kind`,
  or one written before covers existed — falls back to the kind's icon, and a
  cover that fails to load hides itself rather than leaving a broken frame.
- **A notification is not a toast.** `Toaster` is for the request you just made;
  these are rows on the server that outlive the tab, and by construction the
  person who asked is somewhere else by the time one arrives. Opening the bell
  reads all of them — the badge means *new since you looked*, and there is
  nothing to do with a row but read it. Clicking a summary row dispatches
  `app:open-video` with `panel: 'ask'`, which is the one path into the watch
  overlay that has only an id (`WatchPage` fetches the rest, exactly as on a cold
  load) and the one that opens a side panel that isn't closed.

## Undo (`lib/undo.ts`, `hooks/toastStore.ts`)

Removing a video from History, from a playlist, from Imported, or deleting a
download used to be one click and gone. Each is still one click — and then a
toast says what happened and offers to take it back.

- **Do it, then offer to undo it** — rather than pausing before doing it. A
  pause would have to survive closing the tab, and it would make every
  deliberate deletion feel slow in order to spare the occasional accidental one.
  So the row really is deleted when the toast appears, and Undo is a second
  action that reverses the first.
- **The server hands back a receipt.** Each `DELETE` answers with `removed` —
  the row exactly as the page was rendering it — and undoing posts that receipt
  to a restore. That's what makes the row come back *identical*: a history row
  keeps its resume point, its "Watched" badge and its place in the list, and a
  playlist item goes back to its position rather than to the top. Re-reporting
  progress or re-adding the video would produce something subtly different
  every time, which is the kind of undo that costs more trust than it earns.
- **No receipt, no offer.** Removing something that wasn't there answers
  `removed: null`, and nothing is pushed — an Undo button that would put a blank
  row on the page is worse than no button.
- **The offer expires in ten seconds**, sooner than an error toast's fifteen: an
  undo you come back to a minute later is an undo for a screen you have left.
  It survives navigating within the app, because the restore is a call rather
  than a piece of page state.
- **The one that isn't a restore** is a deleted download: the file is off the
  disk, so taking it back fetches it again. Worth offering anyway — what the
  click saves is finding the video again, and the card says *Downloading* so
  nobody is misled about what's happening.
- **Undo has its own button.** Clicking the message dismisses the toast, and a
  misclick that threw the undo away would be a poor thing to do with a toast
  that exists to catch misclicks.

What is deliberately *not* undoable: hiding a channel (already reversible, and
visibly — the sidebar has a switch for it) and deleting a channel or a playlist,
which take their videos with them and want a confirmation rather than a
ten-second window.

### The details header: Info / Comments, and the actions

The left column under the player has two tabs. **Info** is the channel, stats and
description; **Comments** is `Comments.tsx`, below. A tab rather than a section
under the description, so reading the comments doesn't start with scrolling past
everything else. The title heads both. The channel's subscriber count sits
under its name, as YouTube has it, and shows once it's known: a channel outside
the catalog whose count was never kept is asked for it after the video's own
fetch (see the backend's "The uploader's subscribers"). The switch is the top bar's Videos /
Shorts control copied — two equal halves in one track, the chevron's room kept
while hidden — so it never shifts when you switch.

The switch is **pinned**, with the player's pin toggle at its right — it decides
how the details scroll, so it sits with them rather than fading with the player's
chrome. The video's actions — Save, Transcript, Ask AI, Share, Download, in that
order — are pinned under it on every tab, since they're also how the side panel opens
and closes. They're a zero-height `sticky`
layer at the top of the column, so the stack rides along as you scroll and hangs
over the right of the header rather than taking rows. The header flows around
it: two invisible floats stand in for its two rows (the stack is sticky, so it
can't float itself), each measured to its row by a `ResizeObserver` — the width
moves with the language — so the title's first line sits beside the switch, the
lines beside the shorter actions row get more room, and the rest is full width.
Measured only at rest: scrolled, everything drops its label for an icon, and a
header following that would reflow the page under the reader.
Switching tabs from deep in one lands at the top of the other.

**Below `lg` the switch has four tabs**: Transcript and Ask AI join Info and
Comments, and their buttons leave the actions (Save, Share and Download stay). The
right-hand panel has no column of its own there — it stacks under everything,
a long scroll away on a phone — so as a tab it opens in the details column in
Info's place, right under the switch; Info or Comments closes it again. It's the same `sidePanel` state either way, so
resizing across `lg` moves an open panel between the tab and the column rather
than closing it. `lg` is read with `matchMedia` (`panelsAsTabs`), not a
container query: it's the viewport breakpoint the panel's column hangs on. Four
tabs sit a little closer than two, which leaves the title beside them room on
a phone.

Labels come and go together, switch and actions alike: the stack is labelled
while it leaves ~220px of title beside it (`@container`), icons below that and
whenever you've scrolled. Its wider row sets the breakpoint, and what the rows
hold sets their widths:

| row | labelled |
|---|---|
| actions: Save, Share, Download | ~322px |
| actions: + Transcript, Ask AI | ~559px |
| switch: two tabs + pin | ~319px |
| switch: four tabs + pin | ~439px |

So with captions on a wide screen it's the five actions, 50rem (labelled beside
an open transcript from a ~1300px window); below `lg` the four tabs, 42rem;
without captions the three actions, 35rem. Icons always fit, so nothing hides behind
a "…". The same layout serves a phone: the title wraps beside the stack for a
line or two and the channel line runs full width under it, rather than the stack
taking rows of its own.

A **back to top** button floats at the bottom right of the column, on every tab,
once you're about a screen down, and gets there in a fixed quarter-second rather
than the browser's smooth scroll, which paces by distance and crawls from deep in
a thread. What scrolls the column depends on the layout — the details pane while
pinned, the column itself beside a transcript, the whole overlay unpinned — so
rather than track that, `WatchPage` listens for scroll in the capture phase and
keeps whichever scroller contains the column.

### The panel on the video (`VideoPanel.tsx`)

A column laid over one side of the player with up to nine tabs — Info, Chapters,
Bookmarks, Repeat, Notes, Comments, Chat, Transcript, Ask AI: the page's four,
three of its own for jumping around the video, one for writing about it, and a
finished stream's chat — to read while it
plays without leaving it for the details below. The button right of CC (`panelControl`) or
`g` (the `videoPanel` shortcut) opens and closes it; the × in its header closes
it too.

**Which tab.** Each video opens it on the tab the `video_panel_tab` setting names
(Settings → Player; `comments` to begin with; `lib/videoPanel.ts` holds it,
installed like the caption defaults). A tab picked on a video lasts for that
video. Transcript and Ask read the captions, so on a video that turns out to
have none they leave the tab row and a panel set to open on either opens on
**Info**, the one tab that costs nothing (`panelTabShown`); while the captions
are still on their way it waits on the tab it was asked for rather than
flashing through Comments and fetching them for nothing. Chapters joins the row
once the video turns out to have some, and Chat once the description says it was
a stream whose chat YouTube kept (`hasChat`). Chapters, Bookmarks and Repeat are lists
to jump around in, and Notes is somewhere to write, rather than somewhere to start, so
the setting doesn't offer them. It's off again for
every new video, for the Comments reason below.

**Tabs keep their state.** A tab stays mounted from the first time it's opened
on a video (`panelKept`), each in a `PanelTab`, and switching only hides the
others; closing hides the whole panel the same way (`open`). So where you'd
scrolled to, the replies you'd opened, a translation, the transcript's place and
a half-typed question are all still there when you come back. Hidden by
`visibility`, not `display`: a box taken out of layout can come back scrolled to
the top. Hidden elements take no clicks, so a closed panel doesn't block the
video. A new video starts over.

**What each tab shows** is the watch page's own data, passed in as children, so
a tab opened here after its twin below fetches nothing twice:

| tab | on the panel |
|---|---|
| Info | title, channel, views and age, the description (timestamps seek) |
| Chapters | the chapters on the bar (see "Chapters"), each its picture (`MomentThumb`), time and title; the one playing is lit |
| Bookmarks | `marks.bookmarks`, the ticks on the bar as a list, the last one passed lit, each with its picture (`MomentThumb`), a pencil to write its note and a × to remove it. A row reads its note, else — dimmer — what's being said at that moment (the transcript row spanning it), else the chapter it's in: a bare timestamp says nothing about why you marked it. Empty, it says which key makes one |
| Repeat | `marks.loops`, the passages the repeat menu lists, the running one lit; each its start's picture, its range, and its note or — dimmer — what's said at its start, with the same pencil and ×. Pressing a row does what the menu's does: another passage starts (from its top), the running one stops |
| Notes | `NotesPanel`, its own fetch — see "Notes on a video" below |
| Comments | `CommentList compact`, from the same `useComments` feed as the tab |
| Chat | `ChatReplay`, its own fetch, only on a finished stream with a chat replay. Opening it the first time starts the backend's fetch and says how far it has got (`Fetching the chat replay… 27:06 of 3:05:48`, with a bar); after that it's one read. It draws the messages sent up to the play head, the last `CHAT_WINDOW` (150) of them, newest at the bottom and kept there as the video plays; the channel's name on yellow, moderators blue, members green, a Super Chat's amount on amber, custom emoji as pictures, and each message's time seeks. Scroll up to read and the list holds where it was (`heldEnd`) rather than sliding under you, until you scroll back down or press Sync to video — only your own scrolling holds it (a wheel, a touch, a key, the scrollbar); a box that changes size keeps its newest message in view. A failed fetch says why and offers Try again. The header's person icon hides or shows who wrote each line (`hooks/chatNames.ts`: one switch for here and the overlay, kept in this browser; a Super Chat still shows its amount). Where neither a time nor a name starts a line — the overlay with names hidden — a small person icon does, in a column of its own so a wrapped message indents under its text and reads as one, coloured as the name would have been (yellow, blue, green). **Float over the video** moves it onto the picture, and the button beside it sends it flying across the picture as 彈幕 (both below) |
| Transcript | `PanelRows`: the page's rows, in the language picked there, following the play head in its own box; scroll away and Sync to video brings it back. Search and the language menu stay on the page's — too narrow here to do either well. The rows and the play-head tick run while **either** place shows it (`transcriptWanted`) |
| Ask AI | `AskPanel inPanel`: fills the column, question box at the foot. The thread is the server's, so either place shows the same conversation when it opens |

**Where it sits.** `PANEL_WIDTH`, 31.25% of the player (320px over a 1024px
one), never less than 12 panel units, so a phone-sized player's panel stays
readable. All nine tabs and two buttons need about 23 units on one line, so on a
narrow player the tabs wrap onto a line of their own rather than squeeze — on a `bg-black/65` blurred backdrop, flush with the player's top and side edges. It's in the
player box, so it goes to fullscreen with it. It reaches the bottom edge while
the controls are hidden; while they show it stops just above the progress bar
(`panelBottom`): 4.5rem over our own bar, whose progress bar's hit area starts
4.375rem up, and the captions' `max(11%, 5.5rem)` over YouTube's. It's anchored
at the top, so only its foot moves and what you're reading stays put. Our bar's
box starts 2rem above its progress bar — a transparent fade — so that box takes
no pointer itself; only the box around its progress bar and button row does,
padding included (`takesPointer` in `LocalControls`). Otherwise the fade sat
over the panel's last lines and swallowed every click on them — and the padding
counts because a press on the strip under the buttons, left to fall through,
played or paused the video. Its one
rounded corner is the inner foot, when it stops short of the bottom. While it's
open, captions still centre on the whole picture, and a line too long for that
slides away from the panel rather than under it (`CaptionRow`: the row stops at
the panel's edge, and a panel-wide spacer at its far end is the only thing that
shrinks). With the panel open both edges keep just 0.5rem
(`CAPTION_PANEL_GAP`) instead of the usual 5%, and a caption wraps only once it
has the whole row. The Up next screen's shade takes the rest of the frame beside
it when the video ends, which would otherwise black the panel out at the one
moment there's time to read it; its card stays centred on the whole frame, a
pad on the far side balancing the panel. On a player too small for that at the
card's full width, the pad gives way and the card slides off the panel rather
than shrinking.

**Its size.** The panel scales with the player the way the captions do:
everything in it — type, spacing, icons, avatars — is sized in `PANEL_UNIT`
(`VideoPanel`), 14px over a 1024px-wide player and proportional to it from
there (floored at 12px for a small one), and its width follows the player too.
It needs no per-tab sizes because Tailwind's `text-xs` / `p-3` / `h-7` read
theme variables (`--text-xs`, `--spacing`), which `.panel-type` in `index.css`
redefines from `--panel-unit`. That unit is a registered `@property`, so its
`cqw` resolves once, against the player box, rather than at each use. Every
tab's body text — description, comments, transcript lines, Ask AI's answers and
question box — reads at the one `--panel-body` size with snug leading, so
switching tabs never changes the size of the words.

A button in its header moves it between the right and left sides — whichever
half the video isn't using — and that choice is remembered
(`ytfeed:video-panel-side` in localStorage; a layout preference fetches nothing,
so it may carry over). At the narrowest widths the tabs and the two buttons go
on separate lines.


### The chat over the video (`ChatOverlay.tsx`)

For watching with a stream's chat rather than reading it: the panel's Chat tab
has **Float over the video**, which closes the panel and lays the chat straight
on the picture.

- **Lighter than the panel.** No times, no blur, and a backdrop you step through
  from the strip — none, light (`bg-black/25`, the default) or darker
  (`bg-black/45`). Each line carries a text shadow (`.chat-on-picture`), the way
  captions without a box do, so it reads over a bright frame with no ground at all.
- **Put where the picture can spare it.** Drag the strip along its top to move
  it; drag either lower corner to size it (the left one keeps the right edge
  where it was). Kept in `ytfeed:chat-overlay` as shares of the player box
  (`lib/chatOverlay.ts`), with whether it's on, so it keeps its place and
  proportion through a wider window or fullscreen, and a later stream opens its
  chat the same way. `clampBox` keeps it inside the player and no smaller than
  16% × 18% of it.
- **Drags survive the embed.** Over the YouTube iframe the pointer soon leaves
  this page, and the iframe keeps every event after that — the drag would never
  hear the button come up. So the drag is followed on `window`, from listeners
  added in the press itself (a quick flick's first moves land before any
  re-render), and a fixed shield covers everything while it lasts.
- **The strip and corners** show while the pointer is over the chat, and always
  where nothing can hover. The strip also has the names switch (the tab's
  own, so hiding them here hides them there), **Back to the panel** (the panel
  opens on Chat) and close. Clicks inside it stay inside: none reaches the
  player to pause it.
- **One fetch.** The overlay and the tab read the same `useChatReplay`, started
  by whichever shows the chat first; the play-head tick runs while the overlay
  is up (`timeWanted`).

### 彈幕: the chat across the picture (`Danmaku.tsx`)

The third way to see a stream's chat: each message flies across the picture
from right to left, coming in at the moment it was sent.

- **On its own switch.** `n` (the `danmaku` shortcut) or the Chat tab's
  screen-with-lines button turns it on or off; on a video with no chat replay
  the key does nothing, rather than change a setting nothing shows. It flies alongside the chat in the panel, the floating one, or
  neither, and reads the same `useChatReplay`, so it fetches nothing again.
  Its settings are kept per browser in `ytfeed:danmaku` (`lib/danmaku.ts`).
- **Where a message is comes from the play head alone.** It came in at the
  right edge when it was sent and has moved left at one speed since, counted
  in seconds of video: a point crosses the picture in 11, 8 or 5.5 seconds at
  1× (Slow, Normal, Fast). So it keeps pace with the playback speed and stands
  still while paused. After a seek, the screen is what it was at that moment,
  rebuilt from the messages sent in the two crossings before it.
- **It moves only so fast.** Past `MAX_FLY_RATE` (1.5×) a message flies as at
  1.5×, however fast the video: at 2× a Normal crossing would be 4 seconds,
  too quick to read. It still comes in when it was sent, and flies by a clock
  of the screen's own (`screen`), the play head's up to the limit and a share
  of it beyond, so a speed crossing the limit moves nothing. Lanes go by that
  clock too: a faster video sends more than the same screen holds, and more is
  skipped.
- **Lanes.** The text is sized like the captions (2% of the player's width at
  100%, never under 14px), the lanes 1.4 lines apart, as many as the display
  area holds. A new message takes the lane that has stood free longest, so the
  chat spreads over the whole area rather than crowding its top; a lane is
  free again once its last message has wholly come in, plus two lines of gap.
  With every lane taken a message is skipped: shown late, it would no longer
  match the picture. Colours follow the chat's: the channel yellow,
  moderators blue, members green, a Super Chat's amount on amber, custom emoji
  as pictures. A moderation bot's replies to spam (`@nightbot`, listed in
  `BOTS`) stay in the chat, where its name is on them, and don't fly.
- **Run by the compositor.** Each crossing is a Web Animation at the playback
  speed, so it moves a fraction of a pixel at a time whatever the page is busy
  with. One loop reads the player each frame, lets in what's due and drops
  what has left. The embed says where it is only a few times a second, so the
  loop carries a drawn play head on between its reports and eases it toward
  them. That head never goes back but for a seek back of a second or more, and
  jumps forward only for a seek of a second and a half or more.
- **Made up, not jumped.** A message that strays from the head runs a fifth
  slower or, when behind, up to twice as fast until it's back, so a short hop
  forward or a new speed reads as speeding up. The speed goes through
  `updatePlaybackRate`: written straight to `playbackRate`, Chrome holds the
  animation still until the compositor has it, and adjusted every few frames
  that stopped every message, then let it jump.
- **A bigger player** has taller lines: the lanes are spaced afresh, and what's
  flying moves to its lane's new height and crosses the new width from where it
  had got to. The display area is only a resize too, so dragging its slider
  starts nothing over.
- **On our bar**, beside CC: a click turns it on or off, and hovering opens its
  settings. They are the display area (how much of the picture's height, from
  the top, it may fly over: 10–100%, 40% by default, since the captions sit
  along the bottom), the size (stepped by 10% from 100%, like the captions'),
  the speed, the opacity (50% by default, so the picture shows through), and
  whether repeated phrases are counted. A touch opens
  the settings, whose switch does what the click would. Over a bare embed the
  Chat tab's button is the way.
- **What the chat is saying together is counted at the right**
  (`DanmakuPhrases.tsx`, `lib/chatPhrases.ts`): the votes when a streamer asks
  for a or b, the chant when a play sets everyone off. A phrase starts as
  something people send on its own, so 了 and 的 never count however often
  they're typed: 5 people for a single word, 3 for two or more (`9哥`), and a
  row shows once 5 people have said it within 15 seconds, sentences included.
  It's read the same however it was typed (`A!`, `a` and `a a a`; `777` and
  `77777`; `？？` and `?`; `-1` stays apart from `1`). A message up to 5 words
  longer counts for a phrase it holds, so `i choose a` is a vote for `a`, and
  each message counts once, for the longest it holds. A shorter phrase takes in
  the longer ones around it (`同意` takes `同意了`), but not those that outweigh
  it when two do (`牛逼` in `許哥牛逼` and `9哥牛逼`) or it's one word (`哥`, as
  `哥哥` reads, in `9哥`). A person counts once, a phrase is named as people
  sent it on its own, the way most did, and a moderation bot isn't heard. What
  nobody sends on its own still counts when it suddenly runs through the chat,
  the name in `許哥好開心` and `許哥高興`, or `內戰` when that's the talk: 5
  people within 15 seconds, 5% of the chat at the time and 4 times its usual
  share. Its row is everyone who mentioned it, so `許哥 ×59` can show above the
  `許哥牛逼 ×33` it includes, unless that's nearly all of it; a piece cut out of
  a longer word doesn't count (`意收購`, always after 惡), and two that mostly
  come in one message are one row (`今年不一樣`, from `今年` and `不一樣`). It's
  debounced: a row stays while someone says it within 10 seconds of the last,
  its count only rising, then fades. Up to 5 rows show, the ones most people are
  on, biggest first; when two are level, the one that got there first stays
  ahead, so two neck and neck don't swap back and forth, and a row that
  overtakes another slides past it. A row's text grows with its count, by the
  logarithm (5 people at the text's own size, 100 or more at 1.8×), and the
  number pops as it goes up. Worked out once from the whole chat, it depends
  only on the play head, so a seek lands on what was showing then. The rows stay
  solid whatever the opacity: they're there to be read, with the 彈幕 flying
  under them.
- **A speed set behind the player's back** — by another extension's speed
  control, on the video inside the embed — leaves the player saying 1× and
  carrying its time on at 1× between the video's reports of where it is, so
  its time creeps, then leaps, every half second or so. `lib/trueClock.ts`
  reads the real speed off the leaps of the last 2.5 seconds, and the real time
  off the last, and the danmaku runs on those until the player is right again
  (no leap for two of its gaps). Over one half-second gap, a report arriving a
  few hundredths late would make 1.3× read now 1.25×, now 1.35×; over the
  window it doesn't, and a reading has to move clearly past the halfway mark
  before the speed changes. A last pair far off the reading is a new speed,
  caught by the second report after it, if that leap is the size the speed
  says. Leaps closer than 200ms are the time wobbling, and it starts over. The
  bar's speed button shows the speed too (see *Playback speed*).

### Notes on a video (`NotesPanel.tsx`)

The panel's Notes tab, for what you want to remember about a video: **labels**
(comedy, rewatch), **fields** that each hold several values (Actors: Ann, Bo),
and a free-text **note**. Yours alone, like bookmarks, and kept by the server
(`/api/notes`, see the backend README), so they're on every device.

- **Saved as you go.** Every change schedules one `PUT` of the whole tab, 700ms
  after the last one (`SAVE_DELAY_MS`), and the foot of the tab says Saving… /
  Saved. Leaving the video, or the page (`pagehide`), sends whatever is still
  waiting, with `keepalive`. Nothing is sent before the video's notes have
  arrived, so an empty tab can't overwrite them, and opening the tab alone
  saves nothing. Keyed by the video, so a new one starts fresh.
- **Entry boxes.** Enter or a comma adds what's typed (not mid-IME, where Enter
  picks the characters); Backspace in an empty box takes back the last chip;
  leaving the box adds what's in it. A new field takes the cursor straight to
  its values. Escape gives the keyboard back to the player, as in Ask — and
  while you're typing, the player's shortcuts stay out of it (they ignore keys
  from inputs and textareas), so "k" in a note is a letter.
- **Suggestions** come from your other videos (`/api/notes/suggestions`), most
  used first: labels for the label box, field names for the new-field box, and
  for each field the values that field has held — matched by name in any case,
  so the second video's "actors" offers the first one's "Actors". Shown through
  the browser's own `<datalist>`, minus what's already there; a pick from the
  list adds it whole.
- **Tidy by the server's rules.** The same label in another case is the same
  label, here and on the server, which also trims, drops blanks and folds two
  fields of one name into one. A field with no values yet is kept: it was made
  on purpose and is waiting for them.
- **On the cards.** Each save's answer goes into `notesStore`, the map the
  cards draw their labels and fields from, so the feed behind the watch page is
  already up to date. A field with no values yet has nothing to show there.

### Comments (`Comments.tsx`)

The Comments tab, and the same comments on the panel over the video. The tab is
in the **left** column, so an open transcript is still the only thing that
changes this pane's shape.

The fetch lives in `useComments(videoId, sort, wanted)`, called once by
`WatchPage`, and both views draw from what it returns — so whichever you open
first does the fetching and the other reads what's in hand. `wanted` is "the tab
is showing, or the panel is open on its Comments tab". Going back to Info and
returning reads what was already fetched too.

**On the video**, the comments are `CommentList` with `compact` on: smaller
avatars and tighter spacing than the tab, same threads, replies, seeking
timestamps and Translate.

Everything about it follows one rule: **nothing is fetched until you open it.**
No hover prefetch, no warm-up while the video plays, and no remembered "open"
state carried to the next video — that last one is the subtle way this would
break its own rule, since a remembered preference would fetch on every video you
opened afterwards. A new video starts back on Info and drops what it held; the
fetch is keyed on the switch *to* the tab, so a new video arriving while it's
open doesn't count as asking. Reopening
the same one inside half an hour is instant anyway (the backend's cache).

The reason is cost: comments come from yt-dlp walking YouTube's own pages rather
than the Data API — free of quota, but ~2.2s. Replies cost ~15s, because YouTube
serves them a thread at a time, so they're a **second walk behind the first**:
the comments appear at ~2s and are readable straight away, and the reply counts
fold themselves in when the deeper walk lands (a quiet "loading replies…" above
the threads says why they're late). Opening the tab is the one ask —
a button for the second half would be asking the reader about our fetch
strategy. Switching sort afterwards keeps the depth already paid for, in a
single request.

Top / Newest is a menu on the Comments pill itself, opened by pressing the pill
while its tab is showing — a second press on the open tab had nothing else to
do, and it saves the comments a row for two sort pills. So the sort is the
page's and comes down as a prop; a sort picked before anything is fetched just
sets the order the first fetch uses.

Three things can be in flight at once — both walks and a sort change — and they
finish out of order, so a `turn` counter marks which request is current and
stale answers are dropped. That's also what stops a walk started on one video
from landing in the next one's panel.

**Replies chain, and are drawn nested.** A reply can answer another reply — four
levels deep in an ordinary thread — and each level is drawn a step further in
with a rule down the left, the way YouTube draws it. The indent stops after
`MAX_INDENT` levels and only the rule continues, so a long argument can't walk
itself off the right-hand side into a column two words wide.

One toggle governs a whole thread, and its count is **every** reply beneath the
comment rather than only the direct ones — that's what "12 replies" means to
someone deciding whether to open it. Nested replies carry no toggle of their
own: the thread is already open, so its shape is simply shown.

Timestamps in comments are seek buttons, via the same `linkify` the description
uses (moved to `lib/richText.tsx` when this arrived, so both can share it).
"Skip to 12:40" is written on the assumption that whoever reads it is sitting in
front of the player — here they are.

**Translate.** A comment in another language than the translate target gets a
**Translate** button beside "Read more", the way YouTube's own comments do.
The target is the `translate_lang` setting (English, 繁體中文, 日本語, 한국어,
ไทย or Tiếng Việt), or the app language while that's left on "Same as the app"
(`translateTarget()` in `lib/i18n.ts`).
"Another language" is `looksWrittenIn`: the share of the comment in the
target's script, counting a CJK or Thai character and a word of anything else
as one unit each, so a Chinese comment about an iPhone is still Chinese.
Simplified Chinese counts as Chinese; Japanese needs some kana, since kanji
alone reads as Chinese; Vietnamese is told from English by the letters only it
has (ơ, ư, đ, ạ…), which turn up in most of its words; a comment with no letters
offers nothing. The press posts that one comment to
`/api/feed/comments-translate` with the target; the translation replaces the
text in place (timestamps in it still seek), and the button becomes **Show
original**, which toggles without asking again. A failure says so under the
comment and the same button tries again. Nothing is translated until you press:
most of a section is never read.

### Downloaded videos play from disk

A video with a finished download plays from `/api/downloads/:id/file` instead of
the embed — no ads, no embedding restrictions, and it keeps working offline — and
still gets the whole page around it: title, description, transcript, history,
captions. That's also why the Downloads page has no player of its own; its cards
open this overlay like cards anywhere else.

Only the *player* differs. The rest of the component drives whatever is playing
through **`PlayerApi`**, the slice of the YouTube IFrame API everything here uses
(volume 0–100, state codes 0/1/2). `localPlayer(el)` wraps a `<video>` in that
same shape, so history reporting, the resume seek, the caption ticker, the shared
volume store and every keyboard shortcut work identically on either source.

**Choosing the source** happens once, when the downloads list is known, and is
never revisited:

- *Never revisited*, because swapping players mid-playback would drop the video
  back to 0:00. A download that finishes while you watch applies next time.
- *Wait for the list*, because it's fetched once at startup: on a cold load of
  `/watch/:id` it can still be in flight, and reading the empty list as "not
  downloaded" left downloaded videos playing from YouTube — intermittently, since
  opening from a page you were already on was always fine. `downloadsKnown` (set
  in the fetch's `finally`, so a failure still counts as an answer) gates the
  decision, and **neither** player is built until then — a frame of black beats
  the wrong player.
- Only `status === 'ready'` counts. A queued or failed download has a row but no
  file to serve, so those still use the embed.

**Our own control bar** replaces the browser's native one, which can't show a
scrub preview. It carries play/pause, mute + a volume slider with the level beside it as a
percentage (the shared, persisted store, so a level set here follows you to the
next video; the slider is in a panel that opens over the button on hover, with the
**volume balance** settings (below) above it, but the percentage is always on the bar), a
**speed** menu (below), the clock,
the CC button, pin and fullscreen — everything with a keyboard equivalent
(`k`, `m`, `c`, `p`, `f`, `,`/`.`). It shows while the pointer is over the player or while paused,
and mirrors the element's own events rather than polling, so a keyboard seek or
the resume jump moves it too.

**Focus mode** (`hooks/focusMode.ts`) takes the bar's three ways up and keeps
one. Ordinarily it rises for the pointer moving over the video, for the video not
playing, and — in `WatchPage` — for any shortcut key, since a keypress is
evidence you're there and in fullscreen it's the only evidence there is. That
last rule is what makes the bar keep painting itself back over a video you're
steering by keyboard: every `k`, every arrow. In focus mode only the pointer
raises it, pausing included.

- **The overlays that answer a keypress are untouched** — the volume HUD and
  the captions. Those *are* the feedback for what you pressed;
  hiding them would leave the key doing nothing visible at all. It's the bar
  that stays down.
- **The cursor is the way back in**, which is also how you reach the button to
  turn it off again. Turning it ON with the pointer on the video doesn't yank
  the bar out from under the click that did it, for the same reason.
- **Persisted, and read through a ref as well as a hook.** It's about how you
  watch rather than what, so it follows you to the next video like the volume
  does; the key handler is bound once, so it would otherwise keep answering with
  whatever the setting was when the page opened.

**Balanced volume** (`hooks/balancedVolume.ts`) lets the shared volume stay where
you like it. Its three settings are in the volume panel, over the slider. Choosing
one is for the video you're on; **Set as default**, on the one chosen, makes it every
video's, across refreshes and Macs. A small icon by the
percentage says which is on: bars for Balanced, someone talking for Even voices.

| Setting | What it does |
|---|---|
| Off | the sound as it was uploaded |
| **Balanced** (`video`, the default) | one gain for the whole video, to −14 LUFS, so its soft and loud parts keep their difference |
| Even voices (`voices`) | follows the sound as it goes, bringing up a quiet speaker within a video. It flattens music |

**Balanced** needs to know how loud the whole video is. YouTube says so of its own
(`playerConfig.audioConfig.loudnessDb`), and the backend measures a file the first
time it's played (`/loudness`, see [backend/README.md](../backend/README.md)). For a
broadcast, a direct stream, or a file still being measured, `learnLevel` works it out
from what has played: freely for five seconds, then half a decibel a second, and down
at once for something loud.

- **YouTube turns loud videos down itself** and leaves quiet ones quiet, so over the
  embed only the quiet ones are turned up.
- **Turned down, the sound is only turned down.** Turned up (18dB at most), it goes
  through a limiter that catches the peaks.
- **An ad in front of a quiet video isn't turned up** with it.

**Even voices** takes the loudness of the last moment ten times a second, weighted
the way loudness is measured (rumble counts for little, voices for more), follows it,
and sets a gain between −12dB and +18dB. A light compressor evens out the rest.

- **Pauses hold the gain.** Anything 15dB under the programme is a pause in it
  until it has lasted two seconds, so the room isn't lifted between sentences.
  Below −50dB nothing is followed at all.
- **Down fast, up slowly**: a shout is caught in a quarter of a second, and the
  gain at most doubles in one.

For both:

- **The slider still means what it says.** An element's volume is applied before
  WebAudio sees the sound, so it's divided back out of what's measured. YouTube's
  own turning-down goes through the same volume and stays in: it's what you hear.
- **Off is off**: the sound goes round both the gain and the compressor.
- **The embed is levelled by the extension.** Its audio is out of a page's reach, so
  `useEmbedBalance` asks `extension/embed-boost.js`, which runs inside the frame, and
  the button shows once that has answered. The numbers and the levelling are mirrored
  there, and `embedBoost.test.ts` holds the two to the same gains. The protocol is in
  [extension/README.md](../extension/README.md).
- **An element is tapped only while it plays aloud and the context runs.**
  `createMediaElementSource` is a one-way door — from then on the element is heard
  only through our graph — so a context that couldn't start would mean silence.
  Paused for five seconds, the context is suspended and lets the audio device go.

**Playback speed** is the last of the per-video controls in that row, and the one
thing `controls=0` takes away from the embed that we hand straight back. It ships
with YouTube's own eight rates (0.25× to 2× in quarter steps) and is a **setting**
(`playback_speeds`, `lib/playbackSpeeds.ts`) — someone who wants 0.1 steps wants
them here. A menu rather than a click-through cycle: too many to step past one at
a time, and the button has to say which one you're on anyway. It opens the way
the volume slider does — on hover where there's a pointer, centred on the button
and flush against it — and on a tap where there isn't. Fastest at the top, so
up means more there as it does on the volume slider.

- **One list does both jobs** — the menu and the keyboard's step. A menu that
  couldn't reach the speed the keys just set would be lying about where you are.
  Normal speed is forced into any list you save: it's where every video starts
  and the one rate you must be able to get back to.
- **The player is the source of truth**, not this component. The slower/faster
  keys change the rate on the player directly — from `WatchPage`'s handler over the embed, from
  `LocalWatchPage`'s on a local file — and the bar reads it back on the same poll
  that carries the clock, so the label follows a speed it never set. A second
  copy of the number here is the one that would go stale.
- **Even a speed the embed doesn't know.** Another extension's speed control
  sets the video inside the embed, which goes on calling it 1×. Its time gives
  the real speed away (`lib/trueClock.ts`, read every frame, since the poll's
  quarter seconds are too coarse), and the label shows that instead. It's held
  through a pause or a seek, and let go when the player sets a speed of its own
  or plays on a while at the one it says. A file's own `playbackRate` is the
  truth whoever set it, so this is the embed's alone.
- **It resets with the player**, since nothing persists it: a new video plays at
  1×, which is what a speed chosen for one video's narrator should do.
- **On a broadcast too, capped at the edge.** Watching behind the edge, faster
  is how you catch up; at it there's nothing ahead to play faster, so the bar
  drops anything above 1× back to 1× (see *Live broadcasts*).
- **Bare keys, unlike YouTube's.** It puts speed on shift+`,` and shift+`.`;
  nothing else here is a chord, and holding shift to nudge the speed is a key too
  many. `<`/`>` still work — it's the same key, and arriving on it with shift
  still down after a capital is a slip rather than a different intention.
- `nextSpeed()` steps from the *nearest* offered speed rather than from an index
  — a `<video>` takes any number at all, and the list can change under a video
  that's already playing — and stops at both ends instead of wrapping, because a
  keypress that drops 2× to 0.25× is never what was meant.

**Shortcuts are a setting** (`shortcuts`, `lib/shortcuts.ts`). `ACTIONS` is the
one table of what the player can be told to do, the key each ships on and the
label the settings page shows; `WatchPage`, `LocalWatchPage` and `PlayerMarks`
all ask `actionFor(e.key)` rather than comparing letters, so rebinding a key is
a stored override instead of an edit in three files.

- **Only what you moved is stored**, like `page_defaults` — put a row back and it
  follows the built-in default again, including if that default moves later.
- **A key can be taken away entirely** (`''`), which is a third state and stored
  as its own: a shortcut you kept hitting by accident is one you want gone, and
  "off" is not the answer "back on its default" gives. An unbound action answers
  to nothing, takes no key from anyone (so several may have none), and shows a
  dash where a tooltip would name its key — `Mute (—)` rather than `Mute ()`.
  Its button still works; only the key is gone.
- **`space` and `Escape` are not in the table.** Every player on earth plays and
  pauses on space (the handlers take it by `e.code`, so it works whatever
  `playPause` is bound to), and Escape closes what's open. The editor refuses to
  record either.
- **A shifted key is the key under it.** `K` is `k`, and `<`/`>`/`{`/`}`/`|` are
  `,`/`.`/`[`/`]`/`\` — you arrive there having just typed a capital, which is a
  slip rather than a different intention. Normalised on the way *in* as well, so
  a shortcut can only ever be stored unshifted.
- **The editor rebinds by listening, not by typing a key's name** — nobody knows
  whether it's `ArrowUp`, `Up` or `↑`. It listens in the **capture** phase so the
  key it's recording doesn't also do its job on the way past, and it refuses a
  key another action is on rather than stealing it silently, naming the action
  that has it.
- **Tooltips read the binding**, not a hard-coded letter: `Play ({key})` and the
  rest interpolate `shortcutLabel(id)`, so a rebound key can't leave the bar
  telling you to press the old one.

The **scrub preview** is a second, hidden `<video>` of the same file seeked to the
hovered time — the trick `VideoCard` already uses for download cards. The file is
local and served with range support, so the exact frame paints instantly and no
storyboard fetch is involved (YouTube's sprite sheets are a workaround for *not*
having the file, and fetching them would defeat playing offline). The popup holds
its last position and timestamp while it fades out; reading the live values would
snap it to the middle showing `0:00` on the way out.

Over the **embed** there is no file to seek, so the same popup is filled from
YouTube's storyboards instead (`lib/storyboard.ts`): a few JPEGs, each a grid of
thumbnails, positioned by `background-position` with `background-size` set to the
whole sheet. Frame size differs per video, so the scale is derived from the
popup's width (`scaleToWidth`) rather than fixed — otherwise the two previews
would be different sizes. Tile and sheet dimensions are **rounded together**, or
each tile shows a sliver of its neighbour. `WatchPage` only fetches the sheets on
the path that can show them; hovering the card on the way in usually warmed the
same server-side cache already.

`PREVIEW_W` (240) is the **one** number that sizes all of this — the popup, the
local `<video>`, the storyboard scale, and how far the popup may travel before it
stops. It caps out around there because the storyboard does: sheets arrive at a
fixed tile size (320×180 is typical), and scaling past that only magnifies JPEG.
A file on disk has no such ceiling, but one number keeps both sources in the same
popup, which is worth more. The stop is `PREVIEW_W / 2` (it's centred on the
cursor) **plus the bar's 12px gutter**, so at either extreme the popup's edge
lands on the end of the track instead of flush in the corner of the video, which
reads as clipped.

**The bar's metrics are YouTube's**, measured off `.ytp-chrome-bottom` on the
desktop player at 1280x720 rather than guessed at:

| | value |
|---|---|
| button box | **48x40**, and **no gap between them** |
| icon glyph | 24px svg, ~18–22px of drawing |
| clock | **14px**, 8px padding |
| progress track | **6px** tall, **8px** clear of the buttons |
| side gutter | **12px** |

The one that isn't obvious is the gap: YouTube has **none**. The rhythm comes
from padding *inside* each wide button, which is why its row reads as roomy while
staying compact — and why the hit target is far larger than the glyph suggests.
Small buttons with gaps between them get both halves wrong.

The hover affordance is theirs too, read off the stylesheet rather than eyed:
`.ytp-right-controls .ytp-button::before` is a 48px pill at `border-radius: 40px`
filled with `rgba(255,255,255,.1)` — `rounded-full` + `bg-white/10` on a box this
shape. Not a small rounded rect, and not a circle (YouTube only goes circular
below its xsmall breakpoint).

`BAR_BUTTON` is that button, and **every button in the row uses it** — including
the ones `WatchPage` supplies (captions, pin, open-on-YouTube). The caption
button keeps only what is genuinely its own: the active underline, and, in its
floating placement over YouTube's chrome, a bespoke box that lines up with the
iframe's row instead of ours. Re-stating the numbers per button is how they
drift apart; that is what this constant exists to prevent.

The right-hand group is `[resolution] [YouTube] [pin] [fullscreen]`.

The **resolution label** leads it. A file on disk simply knows its own height;
the embed only has YouTube's name for the quality it settled on, so
`lib/quality.ts` translates ("large" is 480p, "medium" is 360p — nobody guesses
those). It's polled with the clock rather than read once, because on auto the
quality drifts with bandwidth. Names that mean "not yet" — `unknown` before
playback starts, `auto` before it settles, anything unrecognised — hide the label
rather than put a word where a number belongs.

It is **read-only, and has to be.** `setPlaybackQuality` still exists on the
player but has been a no-op for years (called with `hd1080`, the video stayed at
640x360 — measured, not assumed). The setter that does work,
`setPlaybackQualityRange`, is not proxied across the iframe boundary: it is
`undefined` on a parent-side player instance, which carries 72 other functions.
Only a script running *inside* the embed can reach it, so switching quality would
have to go through the extension.

Over the embed the label only appears with the extension installed, since it
lives in our bar and YouTube's own bar is used otherwise. Downloaded and local
files always have it.

**Open on YouTube** sits next to it and carries the moment across:
`watch?v=ID&t=115s`, read off the player at click time rather than tracked in
state — a value wanted once per click doesn't earn a subscription that re-renders
the page four times a second. It works over a downloaded file too, since the
position means the same thing in the copy on YouTube. Clicking **pauses** on the
way out: the overlay keeps playing behind the new tab otherwise, and two copies
of the same audio is a worse greeting than pressing play again.
**Share**, in the actions under the title, is the other half: it copies the
plain `watch?v=ID`, no timestamp, since a link you send starts from the top.
It reads Copied, with a tick, for a moment after.

Against the embed without the extension, these float over the player instead —
its control bar is inside the iframe, out of reach — so the caption button, the
panel button, the two marks buttons and open-on-YouTube each render in two
placements from one definition (`captionControl` / `panelControl` /
`marksControls` / `youtubeButton`).

> **Trap:** the hover preview must be destroyed *before* the watch player is
> created. Both are YouTube players for the same video, and two live players for
> one video wedge the new one on a buffering spinner (unmuted icon, no sound).
> `VideoCard.openVideo()` therefore calls `teardownPlayer()` synchronously rather
> than pausing and letting the ~600ms idle timer clean up. This looked exactly
> like an autoplay-policy bug and wasn't.

---

## Phone and tablet

The app is built for a desktop with a keyboard, and it stays that way — the
shortcuts are the point of it. What follows is the smaller promise: that
nothing is *unreachable* without a pointer.

**Navigation.** Below `md` the sidebar becomes a drawer over the page
(`mobileMenuOpen` in `App.tsx`), opened from the top bar's menu button, and its
nav list is the way to every page. There's no bottom bar: it spent a strip of a
small screen on four of the nine destinations, a door the drawer already has.
Picking anything from the drawer closes it; a filter click inside it does not.
`Sidebar.test.tsx` holds that line.

**The top bar is fixed, so a notice rides in it.** Below `md` the bar is
`fixed` and slides away as you scroll, with `<main>` padded by its measured
height. A notice above the page (`ProblemNotice`) would sit under it
there, unseen, and push the page down by its own height. So on a phone it renders
inside the bar, on the header's ground (its tint is see-through, and the page
scrolls beneath), and is measured with it; on a desktop it stays above the page.

**Leaving a video.** The watch overlay is `z-[60]` — above the sidebar — and
opening a video pushes a history entry, so the way out is the browser's own:
its Back button, the mouse's back button, Alt+← / ⌘[, or a phone's swipe back.
The player keeps no back button of its own over the picture. `LocalWatchPage`
also closes on Esc.

**Hover is not a thing a phone has.** Tailwind gates `hover:` — and so
`group-hover:` — behind `@media (hover: hover)`, which makes
`opacity-0 group-hover:opacity-100` a control that is permanently invisible
where there is no pointer. `index.css` declares a `hoverable` variant for the
other half of that pair: `hoverable:opacity-0` hides a control only where
hovering can bring it back, and it simply stays visible everywhere else. The
reveal has to be prefixed too (`hoverable:group-hover:opacity-100`) — a custom
variant is emitted after the built-in ones, so an unprefixed reveal would lose
to the rule that hides it, at equal specificity, on a desktop as well.
`touchReveal.test.ts` enforces both halves across every component.

What that covers today: deleting a playlist, deleting a mark, dismissing a
summary notification, removing a local folder, hiding a channel, and the volume
slider in our own control bar (with a pointer it's in a panel that opens over the
mute button, under the balance settings; without one it sits in the row, always open,
and a button beside it opens those settings. The input is transparent, and
the component draws a block for each 10% behind it; `.volume-slider` in `index.css`
lines the two up). Three reveals are deliberately
left alone — the preview's volume slider and scrubber knob, and the up-next
peek — because they live inside a hover preview a phone never opens.

**The viewport.** The shell is `h-dvh`, not `h-screen`: iOS reports `100vh` as
the screen *without* its toolbars, which pushes the bottom of the page behind
them. `<main>` pads itself past the home indicator with
`pb-[env(safe-area-inset-bottom)]`, so the last row can scroll clear of it.

**The tablet seam.** `md` (768px) is where the sidebar comes back, which leaves
a 768px-wide tablet with ~528px of page. The time window and the sort row
therefore split at `lg`, not `md`: side by side at 768 the slider is narrow
enough that its twelve labels — absolutely positioned by percentage, so they
overlap rather than wrap — run together into a smear. Settings rows stack below
`sm` for the same reason: beside a wide menu, a 375px screen leaves the
description ~130px and six lines tall.

What is *not* fixed, and is the real fork: over the YouTube embed our overlays
wake on pointer movement, so with the extension installed (`controls: 0`, our
bar is the only one) a tap both raises the chrome and toggles play. Answering
that means designing a touch state machine for the player, which is the whole
couch-and-phone question rather than a patch.

## Tests

Component/behavior tests live in `src/test/` and run under Vitest + jsdom
(`npm test`). `src/test/setup.ts` wires up `@testing-library/jest-dom`, plus the
two shims Radix's slider needs to mount at all (below).

`npm run test:coverage` reports about 47% of `src/` by line, and the shape of
that number matters more than the number. `lib/` is at **98%** and `hooks/` at
**95%** — the window, the sorts, the URL round-trip, the shortcut table, the
stores, undo — because anything worth pinning has been lifted out of a component
in order to pin it. What's left uncovered is mostly `App.tsx` and `WatchPage.tsx`
*minus* their exports: JSX, and the embed wiring that only a real player
exercises.

So a fall in `lib/` or `hooks/` is a regression worth chasing; the total is
closer to a measure of how much markup the app has.

`@vitest/coverage-v8` is pinned to an exact version rather than a range, because
it has to match `vitest` build for build — a minor drift between them fails with
`coverageFilesDirectory is required`, which does not sound like a version
problem.

| File | Covers |
|------|--------|
| `PlayerMarks.test.tsx` | `b` / `[` / `]` / `\` and the bar's two buttons driving the same actions, the repeat button's on / off, the chapter menu (lists, lights the playing one, jumps without closing, Escape or a press outside closes it), the menus' pictures (`MomentThumb`: grabbed frame, else storyboard tile, else the bar's mark), notes on both kinds of mark (written in a menu, kept on Enter or a press outside, left on Escape, sent once a fresh mark is saved), the add-toggle tolerance, whether the head is standing on a mark, the loop tick, and how both are drawn — the bookmark's pin and the loop's ▶ ◀ markers |
| `LocalControls.test.tsx` | the `<video>`→`PlayerApi` adapter, scrubbing, volume, driving either source, the scrub popup (its frame, and where it stops at the ends), the live bar (its held track length, the speed dropping to 1× at the edge, an ended player read as a recording), and the marks in the track — including the **document order** that lets the loop's veil dim the fill without ever dimming the play head or a bookmark; and the speed button showing a speed set behind the embed's back, still through a pause |
| `AskPanel.test.tsx` | the streamed answer: frames split across network chunks, Markdown rendered as it lands, a citation that seeks, the play head riding along, what a refused question does to the box, and a reply that stops partway |
| `markdown.test.tsx` | the block parse (headings, both list kinds, nesting, paragraph joining) and — the reason it exists — a timestamp surviving a bullet, a bold run and a sub-item and still seeking |
| `NotificationBell.test.tsx` | the badge and its cap, opening the bell clearing it, the cover and its icon fallback, a summary row opening the video on its Ask panel while a failure row has nowhere to send you, and dismissing one row without touching the rest |
| `summaryStore.test.tsx` | the length reaching the server, the label appearing on the click rather than the round trip, coming back off when the request is refused, and holding its last known value when the server can't be reached — plus the filter's half of the store: the finished ids only, one landing mid-session, and the snapshot identity `useSyncExternalStore` would otherwise re-render forever on |
| `api.test.ts` | the error toast, `quiet` mode, reading the detail off a clone |
| `toastStore.test.tsx`, `audioStore.test.tsx` | the two external stores, incl. cross-tab volume sync and the undo toast: one press only, dismissing without undoing, and expiring sooner than an error |
| `undo.test.tsx` | the four undoable removals: that the server's receipt is what goes back, that a playlist item keeps its place, that a deleted download is fetched again, and that nothing is offered when nothing was removed |
| `theme.test.ts` | the theme setting reaching `<html>` and the copy kept for the next load, following the device, and that every class color is a token both themes define |
| `touchReveal.test.ts` | that no control is hidden behind a hover a phone can't perform — and that the reveal which brings it back is prefixed to outrank the rule that hides it |
| `time.test.ts`, `local.test.ts` | the clock, resume ratios, size formatting, the fetch helpers |
| `ext.test.ts` | the clean-embed capability: the marker, an unknown version, and that the answer is frozen for the page |
| `captionLines.test.ts` | which caption lines are up: the rolling two lines oldest first, the word-by-word reveal and its lookahead, sentences stitched across cues and broken mid-cue, CJK joined without spaces, a track with no punctuation kept one line per cue, and a long sentence cut into **even** pieces rather than a runt at its only comma — but left whole for the transcript |
| `dictionary.test.ts` | an entry split at its seams for each dictionary that ships with macOS — the Oxford heads and senses, a lone sense under its part of speech, numbers inside an example left alone, a Chinese head untangled into word, zhuyin and pinyin with its Cangjie code dropped, 譯典通's two pronunciations, abbreviated parts of speech, examples and closing sections (and 同義詞 inside a gloss left alone), the thesaurus's `|`-separated examples not taken for a head — and the client asking once per term, remembering where there was nothing, and stopping when the server has no dictionary; and the word under the pointer for one no dictionary has, unspaced Chinese cut into its words and nothing on a space or comma |
| `captionSlots.test.ts` | the menu's two slots: a replaced Main drops into an empty Second and leaves a chosen one alone, toggling off promotes, picking the Main as Second swaps |
| `channelCaptions.test.ts` | captions per channel: nothing kept by default, an unknown setting read as the default, on/off kept apart per channel, tracks (AI translation among them) kept under `channel_tracks`, tracks kept earlier left in place under `channel_on` and found again, and a store that no longer parses |
| `captionPrefs.test.ts` | the saved caption look: the defaults, the second track's edge following the main's in an older save, the old `'line'` name for whole-sentence mode, an older build's size clamped rather than dropped, and a tenth staying a tenth |
| `PanelRows.test.tsx` | the list behind the panel's Transcript, Chapters, Bookmarks and Repeat tabs: a row seeks (and says which row it was), a row's own `when` and line, one being written on showing its editor and no longer seeking, the active one is marked, a picture sits inside the row's seek button while its remove button sits beside it, the empty line gives way to *Translating…*, and following stops when the active row is scrolled away until Sync to video or a click resumes it |
| `frameGrab.test.tsx` | `useFileFrames` against a stand-in video and canvas: the moments grabbed in turn, each once, kept for the session, the last stopping short of the end, and nothing without a file |
| `storyboard.test.ts` | picking a scrub frame: the walk across a sheet, crossing sheets, clamping, and scaling to a width |
| `quality.test.ts` | the resolution label: the names that say nothing on their own, and the ones that hide it |
| `timeWindow.test.ts` | the time-window ladder: clamping, snapping, and the `age` round-trip |
| `TimeRangeSlider.test.tsx` | the two thumbs, the tick notches and their alignment, clicking a label, and the keyboard |
| `chatOverlay.test.tsx` | the floating chat's box kept whole and inside the player, moved by a drag and stopped at the edges, sized from either lower corner (the left keeping its right edge), the backdrop stepping round, and the layout kept and read back from a store it can't parse; then the overlay itself: no times, placed where it was put, moved and resized by dragging (as shares of the player), the backdrop, hiding names from its strip (for the tab too: one switch) and a person icon then starting each message in the role's colour, Back to the panel and close, and its clicks kept from the player under it |
| `ChatReplay.test.tsx` | the Chat tab: nothing fetched until something shows the chat, names hidden on asking and kept so (a Super Chat's amount staying), Float over the video, messages up to the play head and more as it moves, a note before the first, only the latest stretch of a long chat drawn, the fetch started on first opening with its progress, polling until it lands, a failure saying why and Try again starting it over, the channel, moderators, Super Chats and custom emoji drawn as such and a message's time seeking, and the list holding while you read back until Sync to video — but not through a scroll nobody made |
| `chatPhrases.test.ts` | a message read the same however it was typed and kept apart from what only looks alike (`-1` and `1`); a phrase taking enough people within the window, a person counted once and a moderation bot not heard; a word many people mention though nobody sends it alone, beside a longer row it holds or not, and never a piece of a word or what the chat always says; a longer message counted for the phrase it holds but not a sentence, or a word, that happens to contain it; a vote side by side; named as people sent it on its own; a phrase of two words found from few alone and more in sentences, a single word needing the full number; two phrases outweighing a fragment they share, and a phrase outweighing a single word; the size a count is drawn at, and where it stops growing; and what shows at a moment: from when it caught on, its count only rising, until it's gone quiet, the same after a seek, and only the rows most people are on, biggest first, the one that got there first staying ahead of one that draws level |
| `DanmakuPhrases.test.tsx` | the counts rising as the video plays, a row sized by its count, the number's pop starting again only when it goes up, rows sliding when they change places and only then, a row fading as it goes quiet and then dropped, staying solid and clear of the panel, a custom emoji as its picture, and no timer left behind |
| `danmaku.test.tsx` | the lanes (the one free longest, room behind a message growing with the text, resizing keeping what's held) and the settings kept and read back from a store it can't parse; a message's text, colours and Super Chat amount, and a moderation bot's reply left out; messages let in at the right edge and carried by the play head, keeping pace with the speed up to the limit and no faster past it, even after a seek, a speed crossing it moving nothing, stacked in lanes and skipped when none is free, and the screen rebuilt after a seek; then on a stand-in compositor that, like Chrome, holds an animation still after a direct write to `playbackRate`: pausing, every message moving step by even step through a speed change, never backwards however the player's time wobbles, even at a speed set behind the player's back, past the limit, and through a change of it, redrawn only on a real seek back, and a new width crossed from where it had got to; the display area keeping what's flying; and the bar's button and settings |
| `trueClock.test.ts` | a speed set behind the player's back read off where it keeps putting its time right, faster or slower than it says; the player's word when that's right, and again once it's right again; a steady reading however late each report arrives, a new speed still caught at the second report, and a held speed kept through a pause and let go |
| `NotesPanel.test.tsx` | the Notes tab: what was written before shown, labels added by Enter or comma and one in another case refused, a field of several values with one removed, a new field taking the cursor, Backspace taking back the last, the note saved once after typing stops, a pending save sent on leaving, nothing saved just for opening, suggestions minus what's there, a save reaching the cards as the server kept it, and Escape handing the keyboard back |
| `VideoPanel.test.tsx` | that the panel over the video keeps a tab's state when you switch away and back, and when you close and reopen it, and that closed it's out of reach |
| `Comments.test.tsx` | that nothing is fetched before the tab opens, that the panel on the video and the tab share one fetch and the panel's side button moves it, that coming back to it refetches nothing, a sort picked before opening fetching in that order, that a new video starts closed without fetching, the replies walk following the comments on its own (and failing without disturbing them), a chain of replies nested under one count and one toggle, a timestamp in a comment seeking the player, and disabled vs empty |
| `presets.test.ts` | filter presets: what a page captures, what it trims on the way back in, when a preset counts as the one in force, and an empty watch list counting as a selection where a null one doesn't — and the length buckets, whose empty list is the default and so counts as nothing; plus the three calls behind the row, where an unreachable server has to read as "no presets" and a refused save as nothing added |
| `channels.test.ts` | the two calls behind all three ways of adding a channel by hand: the query encoded rather than pasted into the URL, a lookup miss answered in place instead of toasted (it's the call's ordinary negative answer), and a failed *add* still shouting — since that one you asked for |
| `ChannelBrowse.test.tsx` | the page of a channel you don't follow: which list each control asks for, a playlist opened and left, the next page by its token, cards leaving out what YouTube's lists don't say, one lookup however the search changes, and a list that can't be read still offering to add the channel |
| `ChannelPage.test.tsx` | a channel page confined to a search: the words riding along beside the window and the sort, trimmed (and blank meaning no search at all), the list starting again rather than appending when they change, and an empty result naming both the words and the range; plus the length buckets going to the server, this list being paged |
| `shortcuts.test.ts` | the key table: what a keypress means, a capital and a shifted punctuation key reading as the key under it, an override answering on the new key and no longer the old one, a stored value it can't use dropped rather than shadowing a default, and the conflict the editor asks about — against the draft being edited, not the keys in force; and the danmaku on `n` unless something was moved there first |
| `playbackSpeeds.test.ts` | the speed list: what a stored value is tidied into (sorted, de-duplicated, normal speed forced in, capped in length), what the settings field accepts and what it refuses outright, and `nextSpeed` stepping through *your* list from the nearest speed and stopping at both ends |
| `playerSettings.test.tsx` | the two editors: a tidied list saved on blur and on Enter, text that isn't speeds refused instead of salvaged, Escape putting the field back — and, for shortcuts, a key recorded by being pressed, a taken key refused by name, a row put back on its default stored as nothing at all, and space declined |
| `focusMode.test.tsx` | the preference under the bar's button: off until asked for, reaching every reader, written down, and taking the other tab's word for it |
| `VideoCard`, `VideoRow`, `Sidebar`, `TopBar`, `TimeSortControls` | the feed surfaces — including the sidebar's length chips: rendered only where a page can use them, which one was clicked, and "select all" turning on only what is off; and that the sidebar offers all nine destinations at every width, since on a phone its drawer is the only nav |
| `appHelpers.test.ts` | the pure helpers `App.tsx` exports: the window, the sorts, the tag selection and its exclusions, the URL round-trip, `pageFilters` closing the length buckets in Shorts mode but only where that mode governs the list, the three watch statuses — including the two ways of saying "no filter" and the remembered choice a bad storage value falls back from — and the length buckets: each boundary second landing in the longer one, a runtime of 0 landing in none, and both ways of meaning "any length" |
| `deploySetup.test.tsx` | deploying it yourself, from the browser's side. `SecretField` works with information the server won't give it: it starts empty however set the key is, so "set" has to be said another way — which is also why an empty field can't mean "clear this" and Clear is its own button. Plus `SignInGate`'s third state: an unclaimed deployment offers the claim screen rather than telling you to open a link nobody has sent you, and a server it can't ask is treated as claimed |
| `backend/tests/test_api_contract.py` | not in this directory, but about it: every `/api/…` literal in `src/` has to resolve to a route the backend serves. These tests stub `fetch`, so they answer whatever URL they're handed and a renamed route breaks nothing here — it breaks in the browser |

Four jsdom gaps have to be papered over, and each is a stub rather than a
behaviour change: `isContentEditable` is not implemented (so the shortcut guard's
own property is set by hand), there is no pointer capture (the scrub handler
takes it before seeking, and an unstubbed call throws before the seek), there is
no `ResizeObserver` (Radix's slider tracks the track's width with one, and throws
on mount without it), and every element measures zero, so the progress bar is
given a rect.

A fifth can't be stubbed, only worked around: **jsdom discards `clamp()`**. Set
one and the property reads back `''` with the style attribute `null`. So nothing
positioned that way can be asserted through the DOM — a test that seems to pass
is measuring something else. That's why `previewLeft` is exported from
`LocalControls` and its CSS asserted directly.

`VideoCard.test.tsx` has an `it.fails` pinning a **known bug**: a modifier-click
opens the in-app watch overlay as well as the YouTube tab, because the anchor's
early return doesn't `stopPropagation` and the click still reaches the card
wrapper. `PlayerMarks.test.tsx` pins another: a `b` pressed before the bookmark
list finishes loading is wiped from view by the load handler, though the POST
still saves it.

### Waiting for the right thing

`PlayerMarks.test.tsx` presses `b` twice in several tests, and what the second
press does depends on whether the first one's POST has come *back*: a saved mark
is deleted on the server, while one still carrying its temporary negative id is
only dropped from view. Both are real behaviours, each with its own test.

Waiting on the request going *out* — `await waitFor(() => expect(posted.length)
.toBe(1))` — doesn't tell them apart. The mock records `posted` inside the call,
so that condition is already true before the id exists; the test then turned on
whether the microtask queue happened to drain first, which under load it didn't,
about one run in three. `markAt()` awaits the save itself, and is what anything
pressing twice should use.

The general form: **wait for the state the next step depends on, not for the
request that will eventually produce it.** A test that waits on the wrong signal
doesn't fail — it quietly tests the other path, and reports that as a pass.

### End-to-end (`e2e/`, Playwright)

`npm run test:e2e` drives a real browser through the real app, for what jsdom
can't do at all: play a video, grab its frames onto a canvas, lay out a page.
`clamp()` above is one case — the up-next card's position is set with it, and
here it can be measured.

It runs against an app of its own. `e2e/serve.sh` builds the frontend and serves
it from a backend on port 8765, over a data directory (`e2e/.run`, wiped on every
start) that `e2e/seed.py` fills with a channel or two per spec, followed by the
account the claim creates. Every video a spec opens is **downloaded** — a
test-pattern file ffmpeg makes on the spot — so the watch page plays a file
rather than the embed, the same way every run; the rest are only listed. The
seed also gives the filters and lists their material (channel tags, Shorts,
watch history, a finished summary, a channel's built topics, imported videos,
Watch Later) and makes a folder of loose files for the local-folders spec.

Nothing reaches the real app or the outside. Search gets a Meilisearch of its
own, on port 7709 over a database in `e2e/.run`, indexed from the seed when the
app starts (without the `meilisearch` binary the index points at a dead port and
`search.spec.ts` skips). Outbound requests go through a dead proxy, the
OpenRouter key is blank, and the server's `HOME` is its own so it can't find the
real OAuth client. Sign-in is the real
first-run claim (`global-setup.ts`): the setup token from the data directory,
posted to `/api/setup/claim`, and the cookie kept for every spec.

What only YouTube knows — description and chapters, captions, comments — is
answered in the browser by `fixtures.ts`, per video, so a spec states what its
video has; so is Ask AI, whose answer arrives as the server streams one.
Thumbnails get one generated picture for all of them, so cards look as they do
in use. Any other request for another host is refused.

It uses the installed **Google Chrome** (`channel: 'chrome'`), headless. Playwright's
own Chromium can't decode H.264, and Chrome needs no download.

| Spec | Covers |
|------|--------|
| `marks.spec.ts` | a bookmark made with `b` shows a frame of its moment in the panel's Bookmarks tab and is there again when the video is reopened; the Chapters tab lists the description's chapters, each with its frame, and a click seeks; captions follow the play head |
| `loop.spec.ts` | a passage pinned with `[` and `]` plays round more than once without running past its end, until `\` lets go |
| `danmaku.spec.ts` | a stream's chat flying across the picture in one layer, each message once, with what it's saying counted at the side, and the switch taking the counts away and leaving the 彈幕 |
| `upnext.spec.ts` | the channel's next video is offered when one ends and opens on a click; Dismiss; and with the panel open on either side, the card stays centred on the whole frame, at full width, clear of the panel |
| `feed.spec.ts` | the followed channels' videos from the last 3 days, a wider window bringing in an older one (from a button, and by dragging the window's far edge), the sort deciding the order and surviving a reload, and each of Views, Hot, Likes and Like% putting its own video first |
| `history.spec.ts` | a video reopens where it was left, one left near its end starts over, and History lists it and gives it back after a removal is undone |
| `library.spec.ts` | Save to Watch Later and find it there; a playlist made from a card's menu holding the video, with a removal undone; the card's playlist badge appearing on a save, left off on that playlist's own page, and gone after a removal; a card badging its video's labels and fields but not its note; Imported listing its videos, with a removal undone; and the page-scoped search on Downloads, History, Watch Later and Imported narrowing each list |
| `local.spec.ts` | a folder added by path lists its files with the lengths ffprobe read, and plays one |
| `player.spec.ts` | the keys, read off the `<video>` itself: `k` play/pause, `j` `l` and the arrows seeking by their step, `.` `,` the speed (and the bar showing it), `m` and the volume arrows, with a hint over the video only while the bar is down; balanced volume on from the start, each setting chosen in the volume panel with the video playing on through its WebAudio graph, a choice staying with its video, and one set as default holding on the next; and focus mode keeping the bar down while paused until the pointer is over the video, and holding across a reload |
| `settings.spec.ts` | the app language and the light theme taking over the page and holding across a reload — then put back, since the whole suite shares one account |
| `mobile.spec.ts` | at 375px wide, the feed, Settings, History, Downloads and the watch page never scroll sideways, the watch page's Back stays on screen, the sidebar opens from its button, and a notice above the page rides in the fixed top bar, where it can be read and dismissed without leaving a gap |
| `filters.spec.ts` | Shorts as a feed of its own; the watched hidden until Watched is picked; a length chip; a tag chip and its − exclusion; Summarised |
| `presets.spec.ts` | a selection saved as a preset and put back with one click |
| `search.spec.ts` | a title found by a word in it, and by a misspelt one |
| `channels.spec.ts` | the followed channels and their scoped search, a channel's page listing its own videos, its topics narrowing that page, and Hide channel taking a channel's videos off the feed across a reload |
| `watch.spec.ts` | a card opening its video in the app and Back returning to the feed; the panel's Comments, its Transcript as sentences that seek, Ask AI streaming an answer whose time seeks, Notes keeping labels, a field of several values and a note across a reload — with typed letters never reaching the player — and offering them on another video, and the panel changing sides |
| `visual.spec.ts` | how features look, against screenshots (below): the progress bar's pins, passage markers and chapter gaps; the bookmark and repeat menus with their pictures; a caption line, and captions centred beside the panel; the up-next card; a tag chip off, picked and left out; a card in the light theme |
| `preferences.spec.ts` | a shortcut moved to another key answering there and not on the old one, the speed list setting the steps `.` takes, Home opening on the window set under Pages, and the panel opening on the tab Settings names |

Each spec has a channel to itself (see `seed.py`), and a spec that leaves
something behind clears it first — bookmarks and passages, Watch Later, its
playlist, a preset, a hidden channel — or puts it back after, as the two
settings specs do (`keepSettings` in `fixtures.ts`). So the order they run in
doesn't matter and `--repeat-each` passes. One worker: the specs share one
account.

Three things the app does that a spec has to allow for:

- **The Downloads search** reaches the list only once it's scoped to the page
  ("In downloads"); unscoped, it asks the search index.
- **The watch page's Back is the browser's.** On a page opened cold at
  `/watch/…` there is nothing behind it, so a spec that goes on to the sidebar
  loads `/` first.
- **Ask AI loads the thread so far when its tab opens**, and that answer
  replaces whatever the panel holds. A question sent before it lands is wiped
  when it does — out of reach of anyone typing, but not of a test, which waits
  for the suggestions an empty thread shows.

#### Screenshots

`visual.spec.ts` compares pictures, one **feature** to a picture rather than
whole screens: the bar, a menu, a chip. A failure then names what changed, a
restyle redraws one baseline rather than all of them, and nothing else on the
page — a date, another card — can move a picture it isn't in.

The baselines are in `e2e/__screenshots__`, named for the feature and the
platform (`-darwin`): they're only good for the system and Chrome that drew
them, so this is a suite for the machine that made them, not for CI elsewhere.
After a change that was meant to show:

```bash
npx playwright test visual --update-snapshots
```

What keeps them still: the video paused, the data seeded, nothing hovered that
isn't the subject, animations off. `e2e/screenshot.css` hides the video's own
picture behind a mid-grey backdrop. A decoded frame is the one thing that could
differ between runs, and grey rather than black keeps the translucent layers
over it — the caption box, the bar's shade, the up-next scrim — telling apart.
The comparison counts a pixel as changed at a small colour difference
(`threshold: 0.05`; the default 0.2 let the caption box drop from 75% to 50%
opaque unnoticed) and tolerates 1% of them changing, which absorbs
antialiasing.

One more thing it has to allow for. A card in the grid sits at a fractional
position, and at 483px wide its 16:9 thumbnail is 271.69px high, so where the
picture's edges round to depends on what else the page holds. The card shot
lifts it out of the grid to the corner, at 480px.

