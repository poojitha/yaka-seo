import { describe, expect, it } from 'vitest';
import { anchorKind, detectBotProtection, discoveredUrls, extractSeo, googleXRobotsTag, linkDetails, pageLinks, refreshRedirect } from '../../src/main/extract';
import { loadHtml } from './test-utils';

const PAGE = 'https://example.com/blog/post';

const extract = (html: string, { url = PAGE, status = 200 as number | null, xRobots = '', headers = {} as Record<string, string> } = {}) =>
    extractSeo(loadHtml(html), url, status, { ...(xRobots && { 'x-robots-tag': xRobots }), ...headers });

describe('extractSeo: on-page fields', () => {
    it('reads title and meta description, collapsing whitespace', () => {
        const r = extract(`<html><head>
            <title>  My   Title
            </title>
            <meta name="Description" content="  Some   description  ">
        </head><body></body></html>`);
        expect(r.title).toBe('My Title');
        expect(r.titleLength).toBe(8);
        expect(r.metaDescription).toBe('Some description');
        expect(r.metaDescriptionLength).toBe(16);
        expect(r.titlePixelWidth).toBeGreaterThan(0);
        expect(r.metaDescriptionPixelWidth).toBeGreaterThan(0);
    });

    it('measures title and description pixel widths in their search-result font sizes', () => {
        const r = extract('<head><title>Crawler Test Site</title><meta name="description" content="Default description XIbwNE7SSUJciq0/Jyty"></head>');
        expect(r.titlePixelWidth).toBe(153);
        expect(r.metaDescriptionPixelWidth).toBe(270);
        expect(extract('<head></head>')).toMatchObject({ titlePixelWidth: 0, metaDescriptionPixelWidth: 0 });
    });

    it('returns empty strings when title and description are missing', () => {
        const r = extract('<html><head></head><body><p>hi</p></body></html>');
        expect(r.title).toBe('');
        expect(r.titleLength).toBe(0);
        expect(r.metaDescription).toBe('');
        expect(r.metaDescriptionLength).toBe(0);
    });

    it('reads the title as document.title does: the first <title>, even in <body>, but never an SVG title', () => {
        expect(extract('<html><head><title>Real</title></head><body><svg><title>Icon</title></svg></body></html>').title).toBe('Real');
        expect(extract('<html><head></head><body><svg><title>Icon</title></svg></body></html>').title).toBe('');
        expect(extract('<html><head></head><body><h1>x</h1><title>In  the body</title></body></html>').title).toBe('In the body');
        // An unknown element ends <head>, so this title is parsed into <body>; browsers still use it.
        expect(extract('<html><head><heda></heda><title>After a typo</title></head><body></body></html>').title).toBe('After a typo');
    });

    it('keeps non-breaking spaces in the title, collapsing only ordinary whitespace', () => {
        const r = extract('<head><title> Double&nbsp; spaces\n here </title></head>');
        expect(r.title).toBe('Double\u00a0 spaces here');
        expect(r.titleLength).toBe(19);
    });

    it('only reads meta description, keywords and robots in <head>, where the parser puts them', () => {
        const inBody = extract('<html><head><title>T</title></head><body><meta name="description" content="Body desc"><meta name="robots" content="noindex"></body></html>');
        expect(inBody).toMatchObject({ metaDescription: '', metaRobots: '', indexable: true });
        // A <div> in <head> ends it: what follows is in <body>.
        const afterDiv = extract('<html><head><title>T</title><div>x</div><meta name="description" content="Late"><meta name="keywords" content="k"></head><body></body></html>');
        expect(afterDiv).toMatchObject({ metaDescription: '', metaKeywords: '' });
        // A second <head> inside <body> is ignored by the parser, and so is its noindex.
        const second = extract('<html><head><title>T</title></head><body><p>x</p><head><meta name="robots" content="noindex"></head></body></html>');
        expect(second).toMatchObject({ metaRobots: '', indexable: true });
    });

    it('counts headings and takes the first H1 text', () => {
        const r = extract('<body><h1> First  H1 </h1><h1>Second</h1><h2>a</h2><h2>b</h2><h2>c</h2></body>');
        expect(r.h1).toBe('First H1');
        expect(r.h1Count).toBe(2);
        expect(r.h2Count).toBe(3);
    });

    it('counts words in visible body text only', () => {
        const r = extract(`<body>
            <p>one two three</p>
            <script>var hidden = "not counted at all";</script>
            <style>.x { color: red }</style>
            <noscript>enable javascript please</noscript>
            <template><p>template words</p></template>
            <p>four five</p>
        </body>`);
        expect(r.wordCount).toBe(5);
    });

    it('leaves out hidden text, a <title> in the body, and tokens that are only symbols', () => {
        const r = extract(`<body>
            <p>one two three</p>
            <div style="color: red; DISPLAY : none">hidden by style</div>
            <div hidden><p>hidden by attribute</p></div>
            <title>Not shown</title>
            <p>four &amp; five - | 6</p>
        </body>`);
        expect(r.wordCount).toBe(6);
        expect(extract('<body><p>& * # @ ! % ^ ( ) - + = | ~</p></body>').wordCount).toBe(0);
    });

    it('reads a page of 100,000 sibling elements quickly', () => {
        // Removing or inserting nodes per element was quadratic here: this took several seconds and froze the crawl.
        const html = `<body><p hidden>gone</p>${'<div>a</div><span hidden>b</span>'.repeat(100_000)}</body>`;
        const started = Date.now();
        const r = extract(html);
        expect(r.wordCount).toBe(100_000);
        expect(Date.now() - started).toBeLessThan(3000);
    });

    it('reports zero words for an empty body', () => {
        expect(extract('<body>   </body>').wordCount).toBe(0);
    });

    it('splits links into internal (same hostname) and external, skipping non-http links', () => {
        const r = extract(`<body>
            <a href="/about">relative</a>
            <a href="other">relative 2</a>
            <a href="https://example.com/x#frag">absolute same host</a>
            <a href="http://example.com:8080/">same hostname, other port</a>
            <a href="https://www.example.com/">www is a different host</a>
            <a href="https://google.com/">external</a>
            <a href="mailto:a@b.com">mail</a>
            <a href="tel:123">tel</a>
            <a href="javascript:void(0)">js</a>
            <a>no href</a>
        </body>`);
        expect(r.internalLinks).toBe(4);
        expect(r.externalLinks).toBe(2);
    });

    it('resolves links and head URLs against <base href>', () => {
        const html = '<head><base href="/blog/folder/"><link rel="canonical" href="page"></head><body><a href="x">x</a><a href="/y">y</a></body>';
        expect(extract(html).canonical).toBe('https://example.com/blog/folder/page');
        expect(pageLinks(loadHtml(html), PAGE).internal).toEqual(['https://example.com/blog/folder/x', 'https://example.com/y']);
    });

    it('counts images with a missing or blank alt', () => {
        const r = extract('<body><img src="a"><img src="b" alt=""><img src="c" alt="   "><img src="d" alt="ok"></body>');
        expect(r.imagesMissingAlt).toBe(3);
    });

    it('resolves a relative canonical against the page URL', () => {
        const r = extract('<head><link rel="Canonical" href="/blog/post#top"></head>');
        expect(r.canonical).toBe('https://example.com/blog/post');
    });

    it('ignores link elements outside <head>, as search engines do', () => {
        const r = extract(`<html><head><title>T</title></head><body>
            <link rel="canonical" href="https://example.com/other">
            <link rel="next" href="/page/2">
        </body></html>`);
        expect(r).toMatchObject({ canonical: '', relNext: '', indexable: true });
    });

    it('reads a canonical from the HTTP Link header when the HTML has none', () => {
        const headers = { link: '<https://example.com/other>; rel="canonical"' };
        expect(extract('<body></body>', { headers })).toMatchObject({ canonical: 'https://example.com/other', indexabilityReason: 'Canonicalised' });
        const both = extract(`<head><link rel="canonical" href="${PAGE}"></head>`, { headers });
        expect(both).toMatchObject({ canonical: PAGE, indexable: true });
    });

    it('keeps a noindex from the HTML as served when JavaScript removed it, and adds tags JavaScript added', () => {
        const served = loadHtml('<head><meta name="robots" content="noindex"></head>');
        const removed = extractSeo(loadHtml('<head></head>'), PAGE, 200, {}, undefined, served);
        expect(removed).toMatchObject({ metaRobots: 'noindex', indexable: false, indexabilityReason: 'noindex (meta)' });
        const added = extractSeo(loadHtml('<head><meta name="robots" content="follow"><meta name="robots" content="nofollow"></head>'), PAGE, 200, {}, undefined, loadHtml('<head><meta name="robots" content="follow"></head>'));
        expect(added).toMatchObject({ metaRobots: 'follow', metaRobots2: 'nofollow' });
    });

    it('reads googlebot meta directives along with robots ones', () => {
        const r = extract('<head><meta name="googlebot" content="noindex, nofollow"></head>');
        expect(r).toMatchObject({ metaRobots: 'noindex, nofollow', indexable: false, indexabilityReason: 'noindex (meta)' });
    });

    it('lower-cases meta robots', () => {
        expect(extract('<head><meta name="ROBOTS" content="NoFollow, NoArchive"></head>').metaRobots).toBe('nofollow, noarchive');
    });

    it('reads the first two H1s and the first H2 with their lengths', () => {
        const r = extract('<body><h1> First </h1><h2>Sub one</h2><h1>Second one</h1><h2>Sub two</h2></body>');
        expect(r).toMatchObject({ h1: 'First', h1Length: 5, h1Second: 'Second one', h1SecondLength: 10, h2: 'Sub one', h2Length: 7 });
        expect(extract('<body><h1>Only</h1></body>')).toMatchObject({ h1Second: '', h1SecondLength: 0, h2: '', h2Length: 0 });
    });

    it('reads meta keywords, meta refresh and the html lang', () => {
        const r = extract(`<html lang="en-GB"><head>
            <meta name="Keywords" content=" seo,  crawler ">
            <meta http-equiv="Refresh" content="5; url=/next">
        </head><body></body></html>`);
        expect(r).toMatchObject({ metaKeywords: 'seo, crawler', metaKeywordsLength: 12, metaRefresh: '5; url=/next', language: 'en-GB' });
    });

    it('reports the first two meta robots tags, and a noindex in the second makes the page non-indexable', () => {
        const r = extract('<head><meta name="robots" content="follow"><meta name="robots" content="NOINDEX"></head>');
        expect(r).toMatchObject({ metaRobots: 'follow', metaRobots2: 'noindex', indexable: false, indexabilityReason: 'noindex (meta)' });
    });

    it('keeps the X-Robots-Tag header as sent', () => {
        expect(extract('<body></body>', { xRobots: 'NoIndex, NoFollow' }).xRobotsTag).toBe('NoIndex, NoFollow');
    });

    it('resolves pagination, AMP and mobile alternate links', () => {
        const r = extract(`<head>
            <link rel="next" href="?page=3">
            <link rel="Prev" href="/blog/post?page=1">
            <link rel="amphtml" href="/amp/post">
            <link rel="alternate" hreflang="fr" href="/fr/post">
            <link rel="alternate" media="only screen and (max-width: 640px)" href="https://m.example.com/post">
        </head>`);
        expect(r).toMatchObject({
            relNext: 'https://example.com/blog/post?page=3',
            relPrev: 'https://example.com/blog/post?page=1',
            amphtml: 'https://example.com/amp/post',
            mobileAlternate: 'https://m.example.com/post',
        });
    });

    it('reads a mobile alternate from the HTTP Link header when the HTML has none', () => {
        const link = '<https://m.example.com/fr>; rel="alternate"; hreflang="fr", <https://m.example.com/post>; rel="alternate"; media="only screen and (max-width: 640px)"';
        expect(extract('<body></body>', { headers: { link } }).mobileAlternate).toBe('https://m.example.com/post');
    });

    it('reads next and prev from the HTTP Link header', () => {
        const link = '</style.css>; rel=preload; as=style, <https://example.com/blog/post?page=3>; rel="next", </blog/post?page=1>; rel="prev start"';
        const r = extract('<body></body>', { headers: { link } });
        expect(r.httpRelNext).toBe('https://example.com/blog/post?page=3');
        expect(r.httpRelPrev).toBe('https://example.com/blog/post?page=1');
        expect(extract('<body></body>')).toMatchObject({ httpRelNext: '', httpRelPrev: '' });
    });

    it('lists the names of cookies set by the response', () => {
        const headers = { 'set-cookie': 'session=abc; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT\nconsent=yes; Secure' };
        expect(extract('<body></body>', { headers }).cookies).toBe('session, consent');
        expect(extract('<body></body>').cookies).toBe('');
    });

    it('counts unique links separately from total links', () => {
        const r = extract(`<body>
            <a href="/a">1</a><a href="/a#x">same page, other fragment</a><a href="/b">2</a>
            <a href="https://google.com/">ext</a><a href="https://google.com/">ext again</a>
        </body>`);
        expect(r).toMatchObject({ internalLinks: 3, uniqueInternalLinks: 2, externalLinks: 2, uniqueExternalLinks: 1 });
    });
});

