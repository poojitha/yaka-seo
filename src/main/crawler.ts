import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { CheerioCrawler, Configuration, PlaywrightCrawler, RequestQueue, type CheerioRoot, type Request } from 'crawlee';
import type { Page, Request as BrowserRequest } from 'playwright';
import type { CrawlAnalysis, CrawlOptions, ExternalCheck, FoundVia, PageLink, PageResult, PostCrawlFields } from '@shared/types';
import { analyseCrawl, minhashSignature, type CrawledPage } from './analysis';
import { carbonRating, co2Milligrams } from './carbon';
import { checkExternalLinks } from './external';
import { contentText, cookieNames, detectBotProtection, discoveredUrls, documentBase, extractSeo, linkDetails, pageLinks, refreshRedirect, resolveUrl } from './extract';
import { loadHtml } from './html';

// Report 4xx/5xx pages as results instead of letting Crawlee treat them as failures and retry.
const HTTP_ERROR_CODES = Array.from({ length: 200 }, (_, i) => 400 + i);

/** `links`: the page's links, for the store; empty for a row without analysed content. */
type OnPage = (result: PageResult, links: PageLink[]) => void;
/**
 * An external link target's check result, with how many of the crawl's external URLs are checked so far. Called
 * once with `check` null when the checks start.
 */
type OnExternal = (check: ExternalCheck | null, checked: number, total: number) => void;

/** What each crawler mode reads from its own response type. */
interface PageResponse {
    status: number | null;
    /** The reason phrase as sent ('Not Found', or a custom one); '' when there is none, as in HTTP/2. */
    statusText: string;
    /** Lower-case names; multiple `Set-Cookie` headers joined with '\n' (Playwright's convention). */
    headers: Record<string, string>;
    /** As reported: '1.1', '2.0', 'h2', 'http/1.1'... */
    httpVersion: string;
    /** The body for the hash: the bytes as received in fast mode; in JS mode, Chromium's decoded text as UTF-8. */
    body: Buffer | null;
    /** Body bytes as received, after decompression and before any charset decoding. */
    size: number | null;
    transferredBytes: number | null;
    totalTransferredBytes: number | null;
    /** Browser mode: the requested URL's own 3xx response, if the browser followed HTTP redirects to get here. */
    redirect: RedirectHop | null;
    /** Browser mode: a navigation away from the loaded page (JavaScript, meta refresh) that was blocked, or null. */
    blockedNavigation: string | null;
    /** Browser mode: the HTML as served, before JavaScript ran. null in fast HTML mode, where nothing runs. */
    served: CheerioRoot | null;
}

/** One HTTP redirect: the status and headers of the 3xx response, and where it pointed. */
interface RedirectHop {
    status: number;
    statusText: string;
    /** Lower-case names. */
    headers: Record<string, string>;
    location: string;
}

/** What the fast HTML mode's got hooks record about a request while it's in flight. */
interface RequestTrace {
    /** Raw (still compressed) body bytes of the response; null if it wasn't compressed. */
    bytes: number | null;
}

/**
 * Browser navigation errors for URLs that answer fine over plain HTTP: a download (PDF, unknown Content-Type), a status
 * Chromium won't display (204, 205, 304 → ERR_ABORTED; 407), a redirect loop, and a page that crashes the renderer
 * (Chromium's layout crashes on a few hundred nested <div>s). JS mode fetches these over HTTP instead, without
 * retrying in the browser.
 */
const HTTP_FALLBACK_ERRORS = /Download is starting|net::ERR_ABORTED|net::ERR_TOO_MANY_REDIRECTS|net::ERR_UNEXPECTED_PROXY_AUTH|Target crashed/;
/**
 * Other network errors the browser reports (after its retry). The URL itself may still have answered, e.g. with a
 * redirect to a host that is unreachable, so it's fetched over HTTP too before being reported as an error.
 */
const NETWORK_ERROR = /net::ERR_/;

/** Start of a body that browsers sniff as HTML when there's no Content-Type (WHATWG MIME sniffing, simplified). */
const HTML_SIGNATURE = /^﻿?\s*<(!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--)[\s>]/i;

/**
 * Content types parsed as a page. Anything else (images, PDFs, JSON…) gets an empty document. Without a
 * Content-Type, the body decides, as in a browser.
 */
const isHtml = (contentType: string | undefined, body: Buffer | null = null) =>
    contentType
        ? /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType)
        : body !== null && HTML_SIGNATURE.test(body.subarray(0, 512).toString('utf8'));

/**
 * The reason phrase as sent, else the standard one. A missing code would otherwise read as proxy-chain's (a Crawlee
 * dependency adds 590–599 to Node's table, e.g. 599 'Upstream Error'), so those fall back to ''.
 */
const statusTextFor = (status: number | null, sent: string | undefined) =>
    sent || (status !== null && !(status >= 590 && status <= 599) && STATUS_CODES[status]) || '';

/**
 * How long JS mode waits after the load event for what the page does next: timers (content shown a moment later,
 * a delayed JavaScript redirect) and fetch/XHR requests (AJAX content and links). Google's renderer waits about as long.
 */
const RENDER_WAIT_MS = 5000;
/** Window property the timer tracking below exposes: how many short timeouts are still pending. */
const PENDING_TIMERS = '__yakaSeoPendingTimers';
/**
 * Runs in every page before its own scripts: counts pending setTimeout() calls that fire within the render wait,
 * so the crawler knows when the page has nothing left to do. Timeouts of RENDER_WAIT_MS or more, and setInterval(),
 * aren't waited for.
 */
