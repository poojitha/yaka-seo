import type { CheerioRoot } from 'crawlee';
import type { AnchorKind, FoundVia, PageLink, PageResult, PostCrawlFields } from '@shared/types';
import { DESCRIPTION_FONT_PX, pixelWidth, TITLE_FONT_PX } from './pixel-width';

/** Fields that don't come from the HTML and headers; the crawler fills these in. */
type ResponseFields =
    | 'url'
    | 'urlEncoded'
    | 'redirectUrl'
    | 'redirectType'
    | 'status'
    | 'statusText'
    | 'contentType'
    | 'httpVersion'
    | 'lastModified'
    | 'depth'
    | 'foundVia'
    | 'folderDepth'
    | 'responseTimeMs'
    | 'crawlTimestamp'
    | 'sizeBytes'
    | 'transferredBytes'
    | 'totalTransferredBytes'
    | 'co2Mg'
    | 'carbonRating'
    | 'hash'
    | 'uniqueJsOutlinks'
    | 'uniqueExternalJsOutlinks'
    | keyof PostCrawlFields
    | 'error';
type SeoFields = Omit<PageResult, ResponseFields>;

const clean = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
/** Collapses ASCII whitespace only, as browsers do for `document.title`: a non-breaking space is kept. */
const collapse = (s: string | undefined) => (s ?? '').replace(/[ \t\n\r\f]+/g, ' ').trim();
const MAX_ANCHOR_LENGTH = 1000;
const NOINDEX = /\b(noindex|none)\b/;

// Sentences also end at these, so a heading, list item or table cell without a full stop isn't merged with the next.
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const BLOCK_TAGS = new Set('address article aside blockquote br dd div dl dt figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul'.split(' '));

/**
 * Pulls the on-page SEO fields out of a parsed HTML document and its response headers.
 * `headers` must have lower-case names; multiple `Set-Cookie` headers are joined with '\n'.
 * `rawHtmlLength` is the length of the HTML as served; Text Ratio is measured against it, not the (possibly
 * JavaScript-grown) parsed document.
 * `served` is the HTML as served, before JavaScript ran (JS mode): its robots meta tags count too, since Google
 * keeps a noindex from the raw HTML even when JavaScript removes it.
 */