describe('extractSeo: readability', () => {
    it('ends sentences at punctuation and at block elements, not at source line breaks', () => {
        const r = extract(`<body>
            <h2>Menu heading</h2>
            <ul><li>Home</li><li>About us</li></ul>
            <p>The cat sat on
               the mat. It was happy! Was it?</p>
        </body>`);
        // "Menu heading", "Home", "About us", "The cat sat on the mat", "It was happy", "Was it".
        expect(r.sentenceCount).toBe(6);
        expect(r.wordCount).toBe(16);
        expect(r.avgWordsPerSentence).toBe(2.667);
    });

    it('scores simple text as easy and long, polysyllabic text as difficult', () => {
        const easy = extract('<body><p>The cat sat on the mat. The dog ran to the park. We had fun in the sun.</p></body>');
        const hard = extract(
            '<body><p>Comprehensive organizational methodologies necessitate considerable interdepartmental communication, particularly regarding sophisticated implementation responsibilities.</p></body>',
        );
        expect(easy.fleschReadingEase!).toBeGreaterThan(90);
        expect(easy.readability).toBe('Very Easy');
        expect(hard.fleschReadingEase!).toBeLessThan(30);
        expect(hard.readability).toBe('Very Hard');
    });

    it('keeps the score within 0-100', () => {
        // One short word scores above 100 by the formula; one long polysyllabic word far below 0.
        expect(extract('<body><p>Hi.</p></body>').fleschReadingEase).toBe(100);
        expect(extract('<body><p>Incomprehensibilities.</p></body>')).toMatchObject({ fleschReadingEase: 0, readability: 'Very Hard' });
    });

    it('has no readability score for a page without text', () => {
        expect(extract('<body></body>')).toMatchObject({ sentenceCount: 0, avgWordsPerSentence: null, fleschReadingEase: null, readability: '' });
    });

    it('computes the text ratio as visible text over HTML size', () => {
        const r = extract('<body><p>abcd</p><script>var lots_of_code = 1;</script></body>');
        expect(r.textRatio).toBeGreaterThan(0);
        expect(r.textRatio).toBeLessThan(10);
        expect(extract('<body></body>').textRatio).toBe(0);
    });

    it('measures the text ratio against the HTML as served when given, not the parsed (possibly JS-grown) page', () => {
        // Reference value: 75 visible characters in a 1776-byte page is 4.223%.
        const text = 'Crawler Test two point oh! Page Without Canonical Tags 0mCrnQNLh2sd2NS4PKC9';
        expect(text).toHaveLength(75);
        const r = extractSeo(loadHtml(`<body><p>${text}</p></body>`), PAGE, 200, {}, 1776);
        expect(r.textRatio).toBe(4.223);
    });
});

