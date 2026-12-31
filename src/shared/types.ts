export interface CrawlOptions {
    startUrl: string;
    maxPages: number;
    maxDepth: number;
    concurrency: number;
    /** Use headless Chromium (Playwright) to render JavaScript before extracting. */
    renderJs: boolean;
    /** User-Agent header to send. '' means a generated real-browser (Chrome) fingerprint. */
    userAgent: string;
    /** After the crawl, request every external link target once to find broken ones (see ExternalCheck). */
    checkExternalLinks: boolean;
}

export interface PageResult {
    url: string;
    /** Percent-encoded form of `url`. */
    urlEncoded: string;
    /**
     * Where this URL redirects to (the next hop, not the end of a chain), or null. Each hop is crawled as its own
     * row.
     */
    redirectUrl: string | null;
    /** 'HTTP Redirect', 'HTTP Refresh Redirect', 'Meta Refresh Redirect' or 'JavaScript Redirect' when `redirectUrl` is set, else ''. */
    redirectType: string;
    status: number | null;
    /** Reason phrase the server sent for `status` (custom ones included), else the standard one, e.g. 'Not Found'. */
    statusText: string;
    contentType: string | null;
    /** HTTP protocol version: '1.1', '2' or '3'. */
    httpVersion: string;
    /** `Last-Modified` response header. */
    lastModified: string;
    /** Names of the cookies set by `Set-Cookie` response headers, comma-separated. */
    cookies: string;
    depth: number;
    /** How the crawler first found this URL; '' only for a row whose discovery wasn't recorded. */
    foundVia: FoundVia | '';
    /** Directories in the path: '/' and '/page' are 0, '/blog/post' is 1, '/blog/post/' is 2. */
    folderDepth: number;
    responseTimeMs: number | null;
    /** ISO 8601 time the page was processed. */
    crawlTimestamp: string;
    /** Uncompressed size of the response body. */
    sizeBytes: number | null;
    /** Response body bytes as sent over the network (compressed, if the server compressed it; headers excluded). */
    transferredBytes: number | null;
    /**
     * In JS mode, `transferredBytes` summed over the page and every resource it loaded (CSS, JS, images, fonts...),
     * measured with the browser cache off. In fast HTML mode only the HTML is fetched, so this equals `transferredBytes`.
     */
    totalTransferredBytes: number | null;
    /** Estimated CO2e per page view from `totalTransferredBytes` (Sustainable Web Design Model v4). */
    co2Mg: number | null;
    /**
     * A+ to F from `co2Mg`. JS mode only: in fast HTML mode the total covers just the HTML, so nearly every page
     * would rate A+.
     */
    carbonRating: string;
    /** MD5 of the response body; equal hashes mean exact duplicate pages. */
    hash: string;
    title: string;
    titleLength: number;
    /** Width in Google's desktop results (Arial 20 px); titles over about 561 px get cut off. */
    titlePixelWidth: number;
    metaDescription: string;
    metaDescriptionLength: number;
    /** Width in Google's desktop results (Arial 14 px); descriptions over about 985 px get cut off. */
    metaDescriptionPixelWidth: number;
    metaKeywords: string;
    metaKeywordsLength: number;
    h1: string;
    h1Length: number;
    /** Text of the second H1, if there is one. */
    h1Second: string;
    h1SecondLength: number;
    h1Count: number;
    /** Text of the first H2. */
    h2: string;
    h2Length: number;
    h2Count: number;
    canonical: string;
    /** First and second `<meta name="robots">` or `<meta name="googlebot">` tags; indexability considers both. */
    metaRobots: string;
    metaRobots2: string;
    /** `X-Robots-Tag` response header. */
    xRobotsTag: string;
    /** `content` of `<meta http-equiv="refresh">`, e.g. '0; url=/new'. */
    metaRefresh: string;
    /** Absolute URLs from `<link rel="next|prev">` and the HTTP `Link` header. */
    relNext: string;
    relPrev: string;
    httpRelNext: string;
    httpRelPrev: string;
    /** Absolute URL of `<link rel="amphtml">`. */
    amphtml: string;
    /** Absolute URL of `<link rel="alternate" media="...">` (separate mobile site). */
    mobileAlternate: string;
    /** `<html lang>` attribute. */
    language: string;
    indexable: boolean;
    indexabilityReason: string;
    wordCount: number;
    sentenceCount: number;
    /** null when the page has no text. */
    avgWordsPerSentence: number | null;
    /** Flesch reading ease (English formula): higher is easier; 60-70 is plain English. null when the page has no text. */
    fleschReadingEase: number | null;
    /** Band for `fleschReadingEase`, e.g. 'Normal' or 'Fairly Hard'. */
    readability: string;
    /** Visible text characters as a percentage of the HTML's characters. */
    textRatio: number;
    internalLinks: number;
    uniqueInternalLinks: number;
    externalLinks: number;
    uniqueExternalLinks: number;
    /** Distinct internal/external link targets that only exist after JavaScript runs. Always 0 in fast HTML mode. */
    uniqueJsOutlinks: number;
    uniqueExternalJsOutlinks: number;
    /** Links with no anchor text: no visible text and no image alt text. */
    emptyAnchorLinks: number;
    /** Links whose anchor text says nothing about the target ('click here', 'read more'); see anchorKind(). */
    genericAnchorLinks: number;
    imagesMissingAlt: number;