const TRACK_TIMERS = `(() => {
    const pending = new Set();
    const set = window.setTimeout;
    const clear = window.clearTimeout;
    window.setTimeout = function (fn, delay, ...args) {
        if (typeof fn !== 'function' || Number(delay) >= ${RENDER_WAIT_MS}) return set.call(this, fn, delay, ...args);
        const id = set.call(this, function () {
            pending.delete(id);
            return fn.apply(this, args);
        }, delay);
        pending.add(id);
        return id;
    };
    window.clearTimeout = function (id) {
        pending.delete(id);
        return clear.call(this, id);
    };
    Object.defineProperty(window, '${PENDING_TIMERS}', { get: () => pending.size });
})();`;
/** Requests the render wait waits for: what a script fetches (AJAX) or loads. */
const AWAITED_RESOURCES = new Set(['fetch', 'xhr', 'script']);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A got response, as fast HTML mode and the JS-mode HTTP fallback receive it. */
interface GotResponseLike {
    /** The final URL, after redirects. */
    url?: string;
    statusCode?: number;
    statusMessage?: string;
    headers: Record<string, string | string[] | undefined>;
    httpVersion: string;
}

/** A got response as a PageResponse. `body` is the body as received; `trace` is what the got hooks recorded for it. */
function gotPageResponse(response: GotResponseLike, body: Buffer, trace: RequestTrace | undefined): PageResponse {
    const headers = Object.fromEntries(
        Object.entries(response.headers).map(([k, v]) => [
            k.toLowerCase(),
            // Set-Cookie values contain commas (Expires=...), so they're joined with '\n' like Playwright does.
            Array.isArray(v) ? v.join(k.toLowerCase() === 'set-cookie' ? '\n' : ',') : (v ?? ''),
        ]),
    );
    // Uncompressed responses aren't counted: the body as received is the body.
    const transferred = trace?.bytes ?? body.length;
    return {
        status: response.statusCode ?? null,
        statusText: response.statusMessage ?? '',
        headers,
        httpVersion: response.httpVersion,
        body,
        size: body.length,
        transferredBytes: transferred,
        // Only the requested URL is fetched, none of its resources.
        totalTransferredBytes: transferred,
        redirect: null,
        blockedNavigation: null,
        served: null,
    };
}

/** Rows are sent before the crawl ends, when the post-crawl fields aren't known yet. */
const NOT_ANALYSED: PostCrawlFields = {
    inlinks: null,
    uniqueInlinks: null,
    uniqueJsInlinks: null,
    percentOfTotal: null,
    linkScore: null,
    closestNearDuplicate: '',
    closestNearDuplicateSimilarity: null,
    nearDuplicates: null,
    brokenExternalOutlinks: null,
};

const HTTP_VERSIONS: Record<string, string> = { 'http/1.0': '1.0', 'http/1.1': '1.1', h2: '2', '2.0': '2', h3: '3' };

/**
 * A request for `url` (absolute, without #fragment). The URL itself is the unique key: Crawlee's default key drops a
 * trailing slash and `utm_` parameters and sorts the query, which would merge `/x/` with `/x`, or a redirect to
 * `?utm_source=…` with its target, although they're different URLs that can answer differently.
 */
const toRequest = (url: string) => ({ url, uniqueKey: url });

/** Fast HTML mode: each response body's chunks as received (decompressed, before charset decoding), by request. */
const rawBodies = new WeakMap<object, Buffer[]>();

/**
 * CheerioCrawler that reads a response with an unknown charset (`charset=utf-6`) as UTF-8 instead of failing it, as
 * browsers ignore a charset label they don't know. It also keeps the body's bytes as received: Crawlee converts other
 * charsets to UTF-8, which changes the size and drops a byte order mark.
 */
class LenientCheerioCrawler extends CheerioCrawler {
    protected override _encodeResponse(...[request, response, encoding]: Parameters<CheerioCrawler['_encodeResponse']>) {
        let encoded: ReturnType<CheerioCrawler['_encodeResponse']>;
        try {
            encoded = super._encodeResponse(request, response, encoding);
        } catch {
            // Thrown before anything is read, only for an encoding neither Node nor iconv-lite knows. No encoding means UTF-8.
            encoded = super._encodeResponse(request, response, undefined as unknown as BufferEncoding);
        }
        // Crawlee starts reading the stream in this same tick, so no chunk is missed. 'data' is also emitted for
        // chunks it reads with read(), so this doesn't take any data from it.
        const chunks: Buffer[] = [];
        rawBodies.set(request, chunks);
        response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
        // For another charset Crawlee returns a re-encoding stream that only copies the status code, headers and URL.
        if (encoded.response !== response) Object.assign(encoded.response, { httpVersion: response.httpVersion, statusMessage: response.statusMessage });
        return encoded;
    }
}

/** PlaywrightCrawler that lets the page's request routing ask robots.txt (Crawlee keeps that lookup protected). */
class RobotsAwarePlaywrightCrawler extends PlaywrightCrawler {
    async allowedByRobots(url: string): Promise<boolean> {
        const robots = await this.getRobotsTxtFileForUrl(url);
        return !robots || robots.isAllowed(url, '*');
    }
}

/** Runs one crawl at a time using either a fast HTML crawler or a headless-browser crawler. */
export class SiteCrawler {
    private crawler: CheerioCrawler | PlaywrightCrawler | null = null;
    private busy = false;
    /** Set by stop()/teardown(); covers the setup window before `this.crawler` exists. */
    private stopRequested = false;
    /** Cancels the external link checks, while they run. */
    private externalChecks: AbortController | null = null;

    get isRunning() {
        return this.busy;
    }