describe('refreshRedirect', () => {
    it.each([
        ['0; url=/next', `https://example.com/next`],
        ["5;URL='https://other.example/x'", 'https://other.example/x'],
        ['0; url = page2#frag', 'https://example.com/blog/page2'],
        ['3,/next', 'https://example.com/next'],
        // A reload, immediate or delayed, isn't a redirect.
        ['30', ''],
        ['0', ''],
        // A delayed refresh to the page itself just reloads it; an immediate one loops, which is a redirect.
        [`5; url=${PAGE}`, ''],
        [`0; url=${PAGE}`, PAGE],
        ['url=/next', ''],
        ['', ''],
    ])('%j -> %j', (content, target) => {
        expect(refreshRedirect(content, PAGE)).toBe(target);
    });
});

describe('googleXRobotsTag', () => {
    it.each([
        ['noindex', 'noindex'],
        ['googlebot: noindex, nofollow', 'noindex, nofollow'],
        ['otherbot: noindex', ''],
        ['otherbot: noindex, nofollow', ''],
        ['unavailable_after: 25 Jun 2010 15:00:00 PST', 'unavailable_after: 25 jun 2010 15:00:00 pst'],
        // Each header is scoped on its own.
        ['otherbot: noindex\nnofollow', 'nofollow'],
        ['bingbot: noindex, googlebot: nofollow', 'nofollow'],
    ])('%j -> %j', (value, applies) => {
        expect(googleXRobotsTag(value)).toBe(applies);
    });
});

