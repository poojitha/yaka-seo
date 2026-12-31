import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { log } from 'crawlee';
import type { CrawlOptions, ExternalCheck, PageLink, PageResult } from '@shared/types';
import { co2Milligrams } from '../../src/main/carbon';
import { SiteCrawler } from '../../src/main/crawler';
import { CrawlStore } from '../../src/main/store';

/*
 * Test site, served on 127.0.0.1 (depth of each page from "/" in brackets):
 *
 *   /                [0] links to everything below, plus off-scope links
 *   ├─ /a            [1] ─ /a/deep [2] ─ /a/deep/deeper [3]
 *   ├─ /b            [1] meta noindex
 *   ├─ /xrobots      [1] X-Robots-Tag: noindex
 *   ├─ /missing      [1] 404, and links to /from-404 (must not be followed)
 *   ├─ /redirect     [1] 301 -> /c
 *   ├─ /broken       [1] connection is dropped (network failure)
 *   ├─ /private/...      disallowed by robots.txt
 *   └─ localhost / example.org links: other hostnames, out of scope
 *
 * Unlinked: /slow (concurrency), /spa (JavaScript), /blocked and /challenge (bot protection),
 * /docs/guide/page (response headers, size and hash), /weight/a ─ /weight/b (transferred bytes),
 * /dup ─ /dup/1, /dup/2 (near duplicates of each other), /dup/3 (different text), /dup/noindex (copy of /dup/1).
 * /bad-charset is HTML served with charset=utf-6, which no decoder knows.
 * Parsed as browsers do: /bare-text is text with no tags at all; /div-in-head has a <div> in <head>, which ends the
 * head, so the canonical and rel=next after it are in <body>.
 * Redirects: /chain 302 -> /redirect 301 -> /c, /loop 302 -> itself, /meta-refresh and /refresh-header (-> /c),
 * /js-redirect (location.replace -> /c), /push-state (history.pushState, not a redirect).
 * /files links to non-HTML responses: an image, a PDF (noindex and canonical by header), a 204, an unknown
 * Content-Type, a 301 to another image (/files/moved.png), and a video.
 * /odd-responses links to: HTML with no Content-Type, a 419 with its own reason phrase, a 407 from the site itself,
 * and a page nested deep enough to crash Chromium's renderer.
 * URL identity: /slash links to /slash/ (a different page), /utm to /utm/target with and without utm_ parameters.
 * Redirect edge cases: /to-other-host 301 -> localhost (another host), /no-location 301 without a Location (with a
 * body), /not-modified 304, /redirect-cookie 302 that sets a cookie, /self-refresh (5 s, to itself: a reload) and
 * /self-refresh-now (0 s, to itself: a loop).
 * Bytes as served: /latin1 (ISO-8859-1) and /bom (UTF-8 with a byte order mark).
 * Rendering: /delayed (a timer and a fetch add content and links after load), /delayed-redirect (location change
 * after 1 s), /iframe (its frame's content isn't the page's), /robots-script (a script robots.txt blocks would add an
 * H1), /noindex-removed (JavaScript removes a served noindex), /xhtml-bad (XHTML that isn't well-formed XML).
 * Discovery: /discovery points at /found/... pages through everything but plain links (canonical, hreflang, pagination,
 * amphtml, mobile alternate, a feed, the Link header, an image map and an iframe), alongside resources that are not
 * followed (stylesheet, icon, preload).
 */
const html = (body: string, head = '') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const links = (...paths: string[]) => paths.map((p) => `<a href="${p}">${p}</a>`).join('\n');

type Route = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
const page =
    (body: string, head = '', status = 200, headers: Record<string, string> = {}): Route =>
    (_req, res) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
        res.end(html(body, head));
    };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: Server;
let origin: string;
let port: number;
/** Paths the server has been asked for, in order (robots.txt excluded). */
let requested: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
/** User-Agent header of each page request, by path. */
let userAgents = new Map<string, string>();

const DETAILS_BODY = html('<h1>Guide</h1><p>Short text.</p>', '<title>Guide</title>');
const WEIGHT_RESOURCES = '<link rel="stylesheet" href="/weight/style.css"><img src="/weight/pixel.png">';
const WEIGHT_A_BODY = html(`${WEIGHT_RESOURCES}${links('/weight/b')}<p>${'Compressible text. '.repeat(200)}</p>`, '<title>A</title>');
const WEIGHT_A_GZIP = gzipSync(WEIGHT_A_BODY);
const WEIGHT_CSS = `body { color: #333; }\n${'/* padding */\n'.repeat(100)}`;
// A valid 1x1 PNG, so the browser finishes loading it.
const WEIGHT_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
// An MP4 header and padding: Chromium's media player opens it but never finishes the response.
const VIDEO = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypmp42', 'latin1'), Buffer.alloc(1012)]);

// Bodies whose bytes differ from their text re-encoded as UTF-8.
const LATIN1_BODY = Buffer.from(html('<p>Caf\xe9 cr\xe8me</p>', '<title>Caf\xe9</title>'), 'latin1');
const BOM_BODY = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(html('<p>Byte order mark</p>', '<title>BOM</title>'))]);

const ARTICLE = Array.from({ length: 200 }, (_, i) => `This is sentence ${i} of the article.`).join(' ');
const OTHER_ARTICLE = Array.from({ length: 200 }, (_, i) => `Another text, paragraph ${i * 3} here.`).join(' ');