    /**
     * Crawls, reporting each page through `onPage` as it's done, then (with `checkExternalLinks`, unless stopped)
     * checks the external link targets, reporting each through `onExternal`. Resolves when that ends (finished or
     * stopped) with the post-crawl analysis of every reported page.
     */
    async run(options: CrawlOptions, onPage: OnPage, onExternal: OnExternal = () => {}): Promise<CrawlAnalysis> {
        if (this.busy) throw new Error('A crawl is already running');
        // Claimed before the first await; `this.crawler` is only set after setup, so checking it let a second run slip in.
        this.busy = true;
        this.stopRequested = false;
        try {
            return await this.crawl(options, onPage, onExternal);
        } finally {
            this.busy = false;
        }
    }

    private async crawl(options: CrawlOptions, onPage: OnPage, onExternal: OnExternal): Promise<CrawlAnalysis> {
        // Fresh in-memory storage per crawl so a previous crawl's queue doesn't mark URLs as already handled.
        const config = new Configuration({ persistStorage: false, purgeOnStart: true });
        const requestQueue = await RequestQueue.open(`crawl-${Date.now()}`, { config });
        // A Stop that arrived while the queue was opening would otherwise be lost (there was no crawler to stop yet).
        if (this.stopRequested) {
            await requestQueue.drop().catch(() => {});
            return {};
        }

        // Link targets and text fingerprints for the post-crawl analysis. Kept here, not in the rows, so they
        // aren't sent to the renderer.
        const pages: CrawledPage[] = [];
        /**
         * One row per URL. Crawlee doesn't cancel a handler that times out: it retries the request (or calls
         * failedRequestHandler) while the first attempt may still finish and report.
         */
        const reported = new Set<string>();
        const report = (row: PageResult, page: Partial<CrawledPage> = {}, details: PageLink[] = []) => {
            // Max pages caps the rows. Crawlee only counts the URLs it fetches, not the robots.txt-blocked ones listed too.
            if (reported.has(row.url) || reported.size >= options.maxPages) return;
            reported.add(row.url);
            // Filled in here, not by the row builders: a row knows its URL, but only the queue knows how it got there.
            row = { ...row, foundVia: foundVia.get(row.url) ?? '' };
            pages.push({ url: row.url, isHtml200: false, links: [], externalLinks: [], jsLinks: new Set(), signature: null, ...page });
            onPage(row, details);
        };
        /**
         * Depth of the shallowest page linking to each queued URL, for the rows of URLs that are never fetched
         * (blocked by robots.txt): Crawlee's skip callback only says which URL it skipped.
         */
        const linkDepths = new Map<string, number>();
        /**
         * How each queued URL was first found. The first queuing wins, as in the request queue, which ignores a URL
         * it already has.
         */
        const foundVia = new Map<string, FoundVia>();

        /** Fast HTML mode and the JS-mode HTTP fallback: per-request state filled in by got hooks. */
        const traces = new WeakMap<Request, RequestTrace>();
        /** got hooks that fill in a fresh trace for the request. */
        const traceHooks = (request: Request) => {
            const trace: RequestTrace = { bytes: null };
            traces.set(request, trace);
            return { beforeRequest: [countRawBodyBytes(trace)] };
        };

        type AddRequests = (requests: { url: string; uniqueKey: string }[]) => Promise<unknown>;
        /**
         * Queues same-hostname URLs found on `request`'s page, each with how it was found; for a URL found more than
         * one way, the first entry counts. addRequests applies the depth, robots.txt and page limits. Not Crawlee's
         * enqueueLinks: it would key the URLs its own way (see toRequest), and it drops a request whose redirect leaves
         * the hostname before we can report that redirect.
         */
        const queueUrls = async (request: Request, found: { url: string; via: FoundVia }[], addRequests: AddRequests) => {
            const unique = new Map<string, FoundVia>();
            for (const { url, via } of found) if (!unique.has(url)) unique.set(url, via);
            for (const [url, via] of unique) {
                if ((linkDepths.get(url) ?? Infinity) > request.crawlDepth + 1) linkDepths.set(url, request.crawlDepth + 1);
                if (!foundVia.has(url)) foundVia.set(url, via);
            }
            if (unique.size) await addRequests([...unique.keys()].map(toRequest));
        };
        /** Queues a redirect target, if it's on the crawl's hostname. */
        const queueTarget = async (request: Request, target: string, addRequests: AddRequests) => {
            if (new URL(target).hostname === new URL(request.url).hostname) await queueUrls(request, [{ url: target, via: 'Redirect' }], addRequests);
        };

        const shared = {
            requestQueue,
            maxRequestsPerCrawl: options.maxPages,
            maxCrawlDepth: options.maxDepth,
            maxConcurrency: options.concurrency,
            maxRequestRetries: 1,
            useSessionPool: false,
            respectRobotsTxtFile: true,
            // A URL robots.txt disallows is listed, but never fetched.
            onSkippedRequest: ({ url, reason }: { url: string; reason: string }) => {
                if (reason !== 'robotsTxt') return;
                const page = resolveUrl(url, url) ?? url;
                // Crawlee checks robots.txt before the depth limit; a URL past the limit isn't listed either.
                const depth = linkDepths.get(page) ?? 0;
                if (depth <= options.maxDepth) report(blockedResult(page, depth));
            },
            preNavigationHooks: [
                ({ request }: { request: Request }) => {
                    request.userData.startedAt = Date.now();
                },
            ],
            failedRequestHandler: ({ request }: { request: Request }, error: Error) => report(errorResult(request, error.message)),
        };

        const handlePage = async (request: Request, res: PageResponse, $: CheerioRoot, addRequests: AddRequests) => {
            const { status, headers, body } = res;
            // An HTTP redirect is its own row, and only its next hop is queued: the page it leads to is reported as
            // that hop's row. Also covers a 3xx the client didn't follow (300, 305). A 3xx with no usable Location
            // (a 304, or an empty Location) isn't a redirect, just a status.
            const hop =
                res.redirect ??
                (status !== null && status >= 300 && status < 400 && headers['location']
                    ? { status, statusText: res.statusText, headers, location: headers['location'] }
                    : null);
            if (hop) {
                const row = redirectResult(request, hop, HTTP_VERSIONS[res.httpVersion.toLowerCase()] ?? res.httpVersion);
                report(row);
                if (row.redirectUrl) await queueTarget(request, row.redirectUrl, addRequests);
                return;
            }
            const co2Mg = res.totalTransferredBytes === null ? null : co2Milligrams(res.totalTransferredBytes);
            const response = {
                status,
                statusText: statusTextFor(status, res.statusText),
                contentType: headers['content-type'] ?? null,
                httpVersion: HTTP_VERSIONS[res.httpVersion.toLowerCase()] ?? res.httpVersion,
                lastModified: headers['last-modified'] ?? '',
                sizeBytes: res.size,
                transferredBytes: res.transferredBytes,
                totalTransferredBytes: res.totalTransferredBytes,
                co2Mg,
                // Only meaningful when the total includes the page's resources, which needs JS mode.
                carbonRating: co2Mg !== null && options.renderJs ? carbonRating(co2Mg) : '',
                hash: body ? createHash('md5').update(body).digest('hex') : '',
            };
            const blockedBy = detectBotProtection(status, headers, $);
            if (blockedBy) {
                // A block/challenge page says nothing about the real page, and its links aren't the site's.
                report({
                    ...errorResult(request, `Blocked by bot protection (${blockedBy}). Try another User-Agent, or ask the site owner to allowlist the crawler.`),
                    ...response,
                    indexabilityReason: 'Blocked',
                });
                return;
            }
            // Only a 2xx page's content is analysed and its links followed. A 4xx/5xx error page, or a 3xx without a
            // Location, says nothing about the URL's real content: title, meta tags, word count and outlinks stay
            // blank, and only the response itself (status, headers, size) is reported.
            const analysed = status === null || (status >= 200 && status < 300);
            if (!analysed) $ = loadHtml('');
            const served = analysed ? res.served : null;
            const pageUrl = resolveUrl(request.loadedUrl ?? request.url, request.url) ?? request.url;
            const base = baseResult(request);
            const seo = extractSeo($, pageUrl, status, headers, body?.toString('utf8').length, served);
            // Pages that send the browser elsewhere after loading (see refreshRedirect() for what counts).
            const refreshHeader = refreshRedirect(headers['refresh'] ?? '', pageUrl);
            const metaRefresh = refreshRedirect(seo.metaRefresh, pageUrl, documentBase($, pageUrl));
            // A blocked navigation back to the page itself is a reload (a delayed self-refresh), not a redirect.
            const navigation = analysed && res.blockedNavigation ? resolveUrl(res.blockedNavigation, pageUrl) : null;
            const jsRedirect = navigation !== pageUrl ? navigation : null;
            const [redirectType, redirectUrl] = refreshHeader
                ? ['HTTP Refresh Redirect', refreshHeader]
                : metaRefresh
                  ? ['Meta Refresh Redirect', metaRefresh]
                  : jsRedirect
                    ? ['JavaScript Redirect', jsRedirect]
                    : ['', null];
            // extractSeo() already treats a refresh as a redirect; a JavaScript one is only known here.
            if (redirectUrl !== null) Object.assign(seo, { indexable: false, indexabilityReason: 'Redirected' });

            const links = pageLinks($, pageUrl);
            // A link in the rendered page that the served HTML doesn't have was added by JavaScript.
            const servedLinks = served && pageLinks(served, pageUrl);
            const servedTargets = servedLinks && new Set([...servedLinks.internal, ...servedLinks.external]);
            const jsOnly = (targets: string[]) => new Set(servedTargets ? targets.filter((t) => !servedTargets.has(t)) : []);
            const jsInternal = jsOnly(links.internal);
            const jsExternal = jsOnly(links.external);

            report(
                {
                    ...base,
                    redirectUrl,
                    redirectType,
                    ...response,
                    ...seo,
                    uniqueJsOutlinks: jsInternal.size,
                    uniqueExternalJsOutlinks: jsExternal.size,
                    ...NOT_ANALYSED,
                    error: null,
                },
                {
                    isHtml200: status === 200 && /html/i.test(response.contentType ?? ''),
                    links: links.internal,
                    externalLinks: [...new Set(links.external)],
                    jsLinks: jsInternal,
                    // Only indexable pages are checked for near duplicates.
                    signature: seo.indexable ? minhashSignature(contentText($)) : null,
                },
                linkDetails($, pageUrl, new Set([...jsInternal, ...jsExternal])),
            );
            if (analysed) {
                // <a href> links first: a URL that is also a canonical or hreflang target still counts as linked.
                const pageHost = new URL(pageUrl).hostname;
                const other = discoveredUrls($, pageUrl, headers).filter(({ url }) => new URL(url).hostname === pageHost);
                await queueUrls(request, [...links.internal.map((url) => ({ url, via: 'Link' as const })), ...other], addRequests);
            }
            if (redirectUrl) await queueTarget(request, redirectUrl, addRequests);
        };

        const { userAgent } = options;

        type SendRequest = (options: Record<string, unknown>) => Promise<GotResponseLike & { body: unknown }>;
        /**
         * JS mode: reports a URL the browser couldn't show as a page (see HTTP_FALLBACK_ERRORS) by fetching it over
         * plain HTTP, the same way fast HTML mode does: its links and a redirect's target are queued. Redirects aren't
         * followed: a redirect is reported as its own row, and its target fetched as another.
         */
        const fetchOverHttp = async (request: Request, sendRequest: SendRequest, addRequests: AddRequests) => {
            request.userData.startedAt = Date.now();
            const response = await sendRequest({
                responseType: 'buffer',
                throwHttpErrors: false,
                followRedirect: false,
                hooks: traceHooks(request),
                ...(userAgent && { headers: { 'user-agent': userAgent } }),
            });
            const body = Buffer.isBuffer(response.body) ? response.body : Buffer.from(String(response.body ?? ''));
            const pageResponse = gotPageResponse(response, body, traces.get(request));
            const document = isHtml(pageResponse.headers['content-type'], body) ? loadHtml(body.toString('utf8')) : loadHtml('');
            await handlePage(request, pageResponse, document, addRequests);
        };
        if (options.renderJs) {
            /** Every request each page has finished loading, for Total Transferred. */
            const finishedRequests = new WeakMap<Page, BrowserRequest[]>();
            /** Where each page tried to navigate after loading (meta refresh, JavaScript), for its redirect. */
            const blockedNavigations = new WeakMap<Page, string>();
            /** Resolves when a page's navigation away is blocked; see the post-navigation hook. */
            const navigationBlocked = new WeakMap<Page, Promise<void>>();
            /** Fetch/XHR/script requests each page has in flight, for the render wait. */
            const pendingRequests = new WeakMap<Page, Set<BrowserRequest>>();
            /**
             * Each page's document request, as CDP reports it: its body bytes as received (counted after
             * decompression), and the protocol of the first HTTP redirect it followed, if any.
             */
            const documents = new WeakMap<Page, { requestId: string; bytes: number; redirectProtocol: string }>();

            /**
             * After the load event, waits until the page has no short timer pending and no fetch/XHR/script in flight
             * (checked twice, 100 ms apart, since a finished request can start another), at most RENDER_WAIT_MS, or
             * until the page tries to navigate away.
             */
            const settle = async (page: Page, blocked: Promise<void>) => {
                const deadline = Date.now() + RENDER_WAIT_MS;
                const isBlocked = blocked.then(() => true);
                for (let idleChecks = 0; idleChecks < 2 && Date.now() < deadline; ) {
                    const timers = await page.evaluate((key) => (globalThis as unknown as Record<string, number>)[key] ?? 0, PENDING_TIMERS).catch(() => 0);
                    idleChecks = timers === 0 && !pendingRequests.get(page)?.size ? idleChecks + 1 : 0;
                    if (idleChecks === 2) break;
                    if (await Promise.race([sleep(100).then(() => false), isBlocked])) break;
                }
            };

            const crawler: RobotsAwarePlaywrightCrawler = new RobotsAwarePlaywrightCrawler(
                {
                    ...shared,
                    headless: true,
                    // An iframe's content is another document, not part of the page (Crawlee merges it in by default).
                    ignoreIframes: true,
                    // Retrying in the browser would fail the same way; the HTTP fallback below runs instead.
                    errorHandler: ({ request }, error) => {
                        if (HTTP_FALLBACK_ERRORS.test(error.message)) request.noRetry = true;
                    },
                    failedRequestHandler: async ({ request, sendRequest, addRequests }, error) => {
                        if (!HTTP_FALLBACK_ERRORS.test(error.message) && !NETWORK_ERROR.test(error.message)) return report(errorResult(request, error.message));
                        await fetchOverHttp(request, sendRequest as unknown as SendRequest, addRequests).catch((e: Error) =>
                            report(errorResult(request, e.message)),
                        );
                    },
                    // Crawlee's fingerprints override the User-Agent, so they're only used for the browser ('') setting.
                    ...(userAgent && { browserPoolOptions: { useFingerprints: false } }),
                    launchContext: {
                        ...(userAgent && { userAgent }),
                        // Crawlee otherwise sends all browser traffic through a local proxy-chain server, which
                        // rewrites what the site answered: a 407 becomes '597 Auth Failed', a dropped connection
                        // '595 Connection Reset'. Bypassing it for every host (Crawlee merges this over its own proxy
                        // setting) makes the browser connect directly and see the real response.
                        // No `server`: Crawlee's is kept, since Playwright needs one to apply the bypass list. 'localhost'
                        // is listed because otherwise Playwright appends '<-loopback>', which proxies local sites anyway.
                        launchOptions: { proxy: { bypass: 'localhost,*' } as { server: string; bypass: string } },
                    },
                    preNavigationHooks: [
                        ...shared.preNavigationHooks,
                        async ({ page, request }, gotoOptions) => {
                            // goto() returns at commit; the post-navigation hook then waits for load (see there).
                            if (gotoOptions) gotoOptions.waitUntil = 'commit';
                            let onBlocked!: () => void;
                            navigationBlocked.set(page, new Promise<void>((resolve) => (onBlocked = resolve)));
                            const finished: BrowserRequest[] = [];
                            page.on('requestfinished', (r) => finished.push(r));
                            finishedRequests.set(page, finished);
                            const pending = new Set<BrowserRequest>();
                            pendingRequests.set(page, pending);
                            page.on('request', (r) => AWAITED_RESOURCES.has(r.resourceType()) && pending.add(r));
                            page.on('requestfinished', (r) => pending.delete(r));
                            page.on('requestfailed', (r) => pending.delete(r));
                            await page.addInitScript(TRACK_TIMERS);
                            // Pages share a browser cache, so CSS/JS fetched by an earlier page would count as 0 bytes.
                            // Total Transferred should be what a first-time visitor downloads.
                            // Chromium only applies setCacheDisabled while the session has the Network domain enabled.
                            const cdp = await page.context().newCDPSession(page);
                            await cdp.send('Network.enable').catch(() => {});
                            await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
                            // Playwright's response body is Chromium's decoded text re-encoded as UTF-8, so its length
                            // isn't the size served (Latin-1 grows, a byte order mark is dropped). CDP reports the bytes
                            // received; the first document request is the navigation (redirects keep its id).
                            const document = { requestId: '', bytes: 0, redirectProtocol: '' };
                            documents.set(page, document);
                            cdp.on('Network.requestWillBeSent', (e) => {
                                if (!document.requestId && e.type === 'Document') document.requestId = e.requestId;
                                // Each redirect hop is announced with the 3xx response it came from.
                                if (e.requestId === document.requestId && e.redirectResponse && !document.redirectProtocol) {
                                    document.redirectProtocol = e.redirectResponse.protocol ?? '';
                                }
                            });
                            cdp.on('Network.dataReceived', (e) => {
                                if (e.requestId === document.requestId) document.bytes += e.dataLength;
                            });
                            // Keep the page on the URL being crawled. A meta refresh or JavaScript redirect would
                            // otherwise replace it mid-extraction ("Execution context was destroyed"). The attempt is
                            // recorded as the page's redirect instead, and its target crawled separately.
                            // HTTP redirect hops (redirectedFrom set) are part of the first navigation and pass.
                            let navigated = false;
                            const origin = new URL(request.url).origin;
                            await page.route('**/*', async (route) => {
                                const req = route.request();
                                if (req.isNavigationRequest() && req.frame() === page.mainFrame() && !req.redirectedFrom()) {
                                    if (navigated) {
                                        if (!blockedNavigations.has(page)) blockedNavigations.set(page, req.url());
                                        onBlocked();
                                        // 'aborted', not the default 'failed': a failed navigation loads Chromium's
                                        // error page (replacing ours anyway), a cancelled one leaves the page as is.
                                        return route.abort('aborted');
                                    }
                                    navigated = true;
                                } else if (!req.isNavigationRequest() && new URL(req.url()).origin === origin && !(await crawler.allowedByRobots(req.url()))) {
                                    // Search engines don't fetch a script, stylesheet or image robots.txt disallows, so
                                    // whatever it would add to the page isn't seen. (Other hosts' robots.txt isn't checked.)
                                    return route.abort('blockedbyclient');
                                }
                                return route.continue();
                            });
                        },
                    ],
                    postNavigationHooks: [
                        async ({ page }) => {
                            // Normally this is the load event, as goto() would wait for. But a script that
                            // navigates while the page is still loading (inline location.replace()) stops the
                            // parser: once that navigation is blocked, load never fires, so stop waiting then.
                            const blocked = navigationBlocked.get(page)!;
                            const loaded = await Promise.race([page.waitForLoadState('load').then(() => true), blocked.then(() => false)]);
                            if (loaded) await settle(page, blocked);
                        },
                    ],
                    async requestHandler({ request, response, page, parseWithCheerio, addRequests, sendRequest }) {
                        const redirect = response ? await firstRedirect(response.request()) : null;
                        // Chromium upgrades http:// to https:// by itself for a host that sent HSTS earlier in the
                        // crawl: a "307 Internal Redirect" the server never sent. What the server really answers for
                        // the http:// URL (often a 200 page) is fetched over plain HTTP.
                        if (redirect?.headers['non-authoritative-reason']) {
                            return fetchOverHttp(request, sendRequest as unknown as SendRequest, addRequests);
                        }
                        const contentType = response?.headers()['content-type'];
                        // Chromium's media player streams audio and video, so their body and sizes never resolve and
                        // the handler would time out.
                        if (/^\s*(video|audio)\//i.test(contentType ?? '')) {
                            return fetchOverHttp(request, sendRequest as unknown as SendRequest, addRequests);
                        }
                        // An image or text file is shown in a page Chromium generates (an image's is titled
                        // "name.png (120×38)"), which isn't the site's content: like fast mode, it gets an empty document.
                        // Without a Content-Type, Chromium sniffs the body and renders HTML as a page.
                        const html = !response || !contentType || isHtml(contentType);
                        const body = (await response?.body().catch(() => null)) ?? null;
                        let $ = html ? await parseWithCheerio() : loadHtml('');
                        // XHTML that isn't well-formed XML gets Chromium's parse error page instead of a DOM; read it
                        // as HTML, as fast mode and search engines do.
                        if (body && $('parsererror').length && /xml/i.test(contentType ?? '')) $ = loadHtml(body.toString('utf8'));
                        // Playwright's Response doesn't expose the protocol; Navigation Timing does ('h2', 'http/1.1').
                        const httpVersion = await page
                            .evaluate(() => (performance.getEntriesByType('navigation')[0] as { nextHopProtocol?: string } | undefined)?.nextHopProtocol ?? '')
                            .catch(() => '');
                        const bodySize = (r: BrowserRequest) =>
                            r
                                .sizes()
                                // Negative for a cached response (Playwright subtracts header size from 0 bytes on the wire).
                                .then((s) => Math.max(0, s.responseBodySize))
                                .catch(() => 0);
                        // Resources still loading when the handler runs (after the render wait) aren't counted.
                        const resourceSizes = await Promise.all((finishedRequests.get(page) ?? []).map(bodySize));
                        const pageResponse: PageResponse = {
                            status: response?.status() ?? null,
                            statusText: response?.statusText() ?? '',
                            // allHeaders(), not headers(): the latter omits Set-Cookie.
                            headers: (await response?.allHeaders().catch(() => null)) ?? response?.headers() ?? {},
                            // A redirect row reports its own response's protocol, not that of the page it led to
                            // (often on another host).
                            httpVersion: (redirect && documents.get(page)?.redirectProtocol) || httpVersion,
                            body,
                            size: documents.get(page)?.bytes || (body?.length ?? null),
                            transferredBytes: response ? await bodySize(response.request()) : null,
                            totalTransferredBytes: resourceSizes.reduce((a, b) => a + b, 0),
                            redirect,
                            blockedNavigation: blockedNavigations.get(page) ?? null,
                            served: body && html ? loadHtml(body.toString('utf8')) : null,
                        };
                        await handlePage(request, pageResponse, $, addRequests);
                    },
                },
                config,
            );
            this.crawler = crawler;
        } else {
            this.crawler = new LenientCheerioCrawler(
                {
                    ...shared,
                    ignoreHttpErrorStatusCodes: HTTP_ERROR_CODES,
                    // Every linked URL is reported, whatever it serves (images, PDFs, a 204 with no body). By
                    // default Crawlee fails anything that isn't HTML, XML or JSON.
                    additionalMimeTypes: ['*/*'],
                    preNavigationHooks: [
                        ...shared.preNavigationHooks,
                        ({ request }, gotOptions) => {
                            if (userAgent) gotOptions.headers = { ...gotOptions.headers, 'user-agent': userAgent };
                            // Each redirect is reported as its own row and its target queued as another request, so
                            // the 3xx itself is the response (a redirect loop or one to another host then just works).
                            gotOptions.followRedirect = false;
                            const hooks = traceHooks(request);
                            gotOptions.hooks = {
                                ...gotOptions.hooks,
                                beforeRequest: [...(gotOptions.hooks?.beforeRequest ?? []), ...(hooks.beforeRequest as never[])],
                            };
                        },
                    ],
                    async requestHandler({ request, response, body, contentType, $, addRequests }) {
                        // Crawlee has decoded the body (other charsets to UTF-8); size and hash use the bytes as received.
                        const text = typeof body === 'string' ? body : body.toString('utf8');
                        const received = rawBodies.get(request);
                        const bytes = received ? Buffer.concat(received) : Buffer.from(body);
                        const pageResponse = gotPageResponse(response, bytes, traces.get(request));
                        // Crawlee parses HTML with htmlparser2, which doesn't build the tree a browser does: no implied
                        // <body> around bare text, and a body-only element (<div>, <p>…) inside <head> doesn't end the head. Pages
                        // are re-parsed with Cheerio's HTML5 parser so fields match what search engines see.
                        // Crawlee only parses HTML and XML; anything else gets an empty document, so its row still
                        // carries the header-based fields (X-Robots-Tag, Link canonical). ($ is typed as always set, but isn't.)
                        // Without a Content-Type, the body is sniffed as a browser would.
                        const parsed = !$ ? null : contentType.type.includes('xml') ? $ : loadHtml(text);
                        const sniffed = !response.headers['content-type'] && isHtml(undefined, bytes);
                        const document = parsed ?? loadHtml(sniffed ? text : '');
                        await handlePage(request, pageResponse, document, addRequests);
                    },
                },
                config,
            );
        }

        try {
            const start = resolveUrl(options.startUrl, options.startUrl) ?? options.startUrl;
            foundVia.set(start, 'Start URL');
            await this.crawler.run([toRequest(start)]);
        } finally {
            this.crawler = null;
            await requestQueue.drop().catch(() => {});
        }
        const broken = options.checkExternalLinks && !this.stopRequested ? await this.checkExternal(pages, options, onExternal) : null;
        return analyseCrawl(pages, broken);
    }