describe('extractSeo: indexability', () => {
    const cases: { name: string; html?: string; status?: number | null; xRobots?: string; url?: string; indexable: boolean; reason: string }[] = [
        { name: 'plain 200 page', indexable: true, reason: '' },
        { name: 'unknown status (null) is not penalised', status: null, indexable: true, reason: '' },
        { name: '404', status: 404, indexable: false, reason: 'Status 404' },
        { name: '500', status: 500, indexable: false, reason: 'Status 500' },
        // A 3xx with a Location is reported as a redirect before extraction; one that gets here (a 304, or no
        // Location) is just a status.
        { name: '304', status: 304, indexable: false, reason: 'Status 304' },
        { name: '301 without a Location', status: 301, indexable: false, reason: 'Status 301' },
        { name: 'meta noindex', html: '<meta name="robots" content="noindex, follow">', indexable: false, reason: 'noindex (meta)' },
        { name: 'meta none', html: '<meta name="robots" content="none">', indexable: false, reason: 'noindex (meta)' },
        { name: 'X-Robots-Tag noindex', xRobots: 'NOINDEX', indexable: false, reason: 'noindex (X-Robots-Tag)' },
        { name: 'X-Robots-Tag none', xRobots: 'none', indexable: false, reason: 'noindex (X-Robots-Tag)' },
        { name: 'X-Robots-Tag for googlebot', xRobots: 'googlebot: noindex', indexable: false, reason: 'noindex (X-Robots-Tag)' },
        { name: 'X-Robots-Tag for another bot', xRobots: 'otherbot: noindex', indexable: true, reason: '' },
        { name: 'canonical to another URL', html: '<link rel="canonical" href="https://example.com/other">', indexable: false, reason: 'Canonicalised' },
        { name: 'self-referencing canonical', html: `<link rel="canonical" href="${PAGE}">`, indexable: true, reason: '' },
        // Search engines treat /page and /page/ as different URLs.
        { name: 'canonical differing only by trailing slash', html: `<link rel="canonical" href="${PAGE}/">`, indexable: false, reason: 'Canonicalised' },
        { name: 'self-referencing canonical on a URL with a #fragment', html: `<link rel="canonical" href="${PAGE}">`, url: `${PAGE}#top`, indexable: true, reason: '' },
        { name: 'googlebot meta noindex', html: '<meta name="googlebot" content="noindex">', indexable: false, reason: 'noindex (meta)' },
        { name: 'meta refresh to another URL', html: '<meta http-equiv="refresh" content="0; url=/elsewhere">', indexable: false, reason: 'Redirected' },
        { name: 'meta refresh that only reloads the page', html: '<meta http-equiv="refresh" content="30">', indexable: true, reason: '' },
        { name: 'delayed meta refresh to the page itself', html: `<meta http-equiv="refresh" content="5; url=${PAGE}">`, indexable: true, reason: '' },
        { name: 'immediate meta refresh to itself (a loop)', html: `<meta http-equiv="refresh" content="0; url=${PAGE}">`, indexable: false, reason: 'Redirected' },
        {
            name: 'a refresh redirect is checked before noindex',
            html: '<meta http-equiv="refresh" content="0; url=/elsewhere"><meta name="robots" content="noindex">',
            indexable: false,
            reason: 'Redirected',
        },
        {
            name: 'status is checked before noindex',
            status: 404,
            html: '<meta name="robots" content="noindex">',
            indexable: false,
            reason: 'Status 404',
        },
    ];

    it.each(cases)('$name', ({ html = '', status = 200, xRobots = '', url = PAGE, indexable, reason }) => {
        const r = extract(`<html><head>${html}</head><body></body></html>`, { status, xRobots, url });
        expect(r.indexable).toBe(indexable);
        expect(r.indexabilityReason).toBe(reason);
    });
});