const routes: Record<string, Route> = {
    '/robots.txt': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('User-agent: *\nDisallow: /private\n');
    },
    '/': (req, res) =>
        page(
            links('/a', '/b', '/xrobots', '/missing', '/redirect', '/broken', '/private/secret', `http://localhost:${port}/offsite`, 'https://example.org/'),
            '<title>Home</title><meta name="description" content="Home page">',
        )(req, res),
    '/a': page(`<h1>A</h1>${links('/a/deep')}`, '<title>A</title>'),
    // External links (localhost is another host), one broken and one robots.txt disallows, and anchor text issues.
    '/outbound': (req, res) =>
        page(
            `${links(`http://localhost:${port}/a`, `http://localhost:${port}/gone`, `http://localhost:${port}/private/x`)}
             <a href="/a">Read more »</a> <a href="/a"><img src="/x.png"></a> <a href="http://localhost:${port}/gone">Old page</a>`,
            '<title>Outbound</title>',
        )(req, res),
    '/a/deep': page(links('/a/deep/deeper'), '<title>Deep</title>'),
    '/a/deep/deeper': page('<p>leaf</p>', '<title>Deeper</title>'),
    '/b': page('<p>b</p>', '<title>B</title><meta name="robots" content="noindex">'),
    '/xrobots': page('<p>x</p>', '<title>X</title>', 200, { 'x-robots-tag': 'noindex' }),
    '/missing': page(links('/from-404'), '<title>Not found</title>', 404),
    '/from-404': page('<p>should never be crawled</p>'),
    '/redirect': (_req, res) => {
        res.writeHead(301, { location: '/c' });
        res.end();
    },
    '/c': page('<p>redirect target</p>', '<title>C</title>'),
    '/chain': (_req, res) => {
        res.writeHead(302, { location: '/redirect' });
        res.end();
    },
    '/loop': (_req, res) => {
        res.writeHead(302, { location: '/loop' });
        res.end();
    },
    '/meta-refresh': page('<p>moving</p>', '<title>Moving</title><meta http-equiv="refresh" content="0; url=/c">'),
    '/refresh-header': page('<p>moving</p>', '<title>Refresh header</title>', 200, { refresh: '0; url=/c' }),
    '/js-redirect': page('<p>moving</p><script>location.replace("/c")</script>', '<title>JS redirect</title>'),
    '/push-state': page('<p>stays</p><script>history.pushState({}, "", "/pushed")</script>', '<title>Push state</title>'),
    '/broken': (req) => {
        req.socket.destroy();
    },
    '/private/secret': page('<p>robots.txt should block this</p>'),

    // Separate mini-site for concurrency / stop tests: a hub linking to 20 slow pages.
    '/slow': page(links(...Array.from({ length: 20 }, (_, i) => `/slow/${i}`))),

    // Client-rendered page: title and a link only exist after JavaScript runs.
    '/spa': page(
        '<div id="root"></div><script>document.title = "Rendered title"; document.getElementById("root").innerHTML = \'<h1>Hello</h1><a href="/spa/child">child</a>\';</script>',
    ),
    '/spa/child': page('<p>child</p>', '<title>Child</title>'),

    // Bot protection: an Akamai edge block, and an Akamai challenge served with 200 whose links aren't the site's.
    '/blocked': page('<h1>Access Denied</h1>', '<title>Access Denied</title>', 403, { server: 'AkamaiGHost' }),
    '/challenge': page(`<div id="sec-if-cpt-container"></div>${links('/from-challenge')}`),
    '/from-challenge': page('<p>should never be crawled</p>'),

    // Near duplicates: /dup/2 is /dup/1 with one word changed; /dup/noindex is an exact copy but isn't checked.
    '/dup': page(links('/dup/1', '/dup/2', '/dup/3', '/dup/noindex', '/dup/1'), '<title>Dup hub</title>'),
    '/dup/1': page(`<p>${ARTICLE}</p>${links('/dup')}`, '<title>One</title>'),
    '/dup/2': page(`<p>${ARTICLE.replace('sentence 150', 'sentence changed')}</p>${links('/dup', '/dup/1')}`, '<title>Two</title>'),
    '/dup/3': page(`<p>${OTHER_ARTICLE}</p>`, '<title>Three</title>'),
    '/dup/noindex': page(`<p>${ARTICLE}</p>`, '<title>Copy</title><meta name="robots" content="noindex">'),

    '/bad-charset': page('<p>Readable anyway</p>', '<title>Bad charset</title>', 200, { 'content-type': 'text/html; charset=utf-6' }),

    '/bare-text': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('Status code 200 body');
    },
    '/div-in-head': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><head><title>Div</title><div>oops</div><link rel="canonical" href="/elsewhere"><link rel="next" href="/n"></head><body><p>Text</p></body></html>');
    },

    // Linked files that aren't HTML: each is still a row, with its status and headers.
    '/files': page(links('/files/pixel.png', '/files/doc.pdf', '/files/empty', '/files/odd', '/files/to-image', '/files/video.mp4'), '<title>Files</title>'),
    '/files/pixel.png': (_req, res) => {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': WEIGHT_PNG.length, 'last-modified': 'Tue, 01 Sep 2026 10:00:00 GMT' });
        res.end(WEIGHT_PNG);
    },
    '/files/doc.pdf': (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/pdf', 'x-robots-tag': 'noindex', link: '</files/other.pdf>; rel="canonical"' });
        res.end('%PDF-1.4 not really a pdf');
    },
    '/files/empty': (_req, res) => {
        res.writeHead(204);
        res.end();
    },
    '/files/odd': (_req, res) => {
        res.writeHead(200, { 'content-type': 'abc/xyz; charset=UTF-8' });
        res.end('text');
    },
    '/files/to-image': (_req, res) => {
        res.writeHead(301, { location: '/files/moved.png' });
        res.end();
    },
    '/files/moved.png': (_req, res) => {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(WEIGHT_PNG);
    },
    '/files/video.mp4': (_req, res) => {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': VIDEO.length });
        res.end(VIDEO);
    },

    '/odd-responses': page(links('/no-type', '/reason', '/proxy-auth', '/nested'), '<title>Odd responses</title>'),
    '/no-type': (_req, res) => {
        res.writeHead(200);
        res.end(html('<h1>Sniffed</h1><p>Served without a Content-Type.</p>', '<title>No type</title>'));
    },
    // A code Node's table doesn't know, so only the reason phrase as sent names it.
    '/reason': (_req, res) => {
        res.writeHead(419, 'Page Expired', { 'content-type': 'text/html; charset=utf-8' });
        res.end(html('<p>Expired</p>'));
    },
    '/proxy-auth': page('<p>Auth</p>', '', 407),
    '/nested': page(`${'<div>'.repeat(300)}<p>Deep</p>${'</div>'.repeat(300)}`, '<title>Nested</title>'),

    '/slash': page(links('/slash/', '/slash'), '<title>Without slash</title>'),
    '/slash/': page('<p>with slash</p>', '<title>With slash</title>'),
    '/utm': page(links('/utm/target', '/utm/target?utm_source=news&utm_medium=email'), '<title>UTM</title>'),
    '/utm/target': page('<p>target</p>', '<title>UTM target</title>'),

    '/edge-redirects': page(links('/to-other-host', '/no-location', '/not-modified', '/redirect-cookie', '/self-refresh', '/self-refresh-now'), '<title>Edge redirects</title>'),
    '/to-other-host': (_req, res) => {
        res.writeHead(301, { location: `http://localhost:${port}/c` });
        res.end();
    },
    '/no-location': (_req, res) => {
        res.writeHead(301, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html(links('/from-no-location'), '<title>301 Moved</title>'));
    },
    '/from-no-location': page('<p>should never be crawled</p>'),
    '/not-modified': (_req, res) => {
        res.writeHead(304);
        res.end();
    },
    '/redirect-cookie': (_req, res) => {
        res.writeHead(302, { location: '/c', 'set-cookie': 'session=abc123; Path=/; HttpOnly' });
        res.end();
    },
    '/self-refresh': page('<p>reloads</p>', `<title>Self refresh</title><meta http-equiv="refresh" content="5; url=/self-refresh">`),
    '/self-refresh-now': page('<p>loops</p>', `<title>Self refresh now</title><meta http-equiv="refresh" content="0; url=/self-refresh-now">`),

    '/latin1': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' });
        res.end(LATIN1_BODY);
    },
    '/bom': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(BOM_BODY);
    },

    '/delayed': page(
        `<div id="root">Unrendered</div>
        <script>
            setTimeout(() => {
                document.title = 'Rendered later';
                document.getElementById('root').innerHTML = '<a href="/c">later link</a>';
            }, 800);
            fetch('/ajax-data').then((r) => r.text()).then((href) => document.body.insertAdjacentHTML('beforeend', '<a href="' + href + '">ajax</a>'));
        </script>`,
        '<title>Unrendered</title>',
    ),
    '/ajax-data': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('/a');
    },
    '/delayed-redirect': page('<p>moving soon</p><script>setTimeout(() => { location.href = "/c"; }, 1000);</script>', '<title>Delayed redirect</title>'),
    '/iframe': page('<h1>Outer</h1><iframe src="/iframe/inner"></iframe>', '<title>Iframe</title>'),
    '/iframe/inner': page(`<h1>Inner</h1>${links('/c')}<p>${'Inner words. '.repeat(20)}</p>`, '<title>Inner</title>'),
    '/robots-script': page('<h1>Main</h1><script src="/private/add.js"></script>', '<title>Robots script</title>'),
    '/private/add.js': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end('document.body.insertAdjacentHTML("beforeend", "<h1>Injected</h1>");');
    },
    '/noindex-removed': page('<p>x</p><script>document.querySelector(\'meta[name="robots"]\').remove();</script>', '<title>Noindex removed</title><meta name="robots" content="noindex">'),
    '/xhtml-bad': (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/xhtml+xml' });
        res.end('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Bad XHTML</title></head><body><p>Unclosed<br></body></html>');
    },

    '/discovery': page(
        `<a href="/found/de">Deutsch</a>
         <map name="m"><area shape="rect" coords="0,0,1,1" href="/found/area"></map>
         <iframe src="/found/frame"></iframe>`,
        `<title>Discovery</title>
         <link rel="canonical" href="/found/canonical">
         <link rel="alternate" hreflang="de" href="/found/de">
         <link rel="alternate" hreflang="fr" href="https://example.org/fr">
         <link rel="amphtml" href="/found/amp">
         <link rel="alternate" media="only screen and (max-width: 640px)" href="/found/mobile">
         <link rel="next" href="/found/page-2">
         <link rel="alternate" type="application/rss+xml" href="/found/feed">
         <link rel="stylesheet" href="/found/style.css">
         <link rel="shortcut icon" href="/found/icon.png">`,
        200,
        { link: '</found/prev>; rel="prev", </found/es>; rel="alternate"; hreflang="es", </found/preload.js>; rel=preload; as=script' },
    ),
    ...Object.fromEntries(
        ['canonical', 'de', 'es', 'amp', 'mobile', 'page-2', 'prev', 'feed', 'area', 'frame-target'].map((name) => [`/found/${name}`, page(`<p>${name}</p>`, `<title>${name}</title>`)]),
    ),
    '/found/frame': (_req, res) => {
        res.writeHead(301, { location: '/found/frame-target' });
        res.end();
    },

    // Response-level fields: headers the crawler reports, and a fixed body for size and hash.
    '/docs/guide/page': (_req, res) => {
        res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'last-modified': 'Tue, 01 Sep 2026 10:00:00 GMT',
            'set-cookie': ['session=abc; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT', 'consent=yes'],
            link: '</docs/guide/page?p=2>; rel="next"',
        });
        res.end(DETAILS_BODY);
    },

    // Page weight: /weight/a is gzipped and chunked (no Content-Length); both pages load the same cacheable CSS and image.
    '/weight/a': (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' });
        res.write(WEIGHT_A_GZIP.subarray(0, 100));
        res.end(WEIGHT_A_GZIP.subarray(100));
    },
    '/weight/b': page(WEIGHT_RESOURCES, '<title>B</title>'),
    '/weight/style.css': (_req, res) => {
        // Explicit Content-Length: after writeHead() Node would otherwise send it chunked, and the browser counts chunk framing.
        res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'public, max-age=3600', 'content-length': Buffer.byteLength(WEIGHT_CSS) });
        res.end(WEIGHT_CSS);
    },
    '/weight/pixel.png': (_req, res) => {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600', 'content-length': WEIGHT_PNG.length });
        res.end(WEIGHT_PNG);
    },
};