export function extractSeo(
    $: CheerioRoot,
    pageUrl: string,
    status: number | null,
    headers: Record<string, string>,
    rawHtmlLength?: number,
    served?: CheerioRoot | null,
): SeoFields {
    const base = documentBase($, pageUrl);
    // Link elements only count in <head>, as for search engines: a canonical or rel=next in <body> is ignored.
    const href = (selector: string) => {
        const h = $(`head ${selector}`).first().attr('href');
        return h ? resolveUrl(h, base) ?? h : '';
    };
    // So do meta tags: the parser ends <head> at the first body element or text, and anything after that is in <body>.
    const headMeta = (name: string) => $(`head meta[name="${name}" i]`).first().attr('content');

    // document.title: the first <title> anywhere (browsers also use one in <body>), but not an inline SVG's.
    const title = collapse(
        $('title')
            .filter((_, el) => $(el).closest('svg').length === 0)
            .first()
            .text(),
    );
    const metaDescription = collapse(headMeta('description'));
    const metaKeywords = collapse(headMeta('keywords'));
    // The served HTML's tags first, then any JavaScript added.
    const rendered = robotsMetaTags($);
    const raw = served ? robotsMetaTags(served) : [];
    const robotsTags = [...raw, ...rendered.filter((t) => !raw.includes(t))];
    const xRobotsTag = headers['x-robots-tag'] ?? '';
    const linkHeader = headers['link'] ?? '';
    // An HTML canonical wins; otherwise one sent as `Link: <url>; rel="canonical"`.
    const canonical = href('link[rel="canonical" i]') || linkHeaderUrl(linkHeader, 'canonical', pageUrl);
    // Browsers follow a meta refresh wherever it is, so this one isn't limited to <head>.
    const metaRefresh = clean($('meta[http-equiv="refresh" i]').attr('content'));
    const refreshTo = refreshRedirect(metaRefresh, pageUrl, base) || refreshRedirect(headers['refresh'] ?? '', pageUrl);

    const h1s = $('h1');
    const h1 = collapse(h1s.eq(0).text());
    const h1Second = collapse(h1s.eq(1).text());
    const h2 = collapse($('h2').first().text());

    const text = visibleText($);
    const bodyText = clean(text);
    // A token without a letter or digit ('&', '-', '|') isn't a word.
    const words = bodyText ? bodyText.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)) : [];
    const sentenceCount = text.split(/[.!?]+(?=\s|$)|\p{Zp}/u).filter((s) => /[\p{L}\p{N}]/u.test(s)).length;
    const htmlLength = rawHtmlLength ?? $.html().length;

    const links = pageLinks($, pageUrl);
    const anchorKinds = resolvedLinks($, pageUrl).map(({ el }) => anchorKind(linkAnchor($, el)));

    const imagesMissingAlt = $('img').filter((_, el) => !clean($(el).attr('alt'))).length;

    const { indexable, indexabilityReason } = getIndexability(status, robotsTags.join(', '), googleXRobotsTag(xRobotsTag), canonical, refreshTo, pageUrl);
    const flesch = fleschReadingEase(words, sentenceCount);

    return {
        cookies: cookieNames(headers['set-cookie'] ?? ''),
        title,
        titleLength: title.length,
        titlePixelWidth: pixelWidth(title, TITLE_FONT_PX),
        metaDescription,
        metaDescriptionLength: metaDescription.length,
        metaDescriptionPixelWidth: pixelWidth(metaDescription, DESCRIPTION_FONT_PX),
        metaKeywords,
        metaKeywordsLength: metaKeywords.length,
        h1,
        h1Length: h1.length,
        h1Second,
        h1SecondLength: h1Second.length,
        h1Count: h1s.length,
        h2,
        h2Length: h2.length,
        h2Count: $('h2').length,
        canonical,
        metaRobots: robotsTags[0] ?? '',
        metaRobots2: robotsTags[1] ?? '',
        xRobotsTag,
        metaRefresh,
        relNext: href('link[rel~="next" i]'),
        relPrev: href('link[rel~="prev" i]'),
        httpRelNext: linkHeaderUrl(linkHeader, 'next', pageUrl),
        httpRelPrev: linkHeaderUrl(linkHeader, 'prev', pageUrl),
        amphtml: href('link[rel~="amphtml" i]'),
        mobileAlternate: href('link[rel~="alternate" i][media]') || linkHeaderUrl(linkHeader, 'alternate', pageUrl, 'media'),
        language: clean($('html').attr('lang')),
        indexable,
        indexabilityReason,
        wordCount: words.length,
        sentenceCount,
        avgWordsPerSentence: sentenceCount ? round(words.length / sentenceCount) : null,
        fleschReadingEase: flesch,
        readability: flesch === null ? '' : readabilityBand(flesch),
        textRatio: htmlLength ? round((bodyText.length / htmlLength) * 100) : 0,
        internalLinks: links.internal.length,
        uniqueInternalLinks: new Set(links.internal).size,
        externalLinks: links.external.length,
        uniqueExternalLinks: new Set(links.external).size,
        emptyAnchorLinks: anchorKinds.filter((k) => k === 'empty').length,
        genericAnchorLinks: anchorKinds.filter((k) => k === 'generic').length,
        imagesMissingAlt,
    };
}

/**
 * The document's `<a href>` links to http(s) URLs, absolute and without #fragment, one entry per link. mailto:, tel:,
 * javascript: and unparseable hrefs are dropped. Internal means the page's own hostname. Relative hrefs resolve
 * against the page's `<base href>`, if it has one.
 */
function resolvedLinks($: CheerioRoot, pageUrl: string) {
    const base = documentBase($, pageUrl);
    const pageHost = new URL(pageUrl).hostname;
    return $('a[href]')
        .toArray()
        .flatMap((el) => {
            const href = $(el).attr('href')!;
            const target = resolveUrl(href, base);
            if (!target || !/^https?:/.test(target)) return [];
            return [{ el, href, target, internal: new URL(target).hostname === pageHost }];
        });
}