    /** Checks every external link target once; resolves with the broken ones (those checked, if stopped). */
    private async checkExternal(pages: CrawledPage[], options: CrawlOptions, onExternal: OnExternal): Promise<Set<string>> {
        const urls = [...new Set(pages.flatMap((p) => p.externalLinks))];
        const broken = new Set<string>();
        const abort = new AbortController();
        this.externalChecks = abort;
        let checked = 0;
        onExternal(null, 0, urls.length);
        try {
            await checkExternalLinks(urls, {
                concurrency: options.concurrency,
                userAgent: options.userAgent,
                signal: abort.signal,
                onCheck: (check) => {
                    if (check.error !== null || (check.status ?? 0) >= 400) broken.add(check.url);
                    onExternal(check, ++checked, urls.length);
                },
            });
        } finally {
            this.externalChecks = null;
        }
        return broken;
    }

    /** Graceful stop: in-flight requests finish, nothing new is started. */
    stop() {
        if (!this.busy) return;
        this.stopRequested = true;
        this.crawler?.stop('Stopped by user');
        // Checks in flight are cancelled too: each can take up to 15 s, and their pages are all crawled already.
        this.externalChecks?.abort();
    }

    /** Immediate shutdown, used when the app quits. */
    async teardown() {
        if (!this.busy) return;
        this.stopRequested = true;
        this.externalChecks?.abort();
        // stop() too, in case the crawler is still starting up and has no pool for teardown() to abort yet.
        this.crawler?.stop('App closing');
        await this.crawler?.teardown();
    }
}