beforeAll(async () => {
    // Keep Crawlee from writing ./storage and from logging every request.
    process.env.CRAWLEE_STORAGE_DIR = mkdtempSync(join(tmpdir(), 'screamingai-test-'));
    log.setLevel(log.LEVELS.OFF);

    server = createServer(async (req, res) => {
        const path = new URL(req.url!, 'http://x').pathname;
        if (path !== '/robots.txt') requested.push(path);
        userAgents.set(path, req.headers['user-agent'] ?? '');
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
            if (path.startsWith('/slow/')) {
                await sleep(400);
                page(`<p>${path}</p>`, `<title>${path}</title>`)(req, res);
            } else {
                await (routes[path] ?? page('<p>not found</p>', '', 404))(req, res);
            }
        } finally {
            inFlight--;
        }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(process.env.CRAWLEE_STORAGE_DIR!, { recursive: true, force: true });
});

beforeEach(() => {
    requested = [];
    inFlight = 0;
    maxInFlight = 0;
    userAgents = new Map();
});

const defaults: Omit<CrawlOptions, 'startUrl'> = { maxPages: 100, maxDepth: 10, concurrency: 5, renderJs: false, userAgent: '', checkExternalLinks: false };

async function crawl(path: string, options: Partial<CrawlOptions> = {}, crawler = new SiteCrawler()) {
    const rows: PageResult[] = [];
    const links = new Map<string, PageLink[]>();
    const checks: ExternalCheck[] = [];
    const analysis = await crawler.run(
        { ...defaults, startUrl: origin + path, ...options },
        (r, l) => {
            rows.push(r);
            links.set(r.url, l);
        },
        (check) => check && checks.push(check),
    );
    const byPath = new Map(rows.map((r) => [new URL(r.url).pathname, r]));
    /** Post-crawl fields for a path. */
    const analysed = (p: string) => analysis[byPath.get(p)!.url];
    return { rows, byPath, paths: [...byPath.keys()].sort(), analysis, analysed, links, checks };
}

describe('SiteCrawler (fast HTML mode)', () => {
    it('checks each external link target once after the crawl, and counts each page\'s broken ones', async () => {
        const { byPath, analysed, checks } = await crawl('/outbound', { maxDepth: 0, checkExternalLinks: true });
        const ext = (path: string) => `http://localhost:${port}${path}`;
        expect(checks.map((c) => [c.url, c.status, c.statusText]).sort()).toEqual([
            [ext('/a'), 200, 'OK'],
            [ext('/gone'), 404, 'Not Found'],
            [ext('/private/x'), null, 'Blocked by robots.txt'],
        ]);
        expect(analysed('/outbound').brokenExternalOutlinks).toBe(1);
        expect(byPath.get('/outbound')).toMatchObject({ genericAnchorLinks: 1, emptyAnchorLinks: 1 });
    });

    it('checks no external links when the option is off, or the crawl was stopped', async () => {
        const off = await crawl('/outbound', { maxDepth: 0 });
        expect(off.checks).toEqual([]);
        expect(off.analysed('/outbound').brokenExternalOutlinks).toBeNull();

        const crawler = new SiteCrawler();
        const stopped = crawl('/outbound', { maxDepth: 0, checkExternalLinks: true }, crawler);
        crawler.stop();
        expect((await stopped).checks).toEqual([]);
    });

    it('crawls every in-scope page and reports each exactly once', async () => {
        const { rows, paths } = await crawl('/');
        expect(paths).toEqual(['/', '/a', '/a/deep', '/a/deep/deeper', '/b', '/broken', '/c', '/missing', '/private/secret', '/redirect', '/xrobots']);
        expect(rows).toHaveLength(paths.length);
    });

    it('follows canonicals, hreflang, pagination, other <link>s, the Link header, image maps and iframes, and says how each URL was found', async () => {
        const { byPath, paths } = await crawl('/discovery');
        const via = Object.fromEntries(paths.map((p) => [p, byPath.get(p)!.foundVia]));
        expect(via).toEqual({
            '/discovery': 'Start URL',
            // Linked as well as an hreflang alternate: the link counts.
            '/found/de': 'Link',
            '/found/canonical': 'Canonical',
            '/found/es': 'Hreflang',
            '/found/amp': 'AMP',
            '/found/mobile': 'Mobile alternate',
            '/found/page-2': 'Pagination',
            '/found/prev': 'Pagination',
            '/found/feed': 'Link element',
            '/found/area': 'Image map',
            '/found/frame': 'Iframe',
            '/found/frame-target': 'Redirect',
        });
        expect(byPath.get('/found/canonical')!.depth).toBe(1);
        // Resources aren't followed, and an hreflang on another host is out of scope.
        expect(requested).not.toContain('/found/style.css');
        expect(requested).not.toContain('/found/icon.png');
        expect(requested).not.toContain('/found/preload.js');
    });

    it('extracts SEO fields, status, content type, depth and timing for a page', async () => {
        const { byPath } = await crawl('/');
        const home = byPath.get('/')!;
        expect(home).toMatchObject({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            depth: 0,
            title: 'Home',
            metaDescription: 'Home page',
            indexable: true,
            redirectUrl: null,
            error: null,
            // localhost counts as external: a different hostname from 127.0.0.1.
            internalLinks: 7,
            externalLinks: 2,
        });
        expect(home.responseTimeMs).toBeGreaterThanOrEqual(0);
        expect(byPath.get('/a')).toMatchObject({ depth: 1, h1: 'A' });
        expect(byPath.get('/a/deep/deeper')!.depth).toBe(3);
    });

    it('respects robots.txt, listing a blocked URL without requesting it', async () => {
        const { byPath, analysed } = await crawl('/');
        expect(requested).not.toContain('/private/secret');
        expect(byPath.get('/private/secret')).toMatchObject({
            depth: 1,
            status: null,
            statusText: 'Blocked by robots.txt',
            indexable: false,
            indexabilityReason: 'Blocked by robots.txt',
            responseTimeMs: null,
            error: null,
        });
        expect(analysed('/private/secret')).toMatchObject({ inlinks: 1 });
    });

    it('stays on the start hostname (127.0.0.1 and localhost are different hosts)', async () => {
        const { rows } = await crawl('/');
        expect(requested).not.toContain('/offsite');
        expect(rows.every((r) => new URL(r.url).hostname === '127.0.0.1')).toBe(true);
    });

    it('reports 4xx pages as results and does not follow their links', async () => {
        const { byPath } = await crawl('/');
        expect(byPath.get('/missing')).toMatchObject({ status: 404, indexable: false, indexabilityReason: 'Status 404', error: null });
        // The error page's content isn't analysed: it has a title and a link, neither reported.
        expect(byPath.get('/missing')).toMatchObject({ title: '', wordCount: 0, internalLinks: 0, textRatio: 0, readability: '' });
        expect(requested).not.toContain('/from-404');
        // Reported once, not retried as a failure.
        expect(requested.filter((p) => p === '/missing')).toHaveLength(1);
    });

    it('reports a redirect as its own 3xx row and crawls the target as a separate row', async () => {
        const { byPath } = await crawl('/');
        expect(byPath.get('/redirect')).toMatchObject({
            status: 301,
            statusText: 'Moved Permanently',
            redirectUrl: `${origin}/c`,
            redirectType: 'HTTP Redirect',
            indexable: false,
            indexabilityReason: 'Redirected',
            title: '',
            error: null,
        });
        expect(byPath.get('/c')).toMatchObject({ status: 200, title: 'C', depth: 2, redirectUrl: null });
        expect(byPath.get('/a')).toMatchObject({ redirectType: '', redirectUrl: null });
    });

    it('reports each hop of a redirect chain', async () => {
        const { byPath } = await crawl('/chain');
        expect(byPath.get('/chain')).toMatchObject({ status: 302, redirectUrl: `${origin}/redirect`, depth: 0 });
        expect(byPath.get('/redirect')).toMatchObject({ status: 301, redirectUrl: `${origin}/c`, depth: 1 });
        expect(byPath.get('/c')).toMatchObject({ status: 200, title: 'C', depth: 2 });
    });

    it('reports a redirect loop as a redirect, not an error', async () => {
        const { byPath } = await crawl('/loop');
        expect(byPath.get('/loop')).toMatchObject({ status: 302, redirectUrl: `${origin}/loop`, redirectType: 'HTTP Redirect', httpVersion: '1.1', error: null });
    });

    it('keeps URLs apart that differ only by a trailing slash or utm_ parameters', async () => {
        const slash = await crawl('/slash');
        expect(slash.rows.map((r) => r.url).sort()).toEqual([`${origin}/slash`, `${origin}/slash/`]);
        expect(slash.byPath.get('/slash/')).toMatchObject({ title: 'With slash', depth: 1 });
        const utm = await crawl('/utm');
        expect(utm.rows.map((r) => r.url).sort()).toEqual([`${origin}/utm`, `${origin}/utm/target`, `${origin}/utm/target?utm_source=news&utm_medium=email`]);
    });

    it('reports redirect edge cases: another host, no Location, 304, cookies, and refreshes to the page itself', async () => {
        const { byPath, paths } = await crawl('/edge-redirects');
        // The target is on another host: the redirect is still a row, and the target isn't crawled.
        expect(byPath.get('/to-other-host')).toMatchObject({ status: 301, redirectUrl: `http://localhost:${port}/c`, redirectType: 'HTTP Redirect', error: null });
        expect(requested.filter((p) => p === '/c')).toHaveLength(1);
        // A 3xx without a Location isn't a redirect, and like any non-2xx page its content isn't analysed.
        expect(byPath.get('/no-location')).toMatchObject({ status: 301, redirectUrl: null, redirectType: '', indexabilityReason: 'Status 301', title: '', error: null });
        expect(paths).not.toContain('/from-no-location');
        expect(byPath.get('/not-modified')).toMatchObject({ status: 304, redirectUrl: null, indexabilityReason: 'Status 304', error: null });
        expect(byPath.get('/redirect-cookie')).toMatchObject({ status: 302, redirectUrl: `${origin}/c`, cookies: 'session' });
        // A delayed refresh to itself just reloads the page; an immediate one loops, so it's a redirect (to itself).
        expect(byPath.get('/self-refresh')).toMatchObject({ redirectUrl: null, redirectType: '', indexable: true });
        expect(byPath.get('/self-refresh-now')).toMatchObject({
            redirectUrl: `${origin}/self-refresh-now`,
            redirectType: 'Meta Refresh Redirect',
            indexable: false,
            indexabilityReason: 'Redirected',
        });
    });

    it('reports the size and hash of the bytes as served, decoding the text by its charset', async () => {
        const latin1 = await crawl('/latin1', { maxDepth: 0 });
        expect(latin1.byPath.get('/latin1')).toMatchObject({
            sizeBytes: LATIN1_BODY.length,
            hash: createHash('md5').update(LATIN1_BODY).digest('hex'),
            title: 'Café',
            wordCount: 2,
        });
        const bom = await crawl('/bom', { maxDepth: 0 });
        expect(bom.byPath.get('/bom')).toMatchObject({ sizeBytes: BOM_BODY.length, title: 'BOM' });
    });

    it.each([
        ['/meta-refresh', 'Meta Refresh Redirect', 'Moving'],
        ['/refresh-header', 'HTTP Refresh Redirect', 'Refresh header'],
    ])('reports %s as a %s with its own content, and crawls the target', async (path, redirectType, title) => {
        const { byPath } = await crawl(path);
        expect(byPath.get(path)).toMatchObject({
            status: 200,
            title,
            redirectType,
            redirectUrl: `${origin}/c`,
            indexable: false,
            indexabilityReason: 'Redirected',
            error: null,
        });
        expect(byPath.get('/c')).toMatchObject({ status: 200, title: 'C' });
    });

    it('reports linked files that are not HTML as rows with their status and headers, not as errors', async () => {
        const { byPath } = await crawl('/files');
        expect(byPath.get('/files/pixel.png')).toMatchObject({
            status: 200,
            contentType: 'image/png',
            sizeBytes: WEIGHT_PNG.length,
            transferredBytes: WEIGHT_PNG.length,
            lastModified: 'Tue, 01 Sep 2026 10:00:00 GMT',
            title: '',
            wordCount: 0,
            indexable: true,
            error: null,
        });
        // Header directives apply to any file.
        expect(byPath.get('/files/doc.pdf')).toMatchObject({
            contentType: 'application/pdf',
            xRobotsTag: 'noindex',
            canonical: `${origin}/files/other.pdf`,
            indexable: false,
            indexabilityReason: 'noindex (X-Robots-Tag)',
            error: null,
        });
        expect(byPath.get('/files/empty')).toMatchObject({ status: 204, statusText: 'No Content', contentType: null, sizeBytes: 0, error: null });
        expect(byPath.get('/files/odd')).toMatchObject({ status: 200, contentType: 'abc/xyz; charset=UTF-8', error: null });
        // A redirect whose target isn't HTML still queues the target.
        expect(byPath.get('/files/to-image')).toMatchObject({ status: 301, redirectUrl: `${origin}/files/moved.png` });
        expect(byPath.get('/files/moved.png')).toMatchObject({ status: 200, contentType: 'image/png', error: null });
        expect(byPath.get('/files/video.mp4')).toMatchObject({ status: 200, contentType: 'video/mp4', sizeBytes: VIDEO.length, error: null });
    });

    it('sniffs HTML without a Content-Type, and reports the reason phrase as sent', async () => {
        const { byPath } = await crawl('/odd-responses');
        expect(byPath.get('/no-type')).toMatchObject({ status: 200, contentType: null, title: 'No type', h1: 'Sniffed', error: null });
        expect(byPath.get('/reason')).toMatchObject({ status: 419, statusText: 'Page Expired', error: null });
        expect(byPath.get('/proxy-auth')).toMatchObject({ status: 407, statusText: 'Proxy Authentication Required', error: null });
    });

    it('reads a page with an unknown charset as UTF-8 instead of failing it', async () => {
        const { byPath } = await crawl('/bad-charset');
        expect(byPath.get('/bad-charset')).toMatchObject({
            status: 200,
            contentType: 'text/html; charset=utf-6',
            title: 'Bad charset',
            wordCount: 2,
            error: null,
        });
    });

    it('parses HTML as a browser does: implied <body>, and a <div> ends <head>', async () => {
        const { byPath } = await crawl('/bare-text');
        expect(byPath.get('/bare-text')).toMatchObject({ wordCount: 4, textRatio: 100 });
        const { byPath: div } = await crawl('/div-in-head');
        // Link elements only count in <head>, so these are ignored.
        expect(div.get('/div-in-head')).toMatchObject({ title: 'Div', canonical: '', relNext: '', indexable: true });
    });

    it('reports response details: status text, HTTP version, headers, size, hash, folder depth and timestamp', async () => {
        const before = Date.now();
        const { byPath } = await crawl('/docs/guide/page', { maxDepth: 0 });
        const row = byPath.get('/docs/guide/page')!;
        expect(row).toMatchObject({
            statusText: 'OK',
            httpVersion: '1.1',
            lastModified: 'Tue, 01 Sep 2026 10:00:00 GMT',
            cookies: 'session, consent',
            httpRelNext: `${origin}/docs/guide/page?p=2`,
            sizeBytes: Buffer.byteLength(DETAILS_BODY),
            hash: createHash('md5').update(DETAILS_BODY).digest('hex'),
            folderDepth: 2,
            urlEncoded: `${origin}/docs/guide/page`,
        });
        expect(Date.parse(row.crawlTimestamp)).toBeGreaterThanOrEqual(before - 1000);
        expect(byPath.size).toBe(1);
    });

    it('reports compressed bytes transferred for a gzipped, chunked page; Total Transferred is the same (HTML only)', async () => {
        const { byPath } = await crawl('/weight/a', { maxDepth: 0 });
        expect(byPath.get('/weight/a')).toMatchObject({
            sizeBytes: Buffer.byteLength(WEIGHT_A_BODY),
            transferredBytes: WEIGHT_A_GZIP.length,
            totalTransferredBytes: WEIGHT_A_GZIP.length,
            co2Mg: co2Milligrams(WEIGHT_A_GZIP.length),
            // Not rated from the HTML alone.
            carbonRating: '',
        });
        expect(WEIGHT_A_GZIP.length).toBeLessThan(Buffer.byteLength(WEIGHT_A_BODY) / 2);
    });

    it('reports transferred bytes equal to the size for an uncompressed page', async () => {
        const { byPath } = await crawl('/docs/guide/page', { maxDepth: 0 });
        const size = Buffer.byteLength(DETAILS_BODY);
        expect(byPath.get('/docs/guide/page')).toMatchObject({ sizeBytes: size, transferredBytes: size, totalTransferredBytes: size });
    });

    it('sends rows without post-crawl fields, then returns inlinks and link scores for every page', async () => {
        const { rows, analysis, analysed } = await crawl('/');
        expect(rows.every((r) => r.inlinks === null && r.linkScore === null)).toBe(true);
        expect(Object.keys(analysis).sort()).toEqual(rows.map((r) => r.url).sort());

        expect(analysed('/')).toMatchObject({ inlinks: 0, uniqueInlinks: 0 });
        expect(analysed('/a')).toMatchObject({ inlinks: 1, uniqueInlinks: 1, uniqueJsInlinks: 0 });
        expect(analysed('/a/deep/deeper')).toMatchObject({ inlinks: 1, uniqueInlinks: 1 });
        // Unlinked pages and failures are still in the analysis, with their own link counts.
        expect(analysed('/broken')).toMatchObject({ uniqueInlinks: 1 });
        // /a, /a/deep, /a/deep/deeper, /b, /xrobots and /redirect (-> /c) are the 200 HTML pages besides /.
        expect(analysed('/a').percentOfTotal).toBeCloseTo((1 / 7) * 100, 2);

        const scores = Object.values(analysis).map((a) => a.linkScore!);
        expect(Math.max(...scores)).toBe(100);
        expect(scores.every((s) => s >= 0 && s <= 100)).toBe(true);
        // Deeper in a chain means more rank has flowed down to it.
        expect(analysed('/a/deep/deeper').linkScore!).toBeGreaterThan(analysed('/').linkScore!);
    });

    it('finds near-duplicate pages after the crawl, skipping non-indexable ones', async () => {
        const { analysed } = await crawl('/dup');
        expect(analysed('/dup/1')).toMatchObject({ nearDuplicates: 1, closestNearDuplicate: `${origin}/dup/2` });
        expect(analysed('/dup/1').closestNearDuplicateSimilarity!).toBeGreaterThanOrEqual(90);
        expect(analysed('/dup/2')).toMatchObject({ nearDuplicates: 1, closestNearDuplicate: `${origin}/dup/1` });
        expect(analysed('/dup/3')).toMatchObject({ nearDuplicates: 0, closestNearDuplicate: '' });
        expect(analysed('/dup/noindex')).toMatchObject({ nearDuplicates: null, closestNearDuplicate: '' });
        // /dup links to /dup/1 twice; /dup/2 links to it too.
        expect(analysed('/dup/1')).toMatchObject({ inlinks: 3, uniqueInlinks: 2 });
    });

    it('reports links that, once stored, give the same inlink and outlink counts as the rows', async () => {
        const { rows, analysis, links } = await crawl('/');
        const dir = mkdtempSync(join(tmpdir(), 'yaka-links-'));
        const store = CrawlStore.create(dir, { ...defaults, startUrl: origin });
        try {
            store.addPages(rows.map((row) => ({ row, links: links.get(row.url)! })));
            for (const row of rows) {
                expect(store.links(row.url, 'in', 1).total).toBe(analysis[row.url].inlinks);
                expect(store.links(row.url, 'out', 1).total).toBe(row.internalLinks + row.externalLinks);
            }
            expect(store.brokenLinks().map((b) => new URL(b.brokenUrl).pathname)).toEqual(['/broken', '/missing']);
        } finally {
            store.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('reports no JS-only links in fast HTML mode', async () => {
        const { byPath } = await crawl('/dup', { maxDepth: 0 });
        expect(byPath.get('/dup')).toMatchObject({ uniqueJsOutlinks: 0, uniqueExternalJsOutlinks: 0 });
    });

    it('gives 404 rows their status text', async () => {
        const { byPath } = await crawl('/');
        expect(byPath.get('/missing')!.statusText).toBe('Not Found');
    });

    it('reports noindex from meta robots and from the X-Robots-Tag header', async () => {
        const { byPath } = await crawl('/');
        expect(byPath.get('/b')).toMatchObject({ indexable: false, indexabilityReason: 'noindex (meta)' });
        expect(byPath.get('/xrobots')).toMatchObject({ indexable: false, indexabilityReason: 'noindex (X-Robots-Tag)' });
    });

    it('turns network failures into error rows', async () => {
        const { byPath } = await crawl('/');
        expect(byPath.get('/broken')).toMatchObject({ status: null, indexable: false, indexabilityReason: 'Error', depth: 1 });
        expect(byPath.get('/broken')!.error).toBeTruthy();
    });

    it.each([
        [0, ['/']],
        [1, ['/', '/a', '/b', '/broken', '/missing', '/private/secret', '/redirect', '/xrobots']],
        [2, ['/', '/a', '/a/deep', '/b', '/broken', '/c', '/missing', '/private/secret', '/redirect', '/xrobots']],
    ])('Depth %i limits how far links are followed', async (maxDepth, expected) => {
        const { paths } = await crawl('/', { maxDepth });
        expect(paths).toEqual(expected);
    });

    it.each([1, 3, 5])('Max pages %i caps the number of results', async (maxPages) => {
        const { rows } = await crawl('/', { maxPages });
        expect(rows).toHaveLength(maxPages);
    });

    it('sends the configured User-Agent, or a real-browser one when it is empty', async () => {
        await crawl('/a', { maxDepth: 0, userAgent: 'Mozilla/5.0 (compatible; TestBot/1.0)' });
        expect(userAgents.get('/a')).toBe('Mozilla/5.0 (compatible; TestBot/1.0)');

        await crawl('/a', { maxDepth: 0, userAgent: '', checkExternalLinks: false });
        expect(userAgents.get('/a')).toMatch(/Chrome\//);
    });

    it.each([
        ['/blocked', 403],
        ['/challenge', 200],
    ])('reports %s as blocked by bot protection and does not follow its links', async (path, status) => {
        const { byPath, paths } = await crawl(path);
        expect(byPath.get(path)).toMatchObject({ status, indexable: false, indexabilityReason: 'Blocked', title: '' });
        expect(byPath.get(path)!.error).toMatch(/^Blocked by bot protection \(Akamai\)/);
        expect(paths).toEqual([path]);
    });

    it('Threads caps how many requests run at once', async () => {
        await crawl('/slow', { concurrency: 2 });
        expect(maxInFlight).toBeLessThanOrEqual(2);
    });

    it('Threads actually runs requests in parallel', async () => {
        // 20 pages x 400 ms. Crawlee normally reaches the full Threads value at once; allow some slack for a busy machine.
        await crawl('/slow', { concurrency: 5 });
        expect(maxInFlight).toBeGreaterThanOrEqual(3);
    });

    it('a second crawl starts from a fresh queue', async () => {
        const crawler = new SiteCrawler();
        const first = await crawl('/', { maxDepth: 1 }, crawler);
        const second = await crawl('/', { maxDepth: 1 }, crawler);
        expect(second.paths).toEqual(first.paths);
    });

    it('isRunning is true only during a crawl, and a second concurrent run is rejected', async () => {
        const crawler = new SiteCrawler();
        expect(crawler.isRunning).toBe(false);
        const running = crawler.run({ ...defaults, startUrl: `${origin}/`, maxDepth: 0 }, () => {});
        await expect(crawler.run({ ...defaults, startUrl: `${origin}/` }, () => {})).rejects.toThrow('A crawl is already running');
        expect(crawler.isRunning).toBe(true);
        await running;
        expect(crawler.isRunning).toBe(false);
    });

    it('stop() ends the crawl early and run() resolves', async () => {
        const crawler = new SiteCrawler();
        const rows: PageResult[] = [];
        await crawler.run({ ...defaults, startUrl: `${origin}/slow`, concurrency: 1 }, (r) => {
            rows.push(r);
            if (rows.length === 2) crawler.stop();
        });
        expect(rows.length).toBeGreaterThanOrEqual(2);
        expect(rows.length).toBeLessThan(21);
        expect(crawler.isRunning).toBe(false);
    });

    it('stop() right after run() starts, while the queue is still opening, is not lost', async () => {
        const crawler = new SiteCrawler();
        const rows: PageResult[] = [];
        const running = crawler.run({ ...defaults, startUrl: `${origin}/slow`, concurrency: 1 }, (r) => rows.push(r));
        crawler.stop();
        await running;
        expect(rows).toEqual([]);
        expect(requested).toEqual([]);
        expect(crawler.isRunning).toBe(false);
    });

    it('stop() when no crawl is running does not affect the next crawl', async () => {
        const crawler = new SiteCrawler();
        crawler.stop();
        await crawler.teardown();
        const { paths } = await crawl('/', { maxDepth: 0 }, crawler);
        expect(paths).toEqual(['/']);
    });
});

describe('SiteCrawler (Render JavaScript mode)', () => {
    it('follows the same non-link URLs in browser mode', async () => {
        const { byPath } = await crawl('/discovery', { renderJs: true });
        expect(byPath.get('/found/canonical')?.foundVia).toBe('Canonical');
        expect(byPath.get('/found/prev')?.foundVia).toBe('Pagination');
        expect(byPath.get('/found/frame')?.foundVia).toBe('Iframe');
        expect(byPath.get('/found/frame-target')?.foundVia).toBe('Redirect');
        expect(byPath.has('/found/style.css')).toBe(false);
    });

    it('sees content and links that only exist after JavaScript runs', async () => {
        const { byPath, paths } = await crawl('/spa', { renderJs: true, concurrency: 2 });
        expect(byPath.get('/spa')).toMatchObject({ status: 200, title: 'Rendered title', h1: 'Hello', h1Count: 1 });
        expect(paths).toContain('/spa/child');
        expect(byPath.get('/spa/child')!.title).toBe('Child');
    });

    it('counts links that only exist after JavaScript as JS outlinks and JS inlinks', async () => {
        const { byPath, analysed, links } = await crawl('/spa', { renderJs: true, concurrency: 2 });
        expect(links.get(`${origin}/spa`)).toMatchObject([{ target: `${origin}/spa/child`, jsOnly: true }]);
        expect(byPath.get('/spa')).toMatchObject({ uniqueJsOutlinks: 1, uniqueExternalJsOutlinks: 0 });
        expect(analysed('/spa/child')).toMatchObject({ inlinks: 1, uniqueInlinks: 1, uniqueJsInlinks: 1 });

        // Links in the served HTML aren't JS links in browser mode.
        const plain = await crawl('/a', { renderJs: true, maxDepth: 1 });
        expect(plain.byPath.get('/a')!.uniqueJsOutlinks).toBe(0);
        expect(plain.analysed('/a/deep')).toMatchObject({ uniqueInlinks: 1, uniqueJsInlinks: 0 });
    });

    it('fast HTML mode does not see JavaScript-rendered content (for comparison)', async () => {
        const { byPath, paths } = await crawl('/spa', { renderJs: false });
        expect(byPath.get('/spa')).toMatchObject({ title: '', h1Count: 0 });
        expect(paths).not.toContain('/spa/child');
    });

    it('reports 404s as results and applies depth limits in browser mode too', async () => {
        const { byPath, paths } = await crawl('/', { renderJs: true, maxDepth: 1, concurrency: 3 });
        expect(byPath.get('/missing')).toMatchObject({ status: 404, error: null });
        expect(paths).not.toContain('/a/deep');
        expect(requested).not.toContain('/private/secret');
    });

    it('sends the configured User-Agent, or a real-browser one when it is empty', async () => {
        await crawl('/a', { renderJs: true, maxDepth: 0, userAgent: 'Mozilla/5.0 (compatible; TestBot/1.0)' });
        expect(userAgents.get('/a')).toBe('Mozilla/5.0 (compatible; TestBot/1.0)');

        await crawl('/a', { renderJs: true, maxDepth: 0, userAgent: '', checkExternalLinks: false });
        expect(userAgents.get('/a')).toMatch(/Chrome\//);
        expect(userAgents.get('/a')).not.toMatch(/Headless/);
    });

    it('reports response details and HTTP redirects in browser mode too', async () => {
        const details = await crawl('/docs/guide/page', { renderJs: true, maxDepth: 0 });
        expect(details.byPath.get('/docs/guide/page')).toMatchObject({
            statusText: 'OK',
            httpVersion: '1.1',
            lastModified: 'Tue, 01 Sep 2026 10:00:00 GMT',
            cookies: 'session, consent',
            sizeBytes: Buffer.byteLength(DETAILS_BODY),
            hash: createHash('md5').update(DETAILS_BODY).digest('hex'),
        });

        const chain = await crawl('/chain', { renderJs: true });
        expect(chain.byPath.get('/chain')).toMatchObject({ status: 302, redirectUrl: `${origin}/redirect`, redirectType: 'HTTP Redirect', title: '' });
        expect(chain.byPath.get('/redirect')).toMatchObject({ status: 301, redirectUrl: `${origin}/c` });
        expect(chain.byPath.get('/c')).toMatchObject({ status: 200, title: 'C' });
    });

    it('reports the page transferred bytes, and Total Transferred including every resource, with the cache off', async () => {
        // One at a time, so /weight/b loads after /weight/a has already fetched the shared CSS and image.
        const { byPath } = await crawl('/weight/a', { renderJs: true, concurrency: 1 });
        const resources = Buffer.byteLength(WEIGHT_CSS) + WEIGHT_PNG.length;
        const a = byPath.get('/weight/a')!;
        expect(a.sizeBytes).toBe(Buffer.byteLength(WEIGHT_A_BODY));
        // The browser counts bytes on the wire, which for this chunked response includes the chunk-size lines (17 bytes).
        expect(a.transferredBytes).toBeGreaterThanOrEqual(WEIGHT_A_GZIP.length);
        expect(a.transferredBytes).toBeLessThan(WEIGHT_A_GZIP.length + 32);
        expect(a.totalTransferredBytes).toBe(a.transferredBytes! + resources);
        expect(a.co2Mg).toBe(co2Milligrams(a.totalTransferredBytes!));
        expect(a.carbonRating).toBe('A+');

        const b = byPath.get('/weight/b')!;
        expect(b.transferredBytes).toBeGreaterThanOrEqual(b.sizeBytes!);
        // Counted again although /weight/a cached them.
        expect(b.totalTransferredBytes).toBe(b.transferredBytes! + resources);
        expect(requested.filter((p) => p === '/weight/style.css')).toHaveLength(2);
    });

    it.each([
        ['/meta-refresh', 'Meta Refresh Redirect', 'Moving'],
        ['/refresh-header', 'HTTP Refresh Redirect', 'Refresh header'],
        ['/js-redirect', 'JavaScript Redirect', 'JS redirect'],
    ])('keeps %s on its own content (no navigation mid-extraction) and reports a %s', async (path, redirectType, title) => {
        const { byPath } = await crawl(path, { renderJs: true, concurrency: 2 });
        expect(byPath.get(path)).toMatchObject({
            status: 200,
            title,
            redirectType,
            redirectUrl: `${origin}/c`,
            indexable: false,
            indexabilityReason: 'Redirected',
            error: null,
        });
        expect(byPath.get('/c')).toMatchObject({ status: 200, title: 'C' });
    });

    it('reports files and statuses the browser cannot show as a page like fast mode does, not as errors', async () => {
        const { byPath, rows } = await crawl('/files', { renderJs: true });
        // Chromium shows an image in a page of its own (titled "pixel.png (1×1)"); that isn't the site's content.
        expect(byPath.get('/files/pixel.png')).toMatchObject({
            status: 200,
            contentType: 'image/png',
            title: '',
            imagesMissingAlt: 0,
            indexable: true,
            error: null,
        });
        // Downloads (PDF, unknown Content-Type) and a 204 fail in the browser, so they're fetched over HTTP.
        expect(byPath.get('/files/doc.pdf')).toMatchObject({
            status: 200,
            contentType: 'application/pdf',
            indexabilityReason: 'noindex (X-Robots-Tag)',
            error: null,
        });
        expect(byPath.get('/files/odd')).toMatchObject({ status: 200, contentType: 'abc/xyz; charset=UTF-8', error: null });
        expect(byPath.get('/files/empty')).toMatchObject({ status: 204, statusText: 'No Content', error: null });
        expect(byPath.get('/files/to-image')).toMatchObject({ status: 301, redirectUrl: `${origin}/files/moved.png` });
        expect(byPath.get('/files/moved.png')).toMatchObject({ status: 200, title: '', error: null });
        // Fetched once over HTTP, not retried in the browser first.
        expect(requested.filter((p) => p === '/files/doc.pdf')).toHaveLength(2);
        // Chromium's media player never finishes a video's response; it's fetched over HTTP instead of timing out.
        expect(byPath.get('/files/video.mp4')).toMatchObject({ status: 200, contentType: 'video/mp4', sizeBytes: VIDEO.length, error: null });
        expect(rows.filter((r) => r.url.endsWith('/files/video.mp4'))).toHaveLength(1);
    });

    it('reports what the site sent, not what Crawlee\'s proxy or a renderer crash makes of it', async () => {
        const { byPath } = await crawl('/odd-responses', { renderJs: true });
        // Through Crawlee's local proxy this was '597 Auth Failed'.
        expect(byPath.get('/proxy-auth')).toMatchObject({ status: 407, statusText: 'Proxy Authentication Required', error: null });
        expect(byPath.get('/reason')).toMatchObject({ status: 419, statusText: 'Page Expired', error: null });
        expect(byPath.get('/no-type')).toMatchObject({ status: 200, title: 'No type', h1: 'Sniffed', error: null });
        // Crashes Chromium's renderer; fetched over HTTP instead.
        expect(byPath.get('/nested')).toMatchObject({ status: 200, title: 'Nested', error: null });
    });

    it('reports a redirect loop as a redirect in browser mode too', async () => {
        const { byPath } = await crawl('/loop', { renderJs: true });
        expect(byPath.get('/loop')).toMatchObject({ status: 302, redirectUrl: `${origin}/loop`, redirectType: 'HTTP Redirect', httpVersion: '1.1', error: null });
    });

    it('reports redirect edge cases in browser mode too', async () => {
        const { byPath, paths } = await crawl('/edge-redirects', { renderJs: true });
        expect(byPath.get('/to-other-host')).toMatchObject({ status: 301, redirectUrl: `http://localhost:${port}/c`, redirectType: 'HTTP Redirect', error: null });
        expect(byPath.get('/no-location')).toMatchObject({ status: 301, redirectUrl: null, indexabilityReason: 'Status 301', title: '', error: null });
        expect(paths).not.toContain('/from-no-location');
        expect(byPath.get('/not-modified')).toMatchObject({ status: 304, indexabilityReason: 'Status 304', error: null });
        expect(byPath.get('/redirect-cookie')).toMatchObject({ status: 302, cookies: 'session' });
        expect(byPath.get('/self-refresh')).toMatchObject({ redirectUrl: null, indexable: true });
        expect(byPath.get('/self-refresh-now')).toMatchObject({ redirectUrl: `${origin}/self-refresh-now`, indexabilityReason: 'Redirected' });
    });

    it('reports the size of the bytes as served, not the browser\'s decoded text', async () => {
        const latin1 = await crawl('/latin1', { renderJs: true, maxDepth: 0 });
        expect(latin1.byPath.get('/latin1')).toMatchObject({ sizeBytes: LATIN1_BODY.length, title: 'Café' });
        const bom = await crawl('/bom', { renderJs: true, maxDepth: 0 });
        expect(bom.byPath.get('/bom')).toMatchObject({ sizeBytes: BOM_BODY.length, title: 'BOM' });
    });

    it('waits after load for timers and fetches, so content and links added a moment later are seen', async () => {
        const { byPath } = await crawl('/delayed', { renderJs: true, maxDepth: 0 });
        expect(byPath.get('/delayed')).toMatchObject({ title: 'Rendered later', internalLinks: 2, uniqueJsOutlinks: 2 });
        const redirect = await crawl('/delayed-redirect', { renderJs: true, maxDepth: 0 });
        expect(redirect.byPath.get('/delayed-redirect')).toMatchObject({ redirectType: 'JavaScript Redirect', redirectUrl: `${origin}/c`, indexabilityReason: 'Redirected' });
    });

    it('does not merge an iframe\'s content into the page', async () => {
        const { byPath } = await crawl('/iframe', { renderJs: true, maxDepth: 0 });
        expect(byPath.get('/iframe')).toMatchObject({ h1: 'Outer', h1Count: 1, internalLinks: 0, wordCount: 1 });
    });

    it('does not run a script robots.txt disallows', async () => {
        const { byPath } = await crawl('/robots-script', { renderJs: true, maxDepth: 0 });
        expect(byPath.get('/robots-script')).toMatchObject({ h1: 'Main', h1Count: 1 });
        expect(requested).not.toContain('/private/add.js');
    });

    it('keeps a noindex from the served HTML that JavaScript removes, as Google does', async () => {
        const { byPath } = await crawl('/noindex-removed', { renderJs: true, maxDepth: 0 });
        expect(byPath.get('/noindex-removed')).toMatchObject({ metaRobots: 'noindex', indexable: false, indexabilityReason: 'noindex (meta)' });
    });

    it('reads XHTML that is not well-formed XML as HTML instead of Chromium\'s error page', async () => {
        const { byPath } = await crawl('/xhtml-bad', { renderJs: true, maxDepth: 0 });
        expect(byPath.get('/xhtml-bad')).toMatchObject({ status: 200, title: 'Bad XHTML', error: null });
    });

    it('does not report history.pushState as a redirect', async () => {
        const { byPath, paths } = await crawl('/push-state', { renderJs: true, maxDepth: 0 });
        expect(byPath.get('/push-state')).toMatchObject({ status: 200, title: 'Push state', redirectUrl: null, redirectType: '', indexable: true });
        expect(paths).toEqual(['/push-state']);
    });

    it('reports a challenge page as blocked in browser mode too', async () => {
        const { byPath, paths } = await crawl('/challenge', { renderJs: true });
        expect(byPath.get('/challenge')).toMatchObject({ status: 200, indexabilityReason: 'Blocked' });
        expect(paths).toEqual(['/challenge']);
    });
});