    // Post-crawl fields: null until the crawl ends and main sends the analysis (see CrawlAnalysis).
    /** Internal links to this page from other crawled pages (repeats on the same page count). */
    inlinks: number | null;
    /** Distinct crawled pages linking here. */
    uniqueInlinks: number | null;
    /** Distinct pages whose link here only exists after JavaScript runs. */
    uniqueJsInlinks: number | null;
    /** `uniqueInlinks` as a percentage of the crawl's 200 HTML pages. */
    percentOfTotal: number | null;
    /** 0-100, PageRank over the internal link graph on a log scale; the best-linked page is 100. */
    linkScore: number | null;
    /** URL of the most similar near-duplicate page (at least 90% similar text), or ''. */
    closestNearDuplicate: string;
    /** Similarity to `closestNearDuplicate` in percent, or null if there is none. */
    closestNearDuplicateSimilarity: number | null;
    /** Pages at least 90% similar to this one. null if the page isn't checked (non-indexable, or under 5 words). */
    nearDuplicates: number | null;
    /**
     * Distinct external URLs linked from this page that answered 4xx/5xx or failed when checked. null if external
     * links weren't checked.
     */
    brokenExternalOutlinks: number | null;

    error: string | null;
}

/**
 * Where the crawler first found a URL: the start URL, an `<a href>`, a redirect (HTTP, Refresh header, meta refresh
 * or JavaScript), or a URL the page points crawlers at in another way: a canonical, hreflang, rel next/prev
 * (pagination), amphtml or mobile alternate (in `<head>` or the HTTP `Link` header), another `<link>` in `<head>`,
 * an image map `<area>` or an `<iframe>`.
 */
export type FoundVia =
    | 'Start URL'
    | 'Link'
    | 'Redirect'
    | 'Canonical'
    | 'Hreflang'
    | 'Pagination'
    | 'AMP'
    | 'Mobile alternate'
    | 'Link element'
    | 'Image map'
    | 'Iframe';

/** The fields filled in after the crawl, once the whole link graph and all page texts are known. */
export type PostCrawlFields = Pick<
    PageResult,
    | 'inlinks'
    | 'uniqueInlinks'
    | 'uniqueJsInlinks'
    | 'percentOfTotal'
    | 'linkScore'
    | 'closestNearDuplicate'
    | 'closestNearDuplicateSimilarity'
    | 'nearDuplicates'
    | 'brokenExternalOutlinks'
>;

/** Post-crawl fields for every crawled page, keyed by `PageResult.url`. */
export type CrawlAnalysis = Record<string, PostCrawlFields>;

/** One `<a href>` on a page, as the crawler found it. */
export interface PageLink {
    /** Absolute URL without #fragment. */
    target: string;
    /** Same hostname as the page. */
    internal: boolean;
    /** Visible link text, or the alt text of its image if it has none. '' if neither. */
    anchor: string;
    element: 'a';
    /** The `rel` attribute, lower-cased, e.g. 'nofollow sponsored'. */
    rel: string;
    /** The part of the href after '#', or ''. */
    fragment: string;
    /** The target only appears on the page after JavaScript runs. Always false in fast HTML mode. */
    jsOnly: boolean;
}

/** 'in': links to a page from other pages; 'out': links on the page. */
export type LinkDirection = 'in' | 'out';

/** A stored link, with what the crawl found at its target. */
export interface LinkRow {
    source: string;
    target: string;
    anchor: string;
    element: string;
    rel: string;
    fragment: string;
    jsOnly: boolean;
    /** false for an external URL, or one past the crawl's limits: nothing is known about it. */
    targetCrawled: boolean;
    /** An external target whose check after the crawl has finished: the status fields are what it answered. */
    targetChecked: boolean;
    targetStatus: number | null;
    targetStatusText: string;
    targetError: string | null;
}

export interface LinkList {
    /** All matching links; `rows` holds the first of them. */
    total: number;
    rows: LinkRow[];
}

