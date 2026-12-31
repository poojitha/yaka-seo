# Yaka|SEO

A desktop SEO crawler built with **Electron**, **TypeScript**, **Crawlee** and **Playwright**.

Enter a URL and Yaka|SEO crawls the site. It records each page's status code, title, meta description, headings, canonical, indexability, word count and link counts. It can also render JavaScript-heavy sites in headless Chromium. Issue filters flag common SEO problems, and results can be exported to CSV.

---

## Contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Ways to run the project](#ways-to-run-the-project)
- [Architecture](#architecture)
- [Project structure](#project-structure)
- [Data collected per URL](#data-collected-per-url)
- [Configuration notes](#configuration-notes)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations) (planned work: [ROADMAP.md](ROADMAP.md))

---

## Features

- **Two crawl modes**
  - **Fast HTML mode** (`CheerioCrawler`): plain HTTP requests plus HTML parsing, for server-rendered sites.
  - **Render JavaScript mode** (`PlaywrightCrawler`): loads each page in headless Chromium, for sites built with React, Vue, Angular and similar. This is the default.
- **Respects robots.txt.** A disallowed URL is never requested, but it's listed as "Blocked by robots.txt" (non-indexable).
- **Crawl limits:** max pages (blocked URLs count towards it), max depth and concurrency (threads).
- **Stays on the start URL's hostname.**
- **Finds URLs beyond `<a href>` links:** canonicals, hreflang alternates, rel next/prev, `amphtml` and mobile alternates (in `<head>` and the HTTP `Link` header), feeds and author pages linked with `<link>`, image map `<area>`s and `<iframe>`s. Stylesheets, icons and other resources aren't followed. The *Found via* column and a dashboard panel show how the crawler first found each URL.
- **User-Agent setting:** a generated real-browser (Chrome) fingerprint (default), or a custom string.
- **External link checking** (*Check external links*, on by default): after the crawl, each distinct external link target is requested once (HEAD, then GET if the HEAD fails or answers 4xx/5xx), at most 2 at a time per host, without following redirects. A URL its host's robots.txt disallows isn't requested and shows as "Blocked by robots.txt". Stop cancels the checks.
- **Records 4xx/5xx pages and failures** as rows instead of silently dropping them. Bot-protection blocks and challenge pages (Akamai, Cloudflare) are flagged as **Blocked** instead of being reported as real pages.
- **Issue filters:** errors, broken external links, redirects, non-indexable, missing or long titles (characters and pixel width), missing or long meta descriptions (characters and pixel width), missing or multiple H1s, thin content, near duplicates, and images missing alt text.
- **Results table:** sortable and searchable, and it only renders visible rows, so it stays fast on large crawls.
- **Details panel** showing every field for the selected URL, plus its **Inlinks** and **Outlinks**: each link's page, anchor text, `rel` and whether only JavaScript adds it, and for outlinks the target's status. Click a crawled URL to open it.
- **Links view** (button next to *Export broken links* above the results table):
  - **Anchor text**: every anchor text in the crawl with how many links, pages and targets use it, filterable to empty and non-descriptive anchors ("click here", "read more"; English) and searchable. Click one to list its links.
  - **External links**: every external URL with its check result (OK, redirect with its target, broken, blocked, not checked), response time and how often it's linked. Click one to list the pages linking to it.
  - Click a page in either list to open it in the results table.
- **Broken-link export** (*Export broken links*, shown when there are 4xx / 5xx / failed URLs or broken external links): a CSV with every link to one of them, internal or external, and the page it's on.
- **Dashboard** (toolbar button, next to Stop / New crawl). Clicking an issue, band or section opens the table filtered to it (except the root `/` section, which is plain text).
  - **Summary tiles:** URLs crawled, indexable, 4xx / 5xx / failed, average response time, page weight and CO2.
  - **Site health** (0–100): the share of URLs with no error-level issue, with the number of URLs that have errors, warnings and notices. Every issue filter has a severity (`filters.ts`).
  - **Issues by severity**: every issue found, grouped into errors, warnings and notices.
  - **Crawlability & indexing**: status codes, indexability, redirect health (types, chains, loops, redirects to an error), canonical health (self-referencing, canonicalised, missing, pointing at a non-200 URL), crawl depth, content types.
  - **Content**: duplicates (exact by hash, near duplicates, duplicate titles / descriptions / H1s across indexable pages), title and description fit (missing / too short / good / too wide), word count, readability, freshness (`Last-Modified` age).
  - **Site structure**: sections by first folder (URLs, errors, non-indexable, response time), internal linking (distinct linking pages, weakly linked pages), JavaScript dependency (JS mode only), top pages by link score.
  - **Performance, sustainability & setup**: response time, page weight and compression, carbon rating, slowest pages, and a technical checklist (HTTPS, HTTP/2+, `lang`, canonical tags, compression, cookies, AMP, mobile alternates).
  - **Customize** hides and shows panels (each panel also has its own hide button, and **Show all** brings them all back). The choice is saved in `localStorage` under `yaka-seo.dashboard.hidden`.
  - The issue dropdown above the table includes the dashboard-only checks (duplicates, redirect chains, canonicals, short titles, slow pages…), which don't get a filter card.
- **CSV export** of the current filtered view. The file includes a UTF-8 BOM so Excel reads it correctly.
- **Light and dark theme** that follows your OS setting.

## Tech stack

| Layer | Technology |
|---|---|
| Desktop shell | [Electron](https://www.electronjs.org/) |
| Build tooling | [electron-vite](https://electron-vite.org/) (Vite 7) |
| Language | TypeScript 7 |
| UI | React 19, [Tailwind CSS](https://tailwindcss.com/) 4, [Lucide](https://lucide.dev/) icons (`lucide-react`) |
| Crawling | [Crawlee](https://crawlee.dev/) 3 (`CheerioCrawler`, `PlaywrightCrawler`, `RequestQueue`) |
| JS rendering | [Playwright](https://playwright.dev/) (Chromium) |
| HTML parsing | Cheerio (the version bundled with Crawlee) |

## Getting started

### Prerequisites

- **Node.js 22+** (developed on 22.13)
- **npm 10+**
- Windows, macOS or Linux

### Install

```bash
npm install
```

`npm install` also runs a `postinstall` step (`playwright install chromium`) that downloads the headless browser used by the Render JavaScript mode, about 150 MB.

---

## Ways to run the project

### 1. Development mode (recommended while coding)

```bash
npm run dev
```

- Starts the Vite dev server for the UI and launches the Electron app.
- Changes to the **renderer** (`src/renderer`) update the window straight away (hot reload).
- Changes to **main** or **preload** (`src/main`, `src/preload`) rebuild and restart the app.
- Crawler logs appear in the terminal. The UI's DevTools are under **View → Toggle Developer Tools**.
- Press `Ctrl+C` in the terminal to quit.

### 2. Production build and preview

```bash
npm run build     # compile main, preload and renderer into out/
npm run preview   # launch Electron against the compiled out/ files
```

Use this to check the app as it will be packaged: minified, with no dev server.

### 3. Type checking

```bash
npm run typecheck
```

Runs `tsc --noEmit` against both TypeScript projects:
- `tsconfig.node.json` covers main, preload and shared.
- `tsconfig.web.json` covers renderer and shared.

The build itself uses esbuild, which does **not** type-check, so run this before committing.

### Tests

```bash
npm test             # unit tests once (~25 s)
npm run test:watch   # re-run on change
npm run test:e2e     # crawl the test site in both modes (~40 s)
npx vitest run --project renderer   # only the React tests (fast)
```

Tests use [Vitest](https://vitest.dev/) and live in `tests/`, which mirrors `src/` (`tests/main/`, `tests/renderer/`). There are two projects in `vitest.config.ts`:
- **main** (Node): `extract`, `csv`, the IPC handlers in `index.ts` (Electron is mocked), and `SiteCrawler`. The crawler tests start a small local HTTP site and run real crawls in both modes, so they need the Playwright Chromium from `postinstall`.
- **renderer** (jsdom + Testing Library): the filters, the start and crawling screens, the results table and the full app flow, with `window.api` mocked.

Shared test data (`makeResult()`) is in `tests/fixtures.ts`.

#### The test site

`testsite/site.ts` is a local website of about 95 URLs, each with a known SEO problem (or none): status codes, redirect chains and loops, noindex and canonicals, titles, descriptions, headings, duplicates, thin and hard-to-read text, JS-only links, page weight, bot-protection pages. Each case declares the issue filters it should match, per crawl mode.

- `npm run test:e2e` (the **e2e** Vitest project, not part of `npm test`) crawls it in both modes, applies the renderer's filters to the rows plus the post-crawl analysis, and fails on any URL whose filters aren't **exactly** the expected ones. That catches missed issues and false positives alike.
- `npm run testsite` serves it on `http://127.0.0.1:4173/` (`PORT=` to change) for crawling in the app, and prints how many URLs each filter card should show.

To add a case, add an entry to `CASES` with a `respond` handler and its `filters`; it's linked from its section index and `/sitemap` automatically.

### 4. Running the crawler without Electron (headless / scripting)

`SiteCrawler` in `src/main/crawler.ts` doesn't depend on Electron, so you can drive it from a plain Node script. This is handy for tests or command-line use. Bundle it with esbuild (installed with Vite):

```ts
// scripts/crawl.ts
import { SiteCrawler } from '../src/main/crawler';

const rows = [];
await new SiteCrawler().run(
    { startUrl: 'https://books.toscrape.com/', maxPages: 50, maxDepth: 3, concurrency: 5, renderJs: false, userAgent: '' },
    (row) => rows.push(row),
);
console.log(rows);
```

```bash
npx esbuild scripts/crawl.ts --bundle --platform=node --format=esm --packages=external \
  --alias:@shared=./src/shared --outfile=scripts/crawl.mjs
node scripts/crawl.mjs
```

### 5. Packaging an installer

```bash
npm run dist
```

This builds the app, downloads Playwright's headless Chromium shell into `build/ms-playwright/`, and runs [electron-builder](https://www.electron.build/) (config in `electron-builder.yml`). The result is `dist/Yaka-SEO-Setup-<version>.exe`, an NSIS installer (about 215 MB) that lets the user pick the install folder and adds Start menu and desktop shortcuts. `dist/win-unpacked/` holds the same app unpacked, for a quick check without installing.

The browser ships as an extra resource outside `app.asar`, and `main/index.ts` points `PLAYWRIGHT_BROWSERS_PATH` at it when the app is packaged, so Render JavaScript mode works with no download on first run. The installer isn't code-signed, so Windows SmartScreen warns on first launch ("More info" → "Run anyway").

### npm scripts reference

| Script | What it does |
|---|---|
| `npm run dev` | Dev server + Electron with hot reload |
| `npm run build` | Production build into `out/` |
| `npm run preview` | Run the production build |
| `npm run typecheck` | Type-check all TypeScript |
| `npm test` | Run the unit tests (main + renderer) once |
| `npm run test:e2e` | Crawl the local test site and check every URL's issues |
| `npm run dist` | Build the Windows installer into `dist/` (downloads the bundled browser first) |
| `npm run testsite` | Serve the test site for crawling in the app |
| `npm run test:watch` | Run Vitest in watch mode |
| `postinstall` | Downloads Playwright Chromium (runs automatically) |

`dev` and `preview` go through `scripts/electron-vite.cjs`, which clears `ELECTRON_RUN_AS_NODE` first (see [Troubleshooting](#troubleshooting)).

---

## Architecture

Electron apps run as separate processes. Yaka|SEO keeps all crawling in the **main process** (Node.js), keeps the **renderer** (Chromium) purely for UI, and connects them through a small, typed **preload bridge**.

```
┌──────────────────────────── Renderer process (Chromium, React UI) ─────────────────────────┐
│  App.tsx ─────────── screen switching, results toolbar, issue dropdown, search, details    │
│  StartScreen.tsx ─── crawl form (URL + settings)                                           │
│  CrawlingScreen.tsx  progress while crawling                                               │
│  Dashboard.tsx ───── health score, charts, checklist (hideable panels)                     │
│  FilterCards.tsx ─── issue filter cards                                                    │
│  ResultsTable.tsx ── sortable table that only draws visible rows                           │
│  DetailsPanel.tsx ── selected URL: fields, inlinks, outlinks                               │
│  LinksView.tsx ───── anchor texts and external links across the crawl                      │
│  filters.ts ──────── issue rules (4xx, missing title, multiple H1, …)                      │
│                         │  window.api.startCrawl() / onResults() / onProgress()            │
└─────────────────────────┼──────────────────────────────────────────────────────────────────┘
                          │
┌─────────────────────────┼──── Preload (src/preload/index.ts) ──────────────────────────────┐
│  contextBridge exposes a small, typed `window.api`. The UI has no Node or Electron access. │
└─────────────────────────┼──────────────────────────────────────────────────────────────────┘
                          │  IPC
                          │  invoke: crawl:start · crawl:stop · crawl:links · crawl:anchors ·
                          │          crawl:anchor-links · crawl:external-links · export:csv ·
                          │          export:broken-links
                          │  events: crawl:results · crawl:progress · crawl:analysis
┌─────────────────────────┼──── Main process (Node.js) ──────────────────────────────────────┐
│  index.ts ── creates the window, handles IPC, sends results in 250 ms batches, save dialog │
│  validate.ts ─ checks crawl options from the renderer before a crawl starts                │
│     │                                                                                      │
│     ▼                                                                                      │
│  crawler.ts (SiteCrawler)                                                                  │
│     ├─ LenientCheerioCrawler ─ HTTP + HTML parse (fast)                                    │
│     └─ PlaywrightCrawler ─ headless Chromium, runs JavaScript (slower)                     │
│        shared: RequestQueue · robots.txt · page/depth limits · error handling              │
│     │                                                                                      │
│     ▼                                                                                      │
│  extract.ts ── parsed page ($) → SEO fields                                                │
│  external.ts ─ after the crawl: one request per external link target                       │
│  analysis.ts ─ post-crawl: inlinks, link score, near duplicates                            │
│  store.ts ──── each crawl's pages and links in a SQLite file                               │
│  csv.ts ────── results → CSV                                                               │
└────────────────────────────────────────────────────────────────────────────────────────────┘

   src/shared/types.ts ── CrawlOptions, PageResult, CrawlProgress, ScreamingApi (used by all layers)
```

### How a crawl runs

1. **Start (renderer):** clicking **Start** calls `window.api.startCrawl(options)`, which sends an `ipcRenderer.invoke('crawl:start')` message to the main process.
2. **Dispatch (main):** `index.ts` checks that the call came from the app window and validates the options with `parseCrawlOptions()`. Invalid options reject the call, and the UI shows the message as a failed crawl. It then calls `SiteCrawler.run()` **without awaiting it**, so the IPC call returns immediately. Results arrive through a callback and are **buffered**. Every 250 ms the buffer is flushed to the renderer as a `crawl:results` event, along with a `crawl:progress` update. This stops fast crawls from flooding the UI with one message per page.
3. **Crawl setup (`crawler.ts`):**
   - A new `Configuration({ persistStorage: false })` and a uniquely named `RequestQueue` are created for **each** crawl.
   - The crawler is chosen from `renderJs`: `LenientCheerioCrawler` (a `CheerioCrawler` subclass that reads an unknown charset as UTF-8, as browsers do, instead of failing the request, and keeps the body's bytes as received for size and hash) or `RobotsAwarePlaywrightCrawler` (a `PlaywrightCrawler` subclass whose page routing can ask robots.txt).
   - Fast mode doesn't follow redirects (`followRedirect: false`): each 3xx is its own response and row, and its target is queued as another request.
   - Shared options: `maxRequestsPerCrawl`, `maxCrawlDepth`, `maxConcurrency`, `respectRobotsTxtFile`, `useSessionPool: false`, one retry.
4. **Per page:**
   - A `preNavigationHooks` hook records the start time, which is used for response time.
   - The mode-specific `requestHandler` gets the status and headers from its own response type. For example, Cheerio has `response.statusCode` and Playwright has `response.status()`.
   - In JS mode, after the `load` event the page gets up to 5 s more to finish what it started: the crawler waits until no `setTimeout` shorter than 5 s is pending and no fetch, XHR or script request is in flight (an init script counts the timers). Content and links added a moment after load, AJAX content and delayed JavaScript redirects are seen; a page with nothing pending costs about 100 ms. While the page loads, scripts, stylesheets and images on its own origin that robots.txt disallows are blocked, as search engines don't fetch them. An iframe's content stays out of the page (`ignoreIframes`).
   - It then calls the shared `handlePage()`. A 3xx with a `Location` is reported first as a redirect row with no content (with any cookies it sets), its next hop is queued, and nothing else runs. Otherwise, if `detectBotProtection()` recognizes a CDN block or challenge page, the row is reported as blocked and its links are ignored. Otherwise it runs `extractSeo()`, reports the row, and queues the same-hostname `<a href>` links (only for a 2xx page) with `addRequests`. The target of a `Refresh` header or a blocked JavaScript navigation is queued whatever the status. Only a 2xx page's content is analysed: a 4xx/5xx error page, or a 3xx without a `Location` (a 304, a broken redirect), says nothing about the URL's real content, so its title, meta tags, word count and outlinks stay blank.
   - Every request is queued with the URL itself (without `#fragment`) as its `uniqueKey`. Crawlee's default key drops a trailing slash and `utm_` parameters and sorts the query, which would merge `/x/` with `/x` although they're different URLs. Crawlee's `enqueueLinks()` isn't used: besides its keys, it drops a request whose redirect leaves the hostname, losing that redirect's row.
5. **Failures:** timeouts, DNS errors and similar go to `failedRequestHandler` and appear as rows with `error` set. A linked file that isn't HTML (an image, a PDF, a 204 with no body) is not a failure: it's reported like a page with an empty document, so it gets its status, headers, size and any header directives (X-Robots-Tag, `Link` canonical). Fast mode is the exception for XML: a `Content-Type` containing `xml` (including XHTML) keeps Crawlee's parsed document, while JS mode gives XML an empty document and treats XHTML as HTML. A typical sitemap or feed has no HTML-named elements, so its fields are blank either way. In JS mode, anything the browser can't show as a page (a download, a 204/205/304/407, a redirect loop, a page that crashes the renderer) fails navigation; those URLs are fetched once over plain HTTP instead (without following redirects), with no retry in the browser. Other `net::ERR_*` navigation failures are tried over HTTP too before becoming error rows: the URL may itself answer fine, for example with a redirect to a host that can't be reached. XHTML that isn't well-formed XML gets Chromium's parse-error page, so it's read from the served HTML instead. Audio and video responses are fetched the same way, since Chromium's media player never finishes loading them. So are `http://` URLs of a host that sent HSTS earlier in the crawl: Chromium would otherwise upgrade them to https itself and report a 307 the server never sent.
6. **UI update (renderer):** each batch is appended to the React state. The filter counts, filtered view and search are recalculated with `useMemo`.
7. **External link checks:** with *Check external links* on, and unless the crawl was stopped, `checkExternalLinks()` in `external.ts` then requests every distinct external link target. Each result goes to main through `run()`'s `onExternal` callback, which saves it to the store in the same 250 ms batches and reports `{ checked, total }` in `CrawlProgress.external`. The results stay in the store: the renderer reads them through the Links view.
8. **Post-crawl analysis:** while crawling, `crawler.ts` keeps each page's internal and external link targets, its JS-only links and a MinHash fingerprint of its text in main (they're never sent to the UI). When the crawl ends, finished or stopped, `analyseCrawl()` in `analysis.ts` works out inlinks, % of Total, link score (PageRank), near duplicates and broken external outlinks for every page. `SiteCrawler.run()` resolves with the result, and main sends it as one `crawl:analysis` event after the last results and before the final status. The renderer merges it into the rows; until then those columns are empty.
9. **Stop and quit:**
   - **Stop** calls `crawler.stop()`, a graceful stop: in-flight requests finish and nothing new starts. Main sends a `stopping` status right away and `stopped` (not `finished`) when the crawl ends. A Stop that arrives while the crawl is still setting up is remembered and applied once setup completes.
   - Closing the last window calls `crawler.teardown()`, which shuts down immediately.
   - The queue is deleted in a `finally` block.

### Call path when you press Start

The same flow as above, as the functions that actually run and the files they live in:

```
StartScreen.submit()                                  renderer/src/StartScreen.tsx   validate URL, build CrawlOptions
 └─ App.start(opts)                                   renderer/src/App.tsx           reset state, setScreen('crawling')
     └─ window.api.startCrawl(opts)                   preload/index.ts               ipcRenderer.invoke('crawl:start')
         └─ ipcMain.handle('crawl:start')             main/index.ts                  checkSender(), parseCrawlOptions() (validate.ts),
             │                                                                       start 250 ms flush() timer, run crawl without await
             └─ SiteCrawler.run() → crawl()           main/crawler.ts                RequestQueue.open(), new Cheerio/PlaywrightCrawler,
                 │                                                                   this.crawler.run([startUrl])
                 ├─ preNavigationHooks                main/crawler.ts                record startedAt; set User-Agent (Cheerio)
                 ├─ requestHandler                    main/crawler.ts                collect status, headers, body → PageResponse
                 │   └─ handlePage()                  main/crawler.ts
                 │       ├─ redirectResult()          main/crawler.ts                3xx → redirect row, queueTarget(next hop), stop here
                 │       ├─ detectBotProtection()     main/extract.ts                block/challenge page → errorResult() row, stop here
                 │       ├─ baseResult()              main/crawler.ts                url, depth, timing, timestamp
                 │       ├─ extractSeo()              main/extract.ts                on-page SEO fields + indexability
                 │       ├─ onPage(row)               main/index.ts                  push row into buffer
                 │       ├─ queueUrls()               main/crawler.ts                same-hostname links → addRequests() (2xx only)
                 │       └─ queueTarget()             main/crawler.ts                Refresh / JS redirect target (any status)
                 └─ failedRequestHandler              main/crawler.ts                network failure → errorResult() row
                                                                                     (JS mode: fetchOverHttp() first for net::ERR_* failures)

flush() every 250 ms                                  main/index.ts                  webContents.send('crawl:results' / 'crawl:progress')
 └─ subscribe() listeners                             preload/index.ts               call the onResults / onProgress callbacks
     └─ App useEffect → setResults / setProgress      renderer/src/App.tsx           CrawlingScreen re-renders (count, current URL, bar)

crawl() ends → analyseCrawl(pages)                    main/analysis.ts               inlinks, link score (PageRank), near duplicates (MinHash)
 └─ crawler.run() resolves with the analysis          main/index.ts                  final flush(); send('crawl:analysis');
     │                                                                               status 'finished', 'stopped' or 'error'
     └─ onAnalysis → merge into rows                  renderer/src/App.tsx           post-crawl columns fill in
 └─ CrawlingScreen "View results" → onContinue        renderer/src/CrawlingScreen.tsx  setScreen('results') → ResultsTable
```

### Key design decisions

**The RequestQueue is new for every crawl and kept in memory.**
Crawlee's `RequestQueue` is the list of URLs still to visit.
- It skips duplicate URLs.
- It tracks which requests are pending, in progress or done.
- It records each request's `crawlDepth`, which is how the depth limit works.

By default Crawlee shares one queue for the whole process and saves it to `./storage`. That would make a second crawl think every URL had already been visited. A separate `Configuration` and queue per crawl prevents this. `CRAWLEE_STORAGE_DIR` is also pointed at Electron's `userData` folder so nothing is written to the working directory.

**One extraction path for both modes.**
Both crawlers produce a Cheerio `$`, and `extract.ts` is written once for both. Playwright mode uses `parseWithCheerio()` on the rendered page. Cheerio mode re-parses the HTML with Cheerio's HTML5 parser, because the htmlparser2 tree Crawlee builds differs from a browser's (no implied `<body>` around bare text, and a `<div>` inside `<head>` doesn't end the head). A response with no `Content-Type` is sniffed for HTML in both modes, as a browser would. The one difference is XML, which Cheerio mode parses and JS mode doesn't (see **Failures** above).

**HTTP errors are data, not exceptions.**
- Cheerio mode passes `ignoreHttpErrorStatusCodes` (400–599), so 4xx/5xx pages reach the normal handler with a status code instead of being retried and failed.
- In Playwright mode, turning off the session pool has the same effect.

**Crawl limits come from Crawlee.**
`maxCrawlDepth`, `respectRobotsTxtFile` and `maxRequestsPerCrawl` are Crawlee features, so there's no robots.txt parsing of our own. Two small exceptions: Crawlee checks robots.txt before the depth limit and only reports which URL it skipped, so `crawler.ts` records each linked URL's depth (`linkDepths`) to give a blocked row its depth and to leave out blocked URLs past the limit; and `report()` caps the rows at max pages itself, since Crawlee only counts the URLs it fetches.

**Each crawl is saved to its own SQLite file.**
`store.ts` uses Node's built-in `node:sqlite`, so there's no native module to rebuild or package. Files go in `crawls/` under Electron's `userData` folder, and starting a crawl deletes all but the 10 newest. URLs and anchor texts are stored once and links refer to them by id, since a menu repeats the same links on every page. Each anchor text's kind (empty, generic) is stored with it, and external link check results get a table of their own, so the Links view's lists and counts are SQL queries. Pages are stored as JSON plus the few columns queries need, so a new SEO field doesn't change the tables. Calls are synchronous: pages are written in the same 250 ms batches the UI gets, and link lists are read 500 at a time. If the file can't be written (a full disk, for example), the crawl carries on without it and the status bar says why links are missing.

**The UI only renders visible rows.**
`ResultsTable` gives every row a fixed height (34 px) and only draws the rows in view, plus a small buffer. A `ResizeObserver` tracks the viewport height. There are no extra dependencies.

**Security.**
- `contextIsolation` and `sandbox` are on. The window denies popups and navigation away from the app.
- The renderer can only reach the eleven functions in `window.api` (`startCrawl`, `stopCrawl`, `getLinks`, `getAnchorLinks`, `getAnchors`, `getExternalLinks`, `exportCsv`, `exportBrokenLinks`, `onResults`, `onProgress`, `onAnalysis`), typed by `ScreamingApi`.
- Main accepts IPC calls only from the app window's top frame, and validates payloads instead of trusting their TypeScript types: start URLs must be http(s), limits must be whole numbers in range, and the User-Agent can't contain control characters.
- CSV export prefixes crawled text that starts with `=`, `+`, `-`, `@`, tab or CR with `'`, so a malicious page title can't run as a formula in Excel or Google Sheets.
- `index.html` has a Content-Security-Policy that blocks outside scripts.

**Shared types.**
`src/shared/types.ts` is the single definition of the IPC contract, including the `IPC` channel-name constants that main and preload both use. It's imported everywhere through the `@shared/*` alias, which is set up in `electron.vite.config.ts` and in both tsconfigs.

---

## Project structure

```
ScreamingAI/
├── electron.vite.config.ts   # build config for main / preload / renderer, @shared alias
├── package.json
├── tsconfig.json             # references the two projects below
├── tsconfig.node.json        # main + preload + shared (Node types)
├── tsconfig.web.json         # renderer + shared (DOM types, JSX)
├── vitest.config.ts          # test projects: main (node) + renderer (jsdom)
├── resources/
│   └── icon.png              # full-size logo; window icon (imported with ?asset in main)
├── scripts/
│   ├── electron-vite.cjs     # clears ELECTRON_RUN_AS_NODE, then runs electron-vite
│   └── generate-arial-widths.mjs  # regenerates src/main/arial-widths.ts from arial.ttf (Windows copy by default)
├── src/
│   ├── shared/
│   │   └── types.ts          # CrawlOptions, PageResult, CrawlProgress, ScreamingApi, IPC channel names
│   ├── main/                 # Electron main process (Node.js)
│   │   ├── index.ts          # window, IPC handlers, batching, CSV save dialog
│   │   ├── crawler.ts        # SiteCrawler: Cheerio/Playwright crawlers, queue, limits
│   │   ├── extract.ts        # SEO field extraction + indexability rules
│   │   ├── analysis.ts       # post-crawl: inlinks, link score (PageRank), near duplicates (MinHash), broken external outlinks
│   │   ├── external.ts       # external link checks after the crawl (HEAD/GET, robots.txt per host)
│   │   ├── carbon.ts         # CO2 per page view and carbon rating (Sustainable Web Design Model v4)
│   │   ├── pixel-width.ts    # title/description width in search results, from arial-widths.ts
│   │   ├── arial-widths.ts   # Arial character widths, generated by scripts/generate-arial-widths.mjs
│   │   ├── html.ts           # loadHtml(): Crawlee's own Cheerio copy, HTML5 parser
│   │   ├── store.ts          # CrawlStore: a crawl's pages and links in SQLite
│   │   ├── csv.ts            # CSV serialisation (formula-safe)
│   │   ├── validate.ts       # checks CrawlOptions, link and list queries received over IPC
│   │   └── env.d.ts          # electron-vite Node types
│   ├── preload/
│   │   ├── index.ts          # contextBridge → window.api
│   │   └── index.d.ts        # types window.api for the renderer
│   └── renderer/             # React UI
│       ├── index.html
│       └── src/
│           ├── main.tsx      # React entry
│           ├── App.tsx       # screen switching, results toolbar, issue dropdown, status bar
│           ├── StartScreen.tsx     # URL + crawl settings
│           ├── CrawlingScreen.tsx  # spinner, current URL, progress, Continue
│           ├── Dashboard.tsx       # results dashboard: health, charts, checklist, hideable panels
│           ├── FilterCards.tsx     # issue filter cards
│           ├── ResultsTable.tsx
│           ├── DetailsPanel.tsx    # selected URL: fields, inlinks, outlinks (LinkTable)
│           ├── LinksView.tsx       # anchor texts and external links across the crawl
│           ├── ipc.ts        # error messages from main, without Electron's prefix
│           ├── filters.ts    # issue filter definitions
│           ├── styles.css    # light/dark theme
│           ├── assets/       # images imported by components (logo.png, 256 px)
│           └── env.d.ts      # Vite client types
├── tests/                    # Vitest, mirrors src/
│   ├── fixtures.ts           # makeResult() for PageResult rows
│   ├── main/                 # extract, csv, store, validate, IPC (index), SiteCrawler against a local server
│   └── renderer/             # setup.ts, filters, screens, table, App flow
└── out/                      # build output (git-ignored)
```

### Where to make common changes

| I want to… | Edit |
|---|---|
| Add a new SEO field | `PageResult` in `src/shared/types.ts`, `extractSeo()` in `src/main/extract.ts`, `errorResult()` in `src/main/crawler.ts`, and optionally a column in `ResultsTable.tsx` |
| Add a new issue filter | `ISSUES` in `src/renderer/src/filters.ts` (with a `severity`; `FILTERS` is built from it) |
| Change crawl behaviour (scope, retries, headers) | `shared` options in `src/main/crawler.ts` |
| Add a new IPC call | `ScreamingApi` and a channel in `IPC` in `types.ts`, then `preload/index.ts` and an `ipcMain.handle` in `main/index.ts` that calls `checkSender()` and validates its payload |

---

## Data collected per URL

| Field | Description |
|---|---|
| `url`, `urlEncoded` | Requested URL, normalised and percent-encoded, without any `#fragment`. The two are always identical. |
| `redirectUrl`, `redirectType` | Where the URL redirects to, and how: `HTTP Redirect` (a 3xx, reported as its own row with no page content), `HTTP Refresh Redirect` (`Refresh` header), `Meta Refresh Redirect` or `JavaScript Redirect` (JS mode). This is the next hop: each hop of a chain, and the final page, are crawled as their own rows. In a redirect loop each URL gets a redirect row pointing at its next hop (a URL that redirects to itself points at itself), in both modes. A redirect to another host is reported too; its target isn't crawled. A 3xx without a `Location` (a 304, a broken redirect) isn't a redirect. A refresh needs a URL to be a redirect: a plain reload (`5`) isn't one, and neither is a delayed refresh to the page itself, while an immediate refresh to itself is (it loops). A JavaScript navigation back to the page itself (a reload) isn't one either. |
| `status`, `statusText` | HTTP status code (`null` if the request failed) and the reason phrase the server sent, custom ones included, or the standard one if it sent none (`Not Found`) |
| `contentType` | `Content-Type` response header |
| `httpVersion` | Protocol version: `1.1`, `2` or `3` |
| `lastModified` | `Last-Modified` response header |
| `cookies` | Names of cookies set by `Set-Cookie` headers |
| `depth` | Clicks from the start URL (a canonical, hreflang or iframe URL counts as one click from its page) |
| `foundVia` | How the crawler first found the URL: `Start URL`, `Link` (`<a href>`), `Redirect` (HTTP, refresh or JavaScript), `Canonical`, `Hreflang`, `Pagination` (rel next/prev), `AMP`, `Mobile alternate`, `Link element` (another `<link>`: a feed or author page), `Image map` or `Iframe`. A URL found several ways shows the first; on one page, `<a href>` links come first. |
| `folderDepth` | Directories in the path: `/` and `/page` are 0, `/blog/post` is 1, `/blog/post/` is 2 |
| `responseTimeMs` | Time from navigation start to handler (includes rendering and the render wait in JS mode) |
| `crawlTimestamp` | When the page was processed (ISO 8601) |
| `sizeBytes`, `hash` | Uncompressed size and MD5 of the response body. Equal hashes mean exact duplicates. Both are for the HTML as served, not the rendered DOM. The size is of the bytes as received, before charset decoding (a Latin-1 page or a byte order mark counts as sent); in JS mode, where Chromium only hands over its decoded text, it's taken from the browser's network events, and the hash is of that text as UTF-8. |
| `transferredBytes` | Response body bytes as received, before decompression (headers excluded). In JS mode this is what Chromium reports, which also counts chunked-encoding framing. |
| `totalTransferredBytes` | JS mode: `transferredBytes` of the page plus every resource it loaded by the end of the render wait (CSS, JS, images, fonts…), with the browser cache off so each page counts what a first-time visitor downloads. Fast HTML mode fetches only the HTML, so this equals `transferredBytes`. |
| `co2Mg` | Estimated CO2e per page view from `totalTransferredBytes`, using the Sustainable Web Design Model v4 for a first-time visitor on the global average grid: 0.3 kWh/GB × 494 g/kWh = 148.2 g per GB. |
| `carbonRating` | A+ to F from `co2Mg` (A+ ≤ 40 mg, A ≤ 79, B ≤ 145, C ≤ 209, D ≤ 278, E ≤ 359, else F). JS mode only; empty in fast HTML mode, where the total covers just the HTML. |
| `title`, `titleLength` | The title as browsers read it (`document.title`): the first `<title>`, even one in `<body>`, but never an inline SVG's. Only ordinary whitespace is collapsed, so non-breaking spaces are kept. |
| `titlePixelWidth` | Title width in Google's desktop results (Arial 20 px). Over about 561 px gets cut off. |
| `metaDescription`, `metaDescriptionLength` | Meta description and length. Like the robots and keywords tags, it only counts in `<head>`: one in `<body>`, or after an element that ends the head (a `<div>`, text), is ignored. |
| `metaDescriptionPixelWidth` | Description width in Google's desktop results (Arial 14 px). Over about 985 px gets cut off. |
| `metaKeywords`, `metaKeywordsLength` | Meta keywords and length (ignored by Google) |
| `h1`, `h1Length`, `h1Second`, `h1SecondLength`, `h1Count` | First and second H1 text and lengths, H1 count |
| `h2`, `h2Length`, `h2Count` | First H2 text and length, H2 count |
| `canonical` | Absolute canonical URL from `<link rel="canonical">` in `<head>` (one in `<body>` is ignored), or else from an HTTP `Link: <url>; rel="canonical"` header. Compared exactly: `/page` and `/page/` are different URLs. |
| `metaRobots`, `metaRobots2` | First and second `<meta name="robots">` or `<meta name="googlebot">` tags in `<head>` (lower-cased). In JS mode the served HTML's tags come first, then any JavaScript added, so a noindex that JavaScript removes still counts, as it does for Google. |
| `xRobotsTag` | `X-Robots-Tag` response header, as sent. For indexability only the directives for Google count: those without a user-agent prefix and after `googlebot:`, not `otherbot: noindex`. |
| `metaRefresh` | `content` of `<meta http-equiv="refresh">` |
| `relNext`, `relPrev` | Pagination links from `<link rel="next/prev">` in `<head>` (as are `amphtml` and `mobileAlternate`) |
| `httpRelNext`, `httpRelPrev` | Pagination links from the HTTP `Link` header |
| `amphtml`, `mobileAlternate` | `<link rel="amphtml">` and `<link rel="alternate" media="...">` URLs; a mobile alternate can also come from the HTTP `Link` header. Relative URLs here and in links resolve against `<base href>` when the page has one. |
| `language` | `<html lang>` |
| `indexable`, `indexabilityReason` | `false` with the first reason that applies, in this order: `Redirected` (3xx, or a refresh or JavaScript redirect), `Status 404` and other non-2xx statuses (a 3xx without a `Location` is `Status 301`, `Status 304`…), `noindex (meta)` (robots or googlebot tag), `noindex (X-Robots-Tag)`, `Canonicalised`, `Blocked by robots.txt` (never requested: no status, and `statusText` says the same), `Blocked` (a bot-protection block or challenge page) or `Error` (the request failed) |
| `wordCount` | Words in visible body text: scripts, styles, a `<title>` in the body, and elements hidden with the `hidden` attribute or an inline `display: none` are left out (stylesheets aren't evaluated). A token without a letter or digit (`&`, `-`) isn't a word. |
| `sentenceCount`, `avgWordsPerSentence` | Sentences end at `.`, `!`, `?` and at block elements such as headings, list items and cells |
| `fleschReadingEase`, `readability` | Flesch reading ease (English formula, higher is easier) capped to 0-100, and its band: Very Easy, Easy, Fairly Easy, Normal, Fairly Hard, Hard, Very Hard |
| `textRatio` | Visible text characters as a percentage of the HTML as served (not the rendered page, which JavaScript can grow). |
| `internalLinks`, `uniqueInternalLinks` | Links to the same hostname: all, and distinct URLs |
| `externalLinks`, `uniqueExternalLinks` | Links to other hostnames: all, and distinct URLs |
| `uniqueJsOutlinks`, `uniqueExternalJsOutlinks` | Distinct internal/external link targets in the rendered page that aren't in the HTML as served (JS mode). Always 0 in fast HTML mode. |
| `emptyAnchorLinks` | Links with no anchor text: no visible text and no image `alt` |
| `genericAnchorLinks` | Links whose anchor text says nothing about the target: "click here", "read more", "here", "»"… (`anchorKind()` in `extract.ts`; English, case and punctuation ignored) |
| `imagesMissingAlt` | `<img>` elements with no or empty `alt` |
| `error` | First line of the error message for failed requests |

**Post-crawl fields.** These need the whole crawl, so they're empty while it runs and filled in when it ends (finished or stopped).

| Field | Description |
|---|---|
| `inlinks`, `uniqueInlinks` | Internal links to the page from other crawled pages: every link, and distinct linking pages. Self-links, and links from non-2xx pages (which aren't followed), don't count. |
| `uniqueJsInlinks` | Distinct pages whose link to this page only exists after JavaScript runs |
| `percentOfTotal` | `uniqueInlinks` as a percentage of the crawl's 200 HTML pages |
| `linkScore` | 0–100. PageRank (damping 0.85) over the internal link graph of crawled pages, scaled `100 × log10(1 + 9 × rank / best rank)`, so the best-linked page is 100. Comparable with the link scores of other SEO crawlers, but not identical, since their scaling isn't public. |
| `nearDuplicates`, `closestNearDuplicate`, `closestNearDuplicateSimilarity` | Pages whose body text is at least 90% similar (Jaccard similarity of 3-word shingles; MinHash with 128 hashes and LSH finds candidate pairs, so pages aren't all compared pairwise, and each candidate is measured from a 256-hash bottom-k sample, exact for short pages), the most similar one, and its similarity in percent. Only indexable pages with at least 3 words are checked; others have `nearDuplicates` null. |
| `brokenExternalOutlinks` | Distinct external URLs linked from the page that answered 4xx/5xx or failed when checked. null if external links weren't checked. |

---

## Configuration notes

- **TypeScript 7** no longer supports `baseUrl`, so `paths` entries must be relative (`"./src/shared/*"`).
- **electron-vite 5** supports Vite up to version 7 only, so `vite` is pinned to `^7` and `@vitejs/plugin-react` to `^5`.
- **Cheerio types:** use `CheerioRoot` from `crawlee`, not a separately installed `cheerio`. The two versions' types don't match.
- **Crawl scope** is `same-hostname`: `www.example.com` and `example.com` count as different hosts.

---

## Troubleshooting

**`TypeError: Cannot read properties of undefined (reading 'getPath')` on startup**
`ELECTRON_RUN_AS_NODE=1` is set in your environment. VS Code's integrated terminal sets it, and it makes Electron run as plain Node. The npm scripts clear it for you. If you run `electron-vite` directly, unset it first:
- bash: `env -u ELECTRON_RUN_AS_NODE npx electron-vite dev`
- PowerShell: `Remove-Item Env:ELECTRON_RUN_AS_NODE; npx electron-vite dev`

**`Error: Electron uninstall`**
The Electron binary wasn't downloaded during install. Run:
```bash
node node_modules/electron/install.js
```

**Render JavaScript mode fails with "Executable doesn't exist"**
Playwright's Chromium is missing. Run:
```bash
npx playwright install chromium
```

**`npm install` fails with ERESOLVE about vite**
Something upgraded Vite past 7. Reinstall the pinned versions:
```bash
npm i -D vite@7 @vitejs/plugin-react@5
```

**Only the start page is crawled**
- The site may redirect to a different hostname (for example `example.com` → `www.example.com`). Start from the final hostname.
- robots.txt may disallow the pages: they're listed as "Blocked by robots.txt".
- The links may be added by JavaScript. Turn on **Render JavaScript**.

**Pages show as "Blocked by bot protection"**
The site's CDN (Akamai, Cloudflare) is refusing automated clients. Try a custom User-Agent. If you own the site, allowlist a custom user agent or your IP in the CDN/WAF, which is how commercial SEO crawlers get through.

---

## Known limitations

- Results are held **in memory**, as a React array in the renderer and in IPC batches. The table will struggle past roughly 100k URLs. Crawls are also saved to disk (the last 10), but the app can't reopen them yet.
- **Only one crawl at a time.**
- **No orphan pages yet** (they need sitemaps). Near duplicates and link scores cover only the pages this crawl reached. External redirects aren't followed, so a link to a URL that redirects to a 404 shows as a redirect, not as broken.
- **Windows only, unsigned installer.** There are no macOS/Linux builds or auto-updates yet.

Planned work is tracked in [ROADMAP.md](ROADMAP.md).