/** The page's link targets, split into internal and external. */
export function pageLinks($: CheerioRoot, pageUrl: string): { internal: string[]; external: string[] } {
    const internal: string[] = [];
    const external: string[] = [];
    for (const link of resolvedLinks($, pageUrl)) (link.internal ? internal : external).push(link.target);
    return { internal, external };
}

/** The same links with everything stored about each. `jsTargets`: the targets that only exist after JavaScript runs. */
export function linkDetails($: CheerioRoot, pageUrl: string, jsTargets: Set<string>): PageLink[] {
    return resolvedLinks($, pageUrl).map(({ el, href, target, internal }) => {
        const hash = href.indexOf('#');
        return {
            target,
            internal,
            // A link wrapped around a whole page section would otherwise store that section's text.
            anchor: linkAnchor($, el).slice(0, MAX_ANCHOR_LENGTH),
            element: 'a',
            rel: clean($(el).attr('rel')).toLowerCase(),
            fragment: hash === -1 ? '' : href.slice(hash + 1).trim(),
            jsOnly: jsTargets.has(target),
        };
    });
}

/** A link's visible text, or the alt text of its image if it has none; '' if neither. */
function linkAnchor($: CheerioRoot, el: unknown): string {
    return clean(textWithin(el as DomNode)) || clean($(el as never).find('img[alt]').first().attr('alt'));
}

/**
 * Anchor texts that say nothing about where the link goes (English). Search engines and screen reader users read
 * anchor text out of context, so 'Read more' on ten blog cards gives ten identical, meaningless links. Words that are
 * also common section names ('Links', 'Articles', 'Info', 'Start') aren't listed: a menu link to one is descriptive.
 */
const GENERIC_ANCHORS = new Set(
    [
        'click', 'click here', 'click this', 'tap here', 'press here', 'here', 'go', 'go here', 'go to', 'this', 'this page',
        'this link', 'this article', 'this site', 'this website', 'link', 'url', 'more', 'read more', 'learn more', 'see more',
        'view more', 'show more', 'find out more', 'discover more', 'more info', 'more information', 'more details', 'details',
        'see details', 'view details', 'read', 'read this', 'read article', 'read the article', 'read full article',
        'read full story', 'full story', 'continue', 'continue reading', 'keep reading', 'start here', 'visit', 'visit site',
        'visit website', 'check it out', 'check this out', 'see here',
    ],
);

/** Whether a stored anchor text is empty, generic ('click here', 'Read more »') or descriptive (''). */
export function anchorKind(anchor: string): AnchorKind {
    if (anchor === '') return 'empty';
    // Case, punctuation and arrows ('Read more →', 'Click here!') don't change what it says.
    const words = anchor.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, ' ').trim();
    // Symbols only ('»', '...') say nothing either.
    return words === '' || GENERIC_ANCHORS.has(words) ? 'generic' : '';
}

/** The URL relative links resolve against: the first `<base href>`, else the page itself. */
export function documentBase($: CheerioRoot, pageUrl: string): string {
    const base = $('base[href]').first().attr('href');
    return (base && resolveUrl(base, pageUrl)) || pageUrl;
}

/** Contents of the `<meta name="robots">` and `<meta name="googlebot">` tags in `<head>`, lower-cased. */
function robotsMetaTags($: CheerioRoot): string[] {
    // Googlebot-specific directives apply to Google just like generic robots ones.
    return $('head meta[name="robots" i], head meta[name="googlebot" i]')
        .map((_, el) => clean($(el).attr('content')).toLowerCase())
        .get();
}

/** Names of the cookies in `Set-Cookie` headers joined with '\n', comma-separated. */
export function cookieNames(setCookie: string): string {
    return setCookie
        .split('\n')
        .map((c) => c.split('=')[0].trim())
        .filter(Boolean)
        .join(', ');
}

/**
 * The part of an X-Robots-Tag value that applies to Google, lower-cased: directives without a user-agent prefix and
 * those after `googlebot:`. `otherbot: noindex` names another crawler, and applies until the next prefix. Multiple
 * headers arrive joined with '\n' or ','; a prefix only lasts to the end of its own header.
 */
