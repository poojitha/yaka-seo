# Roadmap

Planned work for Yaka|SEO, roughly in priority order. Link checks (inlinks/outlinks, broken-link export, anchor text, external links) are done; orphan pages come with sitemaps (item 3). For what the app can't do today, see [Known limitations](README.md#known-limitations) in the README.

The local test site in `../yaka-seo-website/` has a test page for most items below. After a change, crawl it and run `npm run compare -- crawl.csv` there to check the result (see its README).

1. **Find more URLs.** Canonicals, hreflang, `amphtml`, mobile alternates, rel next/prev (HTML and `Link` header), feed and author `<link>`s, `<area>` and `<iframe>` are followed, and the *Found via* column shows how each URL was found. The 31 Dec 2026 JS-mode test-site crawl found 1070 of 1135 URLs (65 missing). Still to do:
   - crawl resources as rows (images, CSS, JS, fonts, JSON from fetch/XHR in JS mode), so broken images, CSS and JS show up with the pages that use them (20 of the missing URLs, 4 of them CSS/JS robots.txt disallows, which should be listed as blocked);
   - XML sitemaps as a URL source (9 missing URLs are only in a sitemap; see item 3);
   - the other 36 are past the default depth of 10 or in crawl traps (item 6);
   - scope by host *and port/protocol*? Today `localhost:8080` and `https://localhost:3000` count as the same site as `http://localhost:3000` (same hostname), so the test site's port-80/8080/https canonicals become error rows.
2. **Checks from data we already fetch:**
   - URLs: non-ASCII characters, underscores, uppercase, query parameters, over 115 characters, repetitive path segments, broken `#fragment` bookmarks.
   - Headings: H2 missing / multiple / duplicate / long, and non-sequential headings (an H3 with no H2 before it).
   - Titles and descriptions: more than one `<title>` or meta description (also the Title 2 / Meta Description 2 columns in item 4).
   - Canonicals: more than one canonical, canonical outside `<head>`, HTML and HTTP header canonicals that disagree, canonical chains and loops, canonicals pointing at robots-blocked, redirecting or noindex URLs.
   - Directives: `X-Robots-Tag` per bot (`googlebot:` vs other prefixes), nofollow pages, and conflicting directives (meta vs header, `index` and `noindex` together).
   - Soft 404s: 200 pages that look like an error page (title or text saying "not found", very little content).
   - Security: mixed content, forms posting to HTTP, and missing security headers (HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy).
   - Images: broken images, oversized files, missing `width`/`height`, alt text over 100 characters, lazy loading, `srcset`/`<picture>`, background images set in CSS (JS mode).
   - Mobile: missing viewport tag, dynamic serving (`Vary: User-Agent`), and m-dot pages whose title, H1, word count or links differ from the desktop page.
   - Encoding: charset in the header and the page disagreeing, invalid or missing charset, a byte order mark.
   - Headers: caching (`Cache-Control`, `Expires`, `ETag`) and cookies, including cookies set on redirects.
   - Pagination: rel next/prev pointing at non-200, non-indexable or canonicalised URLs, and broken sequences (the values are already collected).
   - Validation: `<head>` problems that make bots stop reading it early (body elements in `<head>`, multiple `<head>`/`<body>`, invalid elements before a canonical or robots tag).
   - Resources blocked by robots.txt or failing during rendering (JS mode).
3. **International SEO, sitemaps and structured data:**
   - hreflang: missing return tags, invalid language/region codes, missing self-reference and `x-default`, relative URLs, targets that aren't 200, are non-indexable or aren't canonical.
   - XML sitemaps: read existing ones (index, gzip and text sitemaps, from robots.txt or a URL) to find pages missing from them, non-indexable pages in them, orphan pages, and malformed or missing sitemaps; generate standard and image sitemaps from a crawl.
   - Structured data: parse JSON-LD, Microdata and RDFa; report syntax errors and unknown types; validate against Schema.org and Google's rich result requirements.
   - Open Graph and Twitter card tags: missing, too long, broken or relative `og:image`.
   - AMP: crawl and validate AMP URLs (`amphtml` is already collected).
   - robots.txt: view, edit and test a custom robots.txt against the crawl before publishing it.
