import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrawlOptions, ExternalCheck, PageLink } from '@shared/types';
import { CrawlStore, KEEP_CRAWLS } from '../../src/main/store';
import { makeResult } from '../fixtures';

const U = (path: string) => `https://example.com${path}`;
const options: CrawlOptions = { startUrl: U('/'), maxPages: 10, maxDepth: 2, concurrency: 2, renderJs: false, userAgent: '', checkExternalLinks: false };
const link = (target: string, extra: Partial<PageLink> = {}): PageLink => ({
    target,
    internal: true,
    anchor: 'Link',
    element: 'a',
    rel: '',
    fragment: '',
    jsOnly: false,
    ...extra,
});
const page = (path: string, links: PageLink[] = [], extra = {}) => ({ row: makeResult({ url: U(path), ...extra }), links });

let dir: string;
let store: CrawlStore;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'yaka-store-'));
    store = CrawlStore.create(join(dir, 'crawls'), options);
});
afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

/** Reads the saved file on its own connection, as reopening a crawl would. */
function query(sql: string) {
    const db = new DatabaseSync(store.path, { readOnly: true });
    try {
        return db.prepare(sql).all().map((r) => ({ ...r }));
    } finally {
        db.close();
    }
}

describe('CrawlStore', () => {
    it('lists a page\'s outlinks in page order, with what is known about each target', () => {
        store.addPages([
            page('/', [
                link(U('/missing'), { anchor: 'Gone', rel: 'nofollow', fragment: 'top' }),
                link('https://other.example/', { internal: false, anchor: '', jsOnly: true }),
                link(U('/private')),
            ]),
            page('/missing', [], { status: 404, statusText: 'Not Found' }),
            page('/private', [], { status: null, statusText: 'Blocked by robots.txt' }),
        ]);
        const { total, rows } = store.links(U('/'), 'out', 10);
        expect(total).toBe(3);
        expect(rows[0]).toEqual({
            source: U('/'),
            target: U('/missing'),
            anchor: 'Gone',
            element: 'a',
            rel: 'nofollow',
            fragment: 'top',
            jsOnly: false,
            targetCrawled: true,
            targetChecked: false,
            targetStatus: 404,
            targetStatusText: 'Not Found',
            targetError: null,
        });
        expect(rows[1]).toMatchObject({ target: 'https://other.example/', anchor: '', jsOnly: true, targetCrawled: false, targetStatus: null });
        expect(rows[2]).toMatchObject({ targetCrawled: true, targetStatusText: 'Blocked by robots.txt' });
    });

    it('lists inlinks from every page, repeats included and links to itself left out, up to the limit', () => {
        store.addPages([page('/', [link(U('/a')), link(U('/a'), { anchor: 'Again' })]), page('/a', [link(U('/a'))])]);
        store.addPages([page('/b', [link(U('/a'))])]);
        const { total, rows } = store.links(U('/a'), 'in', 2);
        expect(total).toBe(3);
        expect(rows.map((r) => [r.source, r.anchor])).toEqual([
            [U('/'), 'Link'],
            [U('/'), 'Again'],
        ]);
        expect(store.links(U('/never-seen'), 'in', 10)).toEqual({ total: 0, rows: [] });
    });

    it('finds the sources of 4xx, 5xx and failed URLs, but not of redirects or robots.txt-blocked ones', () => {
        store.addPages([
            page('/', [link(U('/500')), link(U('/404')), link(U('/down')), link(U('/301')), link(U('/private')), link('https://other.example/', { internal: false })]),
            page('/b', [link(U('/404'), { anchor: 'Old page' })]),
            page('/404', [], { status: 404, statusText: 'Not Found' }),
            page('/500', [], { status: 500 }),
            page('/down', [], { status: null, error: 'ECONNRESET' }),
            page('/301', [], { status: 301, redirectUrl: U('/') }),
            page('/private', [], { status: null, statusText: 'Blocked by robots.txt' }),
        ]);
        const broken = store.brokenLinks();
        expect(broken.map((b) => [b.brokenUrl, b.source])).toEqual([
            [U('/404'), U('/')],
            [U('/404'), U('/b')],
            [U('/500'), U('/')],
            [U('/down'), U('/')],
        ]);
        expect(broken[1]).toMatchObject({ status: 404, statusText: 'Not Found', anchor: 'Old page' });
        expect(broken[3].error).toBe('ECONNRESET');
    });

    it('lists anchor texts by use, with their kind, a filter and a search', () => {
        store.addPages([
            page('/', [link(U('/a'), { anchor: 'Read more' }), link(U('/b'), { anchor: 'Read more' }), link(U('/a'), { anchor: '' }), link(U('/a'), { anchor: 'Pricing plans' })]),
            page('/a', [link(U('/b'), { anchor: 'Read more' })]),
        ]);
        const all = store.anchors({ filter: 'all', search: '', limit: 10 });
        expect(all.counts).toEqual({ all: 3, empty: 1, generic: 1 });
        expect(all.rows).toEqual([
            { anchor: 'Read more', kind: 'generic', links: 3, pages: 2, targets: 2 },
            { anchor: '', kind: 'empty', links: 1, pages: 1, targets: 1 },
            { anchor: 'Pricing plans', kind: '', links: 1, pages: 1, targets: 1 },
        ]);
        expect(store.anchors({ filter: 'generic', search: '', limit: 10 }).rows.map((r) => r.anchor)).toEqual(['Read more']);
        const searched = store.anchors({ filter: 'all', search: 'PLAN', limit: 10 });
        expect(searched).toMatchObject({ total: 1, counts: { all: 1, empty: 0, generic: 0 }, rows: [{ anchor: 'Pricing plans' }] });
        expect(store.anchors({ filter: 'all', search: '', limit: 1 })).toMatchObject({ total: 3, rows: [{ anchor: 'Read more' }] });

        const { total, rows } = store.anchorLinks('Read more', 2);
        expect(total).toBe(3);
        expect(rows.map((r) => [r.source, r.target])).toEqual([
            [U('/'), U('/a')],
            [U('/'), U('/b')],
        ]);
        expect(store.anchorLinks('Never used', 10)).toEqual({ total: 0, rows: [] });
    });

    it('lists external URLs with their check results, and adds the broken ones to the broken links', () => {
        const ext = (path: string) => `https://other.example${path}`;
        const out = (path: string, extra: Partial<PageLink> = {}) => link(ext(path), { internal: false, ...extra });
        store.addPages([
            page('/', [out('/ok'), out('/gone', { anchor: 'Old' }), out('/moved'), out('/down'), out('/private'), out('/later'), out('/ok'), link(U('/404'))]),
            page('/b', [out('/ok')]),
            page('/404', [], { status: 404 }),
        ]);
        const check = (path: string, extra: Partial<ExternalCheck>): ExternalCheck => ({
            url: ext(path),
            status: 200,
            statusText: 'OK',
            error: null,
            redirectUrl: null,
            responseTimeMs: 50,
            ...extra,
        });
        store.addExternalChecks([
            check('/ok', {}),
            check('/gone', { status: 410, statusText: 'Gone' }),
            check('/moved', { status: 301, statusText: 'Moved Permanently', redirectUrl: ext('/new') }),
            check('/down', { status: null, statusText: '', error: 'getaddrinfo ENOTFOUND' }),
            check('/private', { status: null, statusText: 'Blocked by robots.txt', responseTimeMs: null }),
        ]);

        const all = store.externalLinks({ filter: 'all', search: '', limit: 10 });
        expect(all.counts).toEqual({ all: 6, ok: 1, redirect: 1, broken: 2, blocked: 1, unchecked: 1 });
        expect(all.rows[0]).toEqual({
            url: ext('/ok'),
            checked: true,
            status: 200,
            statusText: 'OK',
            error: null,
            redirectUrl: null,
            responseTimeMs: 50,
            links: 3,
            pages: 2,
        });
        expect(store.externalLinks({ filter: 'broken', search: '', limit: 10 }).rows.map((r) => r.url)).toEqual([ext('/down'), ext('/gone')]);
        expect(store.externalLinks({ filter: 'unchecked', search: 'LATER', limit: 10 }).rows).toEqual([
            expect.objectContaining({ url: ext('/later'), checked: false, status: null }),
        ]);
        expect(store.externalLinks({ filter: 'redirect', search: '', limit: 10 }).rows[0].redirectUrl).toBe(ext('/new'));

        // The outlinks list shows what each external target answered.
        const outlinks = store.links(U('/'), 'out', 10).rows;
        expect(outlinks[1]).toMatchObject({ targetCrawled: false, targetChecked: true, targetStatus: 410, targetStatusText: 'Gone' });
        expect(outlinks[5]).toMatchObject({ targetChecked: false, targetStatus: null });

        expect(store.brokenLinks().map((b) => [b.type, b.brokenUrl, b.status, b.error])).toEqual([
            ['Internal', U('/404'), 404, null],
            ['External', ext('/down'), null, 'getaddrinfo ENOTFOUND'],
            ['External', ext('/gone'), 410, null],
        ]);
    });

    it('stores a repeated URL and anchor text once', () => {
        store.addPages([page('/', [link(U('/a'))]), page('/a', [link(U('/'))]), page('/b', [link(U('/')), link(U('/a'))])]);
        expect(query('SELECT (SELECT count(*) FROM urls) AS urls, (SELECT count(*) FROM anchors) AS anchors, (SELECT count(*) FROM links) AS links')).toEqual([
            { urls: 3, anchors: 1, links: 4 },
        ]);
    });

    it('saves the whole row, fills in the analysis with its types, and records how the crawl ended', () => {
        const row = makeResult({ url: U('/'), inlinks: null, nearDuplicates: null, closestNearDuplicate: '' });
        store.addPages([{ row, links: [] }]);
        const fields = {
            inlinks: 3,
            uniqueInlinks: 2,
            uniqueJsInlinks: 0,
            percentOfTotal: 66.667,
            linkScore: 100,
            closestNearDuplicate: U('/"quoted"'),
            closestNearDuplicateSimilarity: 95.5,
            nearDuplicates: null,
            brokenExternalOutlinks: 2,
        };
        expect(query('SELECT status FROM crawl')).toEqual([{ status: 'running' }]);
        store.applyAnalysis({ [U('/')]: fields });
        store.applyAnalysis({}); // a crawl stopped before its first page
        store.finish('stopped');

        const [saved] = query('SELECT data FROM pages') as { data: string }[];
        expect(JSON.parse(saved.data)).toEqual({ ...row, ...fields });
        const [crawl] = query('SELECT * FROM crawl') as Record<string, string>[];
        expect(crawl).toMatchObject({ start_url: U('/'), status: 'stopped' });
        expect(JSON.parse(crawl.options)).toEqual(options);
    });

    it('saves none of a batch that fails, and still works afterwards', () => {
        store.addPages([page('/')]);
        // The same page twice breaks the primary key, after /new and its link were added.
        expect(() => store.addPages([page('/new', [link(U('/target'))]), page('/')])).toThrow();
        expect(query('SELECT url FROM urls')).toEqual([{ url: U('/') }]);
        store.addPages([page('/new', [link(U('/target'))])]);
        expect(store.links(U('/target'), 'in', 10).total).toBe(1);
    });

    it(`keeps the ${KEEP_CRAWLS} newest crawls and leaves other files alone`, () => {
        const crawls = join(dir, 'crawls');
        store.close();
        for (let i = 0; i < KEEP_CRAWLS + 2; i++) writeFileSync(join(crawls, `2020-01-${String(i + 10)}T00-00-00-000Z-aaaaaa.db`), '');
        writeFileSync(join(crawls, '2020-01-10T00-00-00-000Z-aaaaaa.db-wal'), '');
        writeFileSync(join(crawls, 'notes.txt'), '');
        const before = store.path;
        store = CrawlStore.create(crawls, options);
        const files = readdirSync(crawls).map((f) => join(crawls, f));
        expect(files.filter((f) => f.endsWith('.db'))).toHaveLength(KEEP_CRAWLS);
        expect(files).toEqual(expect.arrayContaining([store.path, before, join(crawls, 'notes.txt')]));
        expect(files.some((f) => f.includes('2020-01-10'))).toBe(false);
    });
});