export function googleXRobotsTag(value: string): string {
    // These directives have a colon of their own, so they aren't user-agent prefixes.
    const OWN_COLON = /^(unavailable_after|max-snippet|max-image-preview|max-video-preview)$/i;
    const applies: string[] = [];
    for (const header of value.split('\n')) {
        let forGoogle = true;
        for (const part of header.split(',')) {
            const prefixed = /^\s*([a-z0-9_-]+)\s*:\s*(.*)$/i.exec(part);
            if (prefixed && !OWN_COLON.test(prefixed[1])) {
                forGoogle = prefixed[1].toLowerCase() === 'googlebot';
                if (forGoogle) applies.push(prefixed[2]);
            } else if (forGoogle) {
                applies.push(part);
            }
        }
    }
    return applies.join(',').toLowerCase();
}

/** The page's visible body text as one whitespace-collapsed string. */
export const contentText = ($: CheerioRoot) => clean(visibleText($));

/**
 * Body text a visitor sees: no scripts, styles or `<title>` (one in the body isn't shown), and nothing hidden with
 * the `hidden` attribute or an inline `display: none`. Stylesheets aren't evaluated, so text they hide still counts.
 * A paragraph separator (U+2029) follows each block element: unlike '\n' it doesn't occur in ordinary source
 * formatting, and `clean()` still treats it as whitespace.
 */
function visibleText($: CheerioRoot): string {
    // One read-only walk. Removing elements and inserting separators with Cheerio splices the parent's child array
    // each time, which is quadratic in siblings: a page of 100,000 empty divs took minutes and froze the crawl.
    const body = $('body').get(0) as unknown as DomNode | undefined;
    return body ? textWithin(body) : '';
}

/** The visible text inside an element, as visibleText() describes it. */
function textWithin(element: DomNode): string {
    if (!element.children) return '';
    const parts: string[] = [];
    // An explicit stack, not recursion, so deeply nested markup can't overflow the call stack.
    const stack: (DomNode | string)[] = element.children.slice().reverse();
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (typeof node === 'string' || node.type === 'text') {
            parts.push(typeof node === 'string' ? node : (node.data ?? ''));
            continue;
        }
        if (node.type === 'comment' || !node.children) continue;
        if (node.name !== undefined) {
            if (INVISIBLE_TAGS.has(node.name) || isHidden(node.attribs ?? {})) continue;
            // Pushed first, so it comes out after the element's content.
            if (BLOCK_TAGS.has(node.name)) stack.push(PARAGRAPH_SEPARATOR);
        }
        for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
    return parts.join('');
}

/** The parts of a parsed (domhandler) node that visibleText() reads. */
interface DomNode {
    type: string;
    name?: string;
    data?: string;
    attribs?: Record<string, string>;
    children?: DomNode[];
}

const INVISIBLE_TAGS = new Set(['script', 'style', 'noscript', 'template', 'title']);
const isHidden = (attribs: Record<string, string>) =>
    'hidden' in attribs || /display\s*:\s*none/i.test(attribs.style ?? '');

/** Standard Flesch reading ease. The formula and syllable counting are English-specific. */
function fleschReadingEase(words: string[], sentences: number): number | null {
    const counted = words.filter((w) => /[a-z]/i.test(w));
    if (counted.length === 0 || sentences === 0) return null;
    const syllables = counted.reduce((sum, w) => sum + countSyllables(w), 0);
    const score = 206.835 - 1.015 * (counted.length / sentences) - 84.6 * (syllables / counted.length);
    // The formula can leave 0-100 (one short word, or very long polysyllabic sentences); the scale is 0-100.
    return round(Math.min(100, Math.max(0, score)));
}

/** Heuristic syllable count: vowel groups, ignoring a silent final e/es/ed. */
function countSyllables(word: string): number {
    const w = word.toLowerCase().replace(/[^a-z]/g, '');
    if (w.length <= 3) return 1;
    const groups = w
        .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '')
        .replace(/^y/, '')
        .match(/[aeiouy]{1,2}/g);
    return Math.max(1, groups?.length ?? 0);
}