describe('detectBotProtection', () => {
    const cases: { name: string; status: number | null; headers?: Record<string, string>; html?: string; vendor: string | null }[] = [
        { name: 'Akamai challenge page served with 200', status: 200, html: '<div id="sec-if-cpt-container"></div>', vendor: 'Akamai' },
        { name: 'Akamai 403 "Access Denied"', status: 403, headers: { server: 'AkamaiGHost' }, html: '<title>Access Denied</title>', vendor: 'Akamai' },
        { name: 'Cloudflare challenge header', status: 403, headers: { 'cf-mitigated': 'challenge' }, vendor: 'Cloudflare' },
        { name: 'Cloudflare "Just a moment..." page', status: 503, headers: { server: 'cloudflare' }, html: '<title>Just a moment...</title>', vendor: 'Cloudflare' },
        { name: 'Cloudflare 403 block', status: 403, headers: { server: 'cloudflare' }, vendor: 'Cloudflare' },
        { name: 'normal page behind Akamai', status: 200, headers: { server: 'AkamaiGHost' }, html: '<title>Home</title>', vendor: null },
        { name: 'normal page behind Cloudflare with its JS detection script', status: 200, headers: { server: 'cloudflare' }, html: '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>', vendor: null },
        { name: 'real 404 behind Akamai', status: 404, headers: { server: 'AkamaiGHost' }, vendor: null },
        { name: 'plain 403 from an origin server', status: 403, headers: { server: 'nginx' }, vendor: null },
    ];

    it.each(cases)('$name', ({ status, headers = {}, html = '', vendor }) => {
        expect(detectBotProtection(status, headers, loadHtml(`<html><head>${html}</head><body></body></html>`))).toBe(vendor);
    });
});