/** What a row needs from its request; a URL that is never fetched has no Request. */
type RequestLike = Pick<Request, 'url' | 'crawlDepth' | 'userData'>;

function baseResult(request: RequestLike) {
    const startedAt = request.userData.startedAt as number | undefined;
    // A #fragment is never sent to the server, so the page is the same URL without it.
    const url = new URL(request.url);
    url.hash = '';
    return {
        url: url.href,
        urlEncoded: url.href,
        depth: request.crawlDepth,
        // Set by report(), which knows how the URL was queued.
        foundVia: '' as const,
        // Directories only: '/a/b/' is 2, '/a/b' is 1 ('b' is the page).
        folderDepth: url.pathname.split('/').slice(1, -1).filter(Boolean).length,
        responseTimeMs: startedAt ? Date.now() - startedAt : null,
        crawlTimestamp: new Date().toISOString(),
    };
}

/** The row for a URL that answered with an HTTP redirect: status, headers and where it points, no page content. */
function redirectResult(request: Request, hop: RedirectHop, httpVersion = ''): PageResult {
    return {
        ...errorResult(request, ''),
        redirectUrl: resolveUrl(hop.location, request.url),
        redirectType: 'HTTP Redirect',
        status: hop.status,
        statusText: statusTextFor(hop.status, hop.statusText),
        contentType: hop.headers['content-type'] ?? null,
        httpVersion,
        lastModified: hop.headers['last-modified'] ?? '',
        // A redirect often sets a session or tracking cookie before sending the visitor on.
        cookies: cookieNames(hop.headers['set-cookie'] ?? ''),
        indexabilityReason: 'Redirected',
        error: null,
    };
}