// The standard Flesch reading ease bands and names.
function readabilityBand(score: number): string {
    if (score >= 90) return 'Very Easy';
    if (score >= 80) return 'Easy';
    if (score >= 70) return 'Fairly Easy';
    if (score >= 60) return 'Normal';
    if (score >= 50) return 'Fairly Hard';
    if (score >= 30) return 'Hard';
    return 'Very Hard';
}

/** The entries of an HTTP `Link` header (`<https://a/2>; rel="next", <...>; rel="alternate"; hreflang="de"`). */
function linkHeaderEntries(header: string): { url: string; rels: string[]; params: string }[] {
    return [...header.matchAll(/<([^>]*)>([^<]*)/g)].map(([, url, params]) => {
        // Quoted, a rel can list several types; unquoted, it's one token, ended by the ',' before the next entry.
        const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec(params);
        return { url, rels: (rel?.[1] ?? rel?.[2] ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean), params };
    });
}

const hasParam = (params: string, name: string) => new RegExp(`;\\s*${name}\\s*=`, 'i').test(params);

/**
 * First URL in an HTTP `Link` header whose rel includes `rel`, e.g. `<https://a/2>; rel="next"`. With `param`, only
 * an entry that also has that parameter counts (a mobile alternate is `rel="alternate"` with a `media`).
 */
function linkHeaderUrl(header: string, rel: string, base: string, param?: string): string {
    for (const { url, rels, params } of linkHeaderEntries(header)) {
        if (!rels.includes(rel)) continue;
        if (param && !hasParam(params, param)) continue;
        return resolveUrl(url, base) ?? url;
    }
    return '';
}

/**
 * What a `<link>` element or `Link` header entry points crawlers at, or null if it's nothing to crawl. An allow
 * list: most other rels load a resource for the page (stylesheet, icon, preload), warm up a connection (preconnect),
 * or name an alias or a service rather than a page to index (shortlink, search, pingback).
 */
function linkElementKind(rels: string[], hasAttr: (name: string) => boolean): FoundVia | null {
    if (rels.includes('canonical')) return 'Canonical';
    if (rels.includes('amphtml')) return 'AMP';
    if (rels.some((r) => r === 'next' || r === 'prev' || r === 'previous')) return 'Pagination';
    if (rels.includes('alternate')) {
        if (rels.some((r) => r === 'stylesheet' || r === 'icon')) return null;
        if (hasAttr('hreflang')) return 'Hreflang';
        if (hasAttr('media')) return 'Mobile alternate';
        // A feed or another format of the page (type="application/rss+xml").
        return 'Link element';
    }
    if (rels.includes('author')) return 'Link element';
    return null;
}

/**
 * The http(s) URLs a page points crawlers at other than its `<a href>` links, each with how it does: `<link>`
 * elements in `<head>` (canonical, hreflang, pagination, amphtml, mobile alternate, feeds and author pages; not
 * resources such as stylesheets and icons), the same in the HTTP `Link` header, image map `<area href>`s and `<iframe src>`s.
 * Absolute, without #fragment, in document order, any hostname. `headers` must have lower-case names.
 */