4. **Measurement follow-ups** (from comparing exports with other SEO crawlers):
   - Readability: other crawlers count sentences and syllables differently (Flesch often differs by 10-30 points), and some leave `<nav>` and `<footer>` out of word counts by default. Words in adjacent inline elements (`<strong>A</strong><span>B</span>`) run together, as they render without CSS; the test site's reference splits words at every element boundary, so card-style pages count fewer words than it expects. Their word count is also often exactly 1 higher than ours on crawler-test.com pages (cause not yet found).
   - Title/description pixel widths: hinted (grid-fitted) glyph widths would be more exact; ours are rounded design widths, off by up to ~35 px on i/f-heavy titles.
   - JS mode transferred bytes look ~175 bytes too high (HTTP/2 header bytes, it appears).
   - Title 2 / Meta Description 2 / Canonical 2 columns, and H1 text from an `<img alt>` inside the H1.
5. **Saved crawls and very large crawls.** Every crawl is already saved to SQLite (the last 10 are kept). Still to do:
   - a saved-crawls screen: list, reopen and delete crawls. It is the base for crawl comparison and scheduling (item 10), and replaces the fixed limit of 10;
   - the UI fetching results a page at a time, with filters, sorting and dashboard figures worked out in SQL, so the rows no longer have to fit in the renderer's memory. Queries may then need a worker thread, since `node:sqlite` is synchronous.
6. **Crawl settings:**
   - include/exclude patterns, subdomain scope, crawl delay;
   - a higher default max depth (the test site's 16-click chain stops at 10), and crawl-trap detection (calendars, repeating relative paths, endless parameters);
   - follow internal and external nofollow links (on/off), and ignore robots.txt (still reporting what it would have blocked);
   - JS mode: make the render wait after load (fixed at 5 s) configurable, and a per-page render timeout;
   - list mode: crawl an uploaded URL list instead of following links (for site migrations, with redirect checks per URL);
   - user-agent presets: Googlebot (desktop/smartphone), Bingbot, AI crawlers (GPTBot, ClaudeBot, PerplexityBot…), with robots.txt evaluated for the chosen agent;
   - custom HTTP headers (Accept-Language, cookies, auth tokens), HTTP Basic/Digest authentication, and forms-based login;
   - segments: named URL groups (by pattern) that the dashboard and filters can break down by.
7. **Custom extraction and search:** extract data with CSS selectors, XPath or regex into extra columns; search page source or rendered HTML for text or regex (tracking tags, keywords); run custom JavaScript snippets in JS mode (scroll, click, extract).
8. **Rendering output:** store raw and rendered HTML per page, show a diff of what JavaScript changed (content, links, title, canonical, robots), record console errors and dialogs, and take screenshots. Compare a Googlebot fetch with a browser fetch to flag cloaking.
9. **Content quality:**
    - spelling and grammar checks (for example LanguageTool or nspell), with dictionaries per page language;
    - AI features (Claude API): content audits, rewritten titles and meta descriptions, grouping pages by topic, semantically similar pages (embeddings) and a relevance score that flags off-topic pages. Exact and near-duplicate detection is done.
10. **Reporting and automation:**
    - compare two crawls (new, removed and changed URLs, issues fixed and introduced), including staging vs production with URL mapping;
    - bulk exports (all issues with their URLs, broken links with sources, all links, all images);
    - a command-line mode for scripted crawls, and scheduled crawls with automatic export.
11. **Visualisations:** force-directed crawl diagram and directory tree graph, coloured by status or indexability.
12. **Integrations:** PageSpeed Insights / Lighthouse (Core Web Vitals, CrUX, mobile usability), Google Search Console (clicks and impressions, URL Inspection), Google Analytics, accessibility checks with axe-core (JS mode), and backlink metrics (Majestic, Ahrefs, Moz). These need API keys or OAuth, so they come last.
13. **Packaging:** code signing, auto-update, and macOS/Linux builds (the Windows installer is done).