/** Browser mode: the first request's 3xx response, if the navigation followed HTTP redirects to `final`. */
async function firstRedirect(final: BrowserRequest): Promise<RedirectHop | null> {
    let first = final;
    while (first.redirectedFrom()) first = first.redirectedFrom()!;
    if (first === final) return null;
    const response = await first.response().catch(() => null);
    if (!response) return null;
    return {
        status: response.status(),
        statusText: response.statusText(),
        headers: (await response.allHeaders().catch(() => null)) ?? response.headers(),
        location: first.redirectedTo()?.url() ?? response.headers()['location'] ?? '',
    };
}

type RequestFunction = (...args: unknown[]) => unknown;
type ClientRequestLike = NodeJS.EventEmitter & { res?: NodeJS.EventEmitter | null };

/**
 * got `beforeRequest` hook that counts a response's body bytes as received, before decompression (fast HTML mode).
 * got-scraping swaps a compressed response for a decompressing stream before got sees it, so got's own byte counts
 * are of decompressed data. The raw response is still reachable as the ClientRequest's `res`, and it's already
 * flowing (piped into the decompressor), so listening to its data changes nothing. Uncompressed responses are left
 * alone: got reads those in paused mode, and a data listener would take the data from it.
 * Runs after got-scraping's own hooks, so it wraps the request function that is actually used (HTTP/1.1 or HTTP/2).
 */