export function discoveredUrls($: CheerioRoot, pageUrl: string, headers: Record<string, string>): { url: string; via: FoundVia }[] {
    const base = documentBase($, pageUrl);
    const found: { url: string; via: FoundVia }[] = [];
    const add = (href: string | undefined, resolveAgainst: string, via: FoundVia | null) => {
        const url = href && via ? resolveUrl(href.trim(), resolveAgainst) : null;
        if (url && /^https?:/.test(url)) found.push({ url, via: via! });
    };
    // As in extractSeo(), link elements only count in <head>. Only the first canonical is followed: that's the one
    // extractSeo() reports, and search engines ignore conflicting ones.
    let canonical = false;
    for (const el of $('head link[href]').toArray()) {
        const $el = $(el);
        const rels = clean($el.attr('rel')).toLowerCase().split(' ').filter(Boolean);
        const via = linkElementKind(rels, (name) => $el.attr(name) !== undefined);
        if (via === 'Canonical' && canonical) continue;
        if (via === 'Canonical') canonical = true;
        add($el.attr('href'), base, via);
    }
    // A Link header's relative URLs resolve against the page itself: <base href> is part of the document.
    for (const { url, rels, params } of linkHeaderEntries(headers['link'] ?? '')) {
        add(url, pageUrl, linkElementKind(rels, (name) => hasParam(params, name)));
    }
    for (const el of $('area[href]').toArray()) add($(el).attr('href'), base, 'Image map');
    for (const el of $('iframe[src], frame[src]').toArray()) add($(el).attr('src'), base, 'Iframe');
    return found;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Recognises CDN bot-protection responses (block pages and JS challenges), which would otherwise be
 * reported as real pages; Akamai serves its challenge with status 200. Returns the vendor, or null.
 * `headers` must have lower-case names.
 */
export function detectBotProtection(status: number | null, headers: Record<string, string>, $: CheerioRoot): string | null {
    const server = (headers['server'] ?? '').toLowerCase();
    const blockedStatus = status === 403 || status === 429 || status === 503;

    if ($('#sec-if-cpt-container, #sec-cpt-if').length > 0) return 'Akamai';
    if (blockedStatus && server.includes('akamai')) return 'Akamai';

    if (headers['cf-mitigated'] === 'challenge') return 'Cloudflare';
    // Not the challenge-platform script alone: Cloudflare also injects it into normal pages.
    if ($('#challenge-form').length > 0 || (blockedStatus && clean($('head > title').first().text()) === 'Just a moment...')) return 'Cloudflare';
    if (blockedStatus && server === 'cloudflare') return 'Cloudflare';

    return null;
}

/**
 * Indexability, checked in this order: a refresh redirect, a non-2xx status, meta noindex, X-Robots-Tag noindex (only
 * the part for Google), canonical. A 3xx that reaches extraction has no usable Location (a 304, or a 301 without
 * one), so it is just a status: real HTTP redirects are reported before extraction.
 */
function getIndexability(status: number | null, metaRobots: string, xRobots: string, canonical: string, refreshTo: string, pageUrl: string) {
    const self = resolveUrl(pageUrl, pageUrl) ?? pageUrl;
    if (refreshTo) return { indexable: false, indexabilityReason: 'Redirected' };
    if (status !== null && (status < 200 || status >= 300)) return { indexable: false, indexabilityReason: `Status ${status}` };
    if (NOINDEX.test(metaRobots)) return { indexable: false, indexabilityReason: 'noindex (meta)' };
    if (NOINDEX.test(xRobots)) return { indexable: false, indexabilityReason: 'noindex (X-Robots-Tag)' };
    // Exact comparison, as search engines do: /page and /page/ are different URLs.
    if (canonical && canonical !== self) return { indexable: false, indexabilityReason: 'Canonicalised' };
    return { indexable: true, indexabilityReason: '' };
}

/**
 * Where a refresh directive (`<meta http-equiv="refresh">` content or a `Refresh` header) redirects to: the absolute
 * URL after the delay, or '' if it isn't a redirect. A plain reload ('5') isn't one, and neither is a delayed refresh
 * to the page itself (it reloads the page); an immediate refresh to itself is, since it loops.
 * `base` is what a relative URL resolves against (the page's `<base href>` for a meta refresh).
 */
export function refreshRedirect(content: string, pageUrl: string, base = pageUrl): string {
    const directive = /^\s*(\d+(?:\.\d*)?)\s*(?:[;,]\s*(?:url\s*=\s*)?(.*))?$/is.exec(content);
    const target = directive?.[2]?.trim().replace(/^['"]|['"]$/g, '');
    if (!target) return '';
    const url = resolveUrl(target, base);
    if (!url) return '';
    const reload = url === resolveUrl(pageUrl, pageUrl) && Number(directive![1]) > 0;
    return reload ? '' : url;
}

/** Absolute URL without #fragment, or null if `href` can't be parsed. */
export function resolveUrl(href: string, base: string): string | null {
    try {
        const u = new URL(href, base);
        u.hash = '';
        return u.href;
    } catch {
        return null;
    }
}