describe('linkDetails', () => {
    const details = (body: string, jsTargets: string[] = []) => linkDetails(loadHtml(`<body>${body}</body>`), 'https://example.com/dir/page', new Set(jsTargets));

    it('records target, scope, anchor text, rel, fragment and whether JavaScript added it', () => {
        expect(details('<a href="../a#part" rel="NoFollow  UGC"> Read\n <b>more</b></a><a href="https://other.example/">Other</a>', ['https://other.example/'])).toEqual([
            { target: 'https://example.com/a', internal: true, anchor: 'Read more', element: 'a', rel: 'nofollow ugc', fragment: 'part', jsOnly: false },
            { target: 'https://other.example/', internal: false, anchor: 'Other', element: 'a', rel: '', fragment: '', jsOnly: true },
        ]);
    });

    it('uses the image alt text when a link has no visible text, else leaves it empty', () => {
        expect(details('<a href="/"><img src="l.png" alt="Logo"></a><a href="/"><img src="l.png"></a><a href="/"><span hidden>x</span></a>').map((l) => l.anchor)).toEqual(['Logo', '', '']);
    });

    it('covers the same links as pageLinks, and limits the length of the anchor', () => {
        const $ = loadHtml(`<body><a href="mailto:a@b.c">m</a><a href="/x">${'long '.repeat(1000)}</a><a>none</a></body>`);
        const links = linkDetails($, 'https://example.com/', new Set());
        expect(links.map((l) => l.target)).toEqual(pageLinks($, 'https://example.com/').internal);
        expect(links[0].anchor).toHaveLength(1000);
    });

    it('survives a link around deeply nested markup', () => {
        expect(details(`<a href="/x">${'<div>'.repeat(20_000)}deep`)[0].anchor).toBe('deep');
    });
});