function countRawBodyBytes(counter: RequestTrace) {
    return (options: { request?: RequestFunction; getRequestFunction(): RequestFunction | undefined }) => {
        const original = options.getRequestFunction();
        if (!original) return;
        const watch = (req: ClientRequestLike) => {
            req.on('response', (response: unknown) => {
                const raw = req.res;
                counter.bytes = null;
                if (!raw || raw === response) return;
                counter.bytes = 0;
                raw.on('data', (chunk: Buffer) => {
                    counter.bytes! += chunk.length;
                });
            });
            return req;
        };
        // The HTTP/2 request function returns a promise of the request.
        options.request = (...args) => {
            const req = original(...args);
            return req instanceof Promise ? req.then(watch) : watch(req as ClientRequestLike);
        };
    };
}

/** The row for a URL robots.txt disallows: listed, non-indexable, never requested. */
function blockedResult(url: string, depth: number): PageResult {
    return {
        ...errorResult({ url, crawlDepth: depth, userData: {} }, ''),
        statusText: 'Blocked by robots.txt',
        indexabilityReason: 'Blocked by robots.txt',
        error: null,
    };
}

function errorResult(request: RequestLike, message: string): PageResult {
    return {
        ...baseResult(request),
        redirectUrl: null,
        redirectType: '',
        status: null,
        statusText: '',
        contentType: null,
        httpVersion: '',
        lastModified: '',
        cookies: '',
        sizeBytes: null,
        transferredBytes: null,
        totalTransferredBytes: null,
        co2Mg: null,
        carbonRating: '',
        hash: '',
        title: '',
        titleLength: 0,
        titlePixelWidth: 0,
        metaDescription: '',
        metaDescriptionLength: 0,
        metaDescriptionPixelWidth: 0,
        metaKeywords: '',
        metaKeywordsLength: 0,
        h1: '',
        h1Length: 0,
        h1Second: '',
        h1SecondLength: 0,
        h1Count: 0,
        h2: '',
        h2Length: 0,
        h2Count: 0,
        canonical: '',
        metaRobots: '',
        metaRobots2: '',
        xRobotsTag: '',
        metaRefresh: '',
        relNext: '',
        relPrev: '',
        httpRelNext: '',
        httpRelPrev: '',
        amphtml: '',
        mobileAlternate: '',
        language: '',
        indexable: false,
        indexabilityReason: 'Error',
        wordCount: 0,
        sentenceCount: 0,
        avgWordsPerSentence: null,
        fleschReadingEase: null,
        readability: '',
        textRatio: 0,
        internalLinks: 0,
        uniqueInternalLinks: 0,
        externalLinks: 0,
        uniqueExternalLinks: 0,
        uniqueJsOutlinks: 0,
        uniqueExternalJsOutlinks: 0,
        emptyAnchorLinks: 0,
        genericAnchorLinks: 0,
        imagesMissingAlt: 0,
        ...NOT_ANALYSED,
        error: message.split('\n')[0],
    };
}