/** '' for a descriptive anchor text, 'empty' for none, 'generic' for one like 'click here'. */
export type AnchorKind = '' | 'empty' | 'generic';

/** What an external link target answered when it was checked after the crawl. */
export interface ExternalCheck {
    url: string;
    /** null if the request failed, or robots.txt disallows the URL (it isn't requested). */
    status: number | null;
    /** Reason phrase, or 'Blocked by robots.txt'. */
    statusText: string;
    error: string | null;
    /** The `Location` of a 3xx, absolute. Redirects aren't followed, as for internal URLs. */
    redirectUrl: string | null;
    responseTimeMs: number | null;
}

/** Choices for listing anchor texts and external URLs. */
export type AnchorFilter = 'all' | 'empty' | 'generic';
export type ExternalFilter = 'all' | 'ok' | 'redirect' | 'broken' | 'blocked' | 'unchecked';

export interface ListQuery<F extends string> {
    filter: F;
    /** Case-insensitive substring of the anchor text or URL; '' for all. */
    search: string;
    limit: number;
}

/** One anchor text, across every link that uses it. */
export interface AnchorRow {
    anchor: string;
    kind: AnchorKind;
    links: number;
    /** Distinct pages the links are on. */
    pages: number;
    /** Distinct URLs they point to. */
    targets: number;
}

/** One external URL with what it answered (null fields: not checked) and how often it's linked. */
export interface ExternalRow extends Omit<ExternalCheck, 'url'> {
    url: string;
    /** false until the check of this URL has finished; then the other fields are what it answered. */
    checked: boolean;
    links: number;
    pages: number;
}

export interface ListResult<F extends string, R> {
    /** Rows matching the query; `rows` holds the first `limit` of them. */
    total: number;
    rows: R[];
    /** Rows per filter, the search applied, for the filter menu. */
    counts: Record<F, number>;
}

/** A row of the broken-link export: a link whose target answered 4xx/5xx or failed. Its keys are the CSV's header. */
export interface BrokenLink {
    brokenUrl: string;
    /** 'Internal' (crawled) or 'External' (checked after the crawl). */
    type: 'Internal' | 'External';
    status: number | null;
    statusText: string;
    error: string | null;
    /** The page the link is on. */
    source: string;
    anchor: string;
    rel: string;
    jsOnly: boolean;
}

/** 'stopping' and 'stopped' are sent by main after a Stop request; 'finished' means the crawl ran to completion. */
export type CrawlStatus = 'idle' | 'running' | 'stopping' | 'stopped' | 'finished' | 'error';

export interface CrawlProgress {
    status: CrawlStatus;
    crawled: number;
    message?: string;
    /** Set while external links are being checked, after the pages are crawled. */
    external?: { checked: number; total: number };
}

/** IPC channel names, shared by main and preload so the two sides can't drift apart. */
export const IPC = {
    startCrawl: 'crawl:start',
    stopCrawl: 'crawl:stop',
    getLinks: 'crawl:links',
    getAnchorLinks: 'crawl:anchor-links',
    getAnchors: 'crawl:anchors',
    getExternalLinks: 'crawl:external-links',
    exportCsv: 'export:csv',
    exportBrokenLinks: 'export:broken-links',
    results: 'crawl:results',
    progress: 'crawl:progress',
    analysis: 'crawl:analysis',
} as const;

/** API exposed to the renderer by the preload script as `window.api`. */
export interface ScreamingApi {
    startCrawl(options: CrawlOptions): Promise<void>;
    stopCrawl(): Promise<void>;
    /** The first `limit` links to or from a page of the current crawl; works while it's running too. */
    getLinks(url: string, direction: LinkDirection, limit: number): Promise<LinkList>;
    /** The first `limit` links of the current crawl with exactly this anchor text. */
    getAnchorLinks(anchor: string, limit: number): Promise<LinkList>;
    /** Anchor texts of the current crawl, the most used first. */
    getAnchors(query: ListQuery<AnchorFilter>): Promise<ListResult<AnchorFilter, AnchorRow>>;
    /** External URLs linked in the current crawl, the most linked first, with their check results. */
    getExternalLinks(query: ListQuery<ExternalFilter>): Promise<ListResult<ExternalFilter, ExternalRow>>;
    exportCsv(rows: PageResult[]): Promise<string | null>;
    /** Saves every broken link with the page it's on; resolves with the file's path, or null if cancelled. */
    exportBrokenLinks(): Promise<string | null>;
    onResults(cb: (rows: PageResult[]) => void): () => void;
    onProgress(cb: (progress: CrawlProgress) => void): () => void;
    /** Sent once when a crawl ends (finished or stopped), after the last results and before the final progress. */
    onAnalysis(cb: (analysis: CrawlAnalysis) => void): () => void;
}