describe('anchorKind', () => {
    it('finds empty and generic anchor texts, whatever their case, punctuation or arrows', () => {
        expect(anchorKind('')).toBe('empty');
        for (const generic of ['Click here', 'click here!', 'Read more »', 'READ MORE →', 'Learn more...', 'here', '»', '...', 'More info']) {
            expect(anchorKind(generic), generic).toBe('generic');
        }
        for (const descriptive of ['Read more about pricing', 'Pricing plans', 'Contact us', 'Here comes the sun']) {
            expect(anchorKind(descriptive), descriptive).toBe('');
        }
    });

    it('counts a page\'s empty and generic anchors', () => {
        const $ = loadHtml('<body><a href="/a">Click here</a><a href="/b"></a><a href="/c"><img src="x.png"></a><a href="/d"><img src="x.png" alt="Logo"></a><a href="mailto:x@y.z"></a></body>');
        expect(extractSeo($, 'https://example.com/', 200, {})).toMatchObject({ genericAnchorLinks: 1, emptyAnchorLinks: 2 });
    });
});

describe('discoveredUrls', () => {
    const discover = (html: string, headers: Record<string, string> = {}) => discoveredUrls(loadHtml(html), PAGE, headers);

    it('names each kind of <link> in <head>, resolving against <base href>', () => {
        const found = discover(`<html><head>
            <base href="https://example.com/base/">
            <link rel="canonical" href="canon">
            <link rel="alternate" hreflang="de" href="https://example.com/de/">
            <link rel="amphtml" href="amp">
            <link rel="alternate" media="only screen and (max-width: 640px)" href="https://m.example.com/">
            <link rel="next" href="2"><link rel="prev" href="0"><link rel="previous" href="00">
            <link rel="alternate" type="application/rss+xml" href="feed#top">
            <link rel="author" href="/about">
        </head><body></body></html>`);
        expect(found).toEqual([
            { url: 'https://example.com/base/canon', via: 'Canonical' },
            { url: 'https://example.com/de/', via: 'Hreflang' },
            { url: 'https://example.com/base/amp', via: 'AMP' },
            { url: 'https://m.example.com/', via: 'Mobile alternate' },
            { url: 'https://example.com/base/2', via: 'Pagination' },
            { url: 'https://example.com/base/0', via: 'Pagination' },
            { url: 'https://example.com/base/00', via: 'Pagination' },
            { url: 'https://example.com/base/feed', via: 'Link element' },
            { url: 'https://example.com/about', via: 'Link element' },
        ]);
    });

    it('skips resources, aliases, a second canonical, non-http URLs and <link>s outside <head>', () => {
        const found = discover(`<html><head>
            <link rel="canonical" href="/first"><link rel="canonical" href="/second">
            <link rel="shortlink" href="/?p=1"><link rel="search" type="application/opensearchdescription+xml" href="/os.xml">
            <link rel="alternate stylesheet" href="/alt.css">
            <link rel="stylesheet" href="/s.css"><link rel="shortcut icon" href="/f.ico"><link rel="preload" href="/f.woff2" as="font">
            <link rel="preconnect" href="https://cdn.example.com"><link rel="manifest" href="/app.webmanifest">
            <link rel="alternate" href="android-app://com.example/https/example.com/">
            <div></div><link rel="canonical" href="/in-body">
        </head><body></body></html>`);
        expect(found).toEqual([{ url: 'https://example.com/first', via: 'Canonical' }]);
    });

    it('reads the Link header, resolving against the page, not <base href>', () => {
        const found = discover('<html><head><base href="https://other.example/"></head></html>', {
            link: '<canon>; rel="canonical", </de>; rel="alternate"; hreflang="de", </m>; rel=alternate; media="handheld", </2>; rel=next, </app.js>; rel=preload; as=script',
        });
        expect(found).toEqual([
            { url: 'https://example.com/blog/canon', via: 'Canonical' },
            { url: 'https://example.com/de', via: 'Hreflang' },
            { url: 'https://example.com/m', via: 'Mobile alternate' },
            { url: 'https://example.com/2', via: 'Pagination' },
        ]);
    });

    it('finds image map areas and iframes anywhere in the page', () => {
        const found = discover(`<body>
            <map name="m"><area shape="rect" coords="0,0,9,9" href="/area"><area shape="default" href="mailto:a@example.com"></map>
            <iframe src="/frame"></iframe><iframe src="about:blank"></iframe><iframe></iframe>
        </body>`);
        expect(found).toEqual([
            { url: 'https://example.com/area', via: 'Image map' },
            { url: 'https://example.com/frame', via: 'Iframe' },
        ]);
    });
});
