import type { AnchorFilter, CrawlOptions, ExternalFilter, LinkDirection, ListQuery } from '@shared/types';

// IPC payloads come from the renderer, so main re-checks them instead of trusting the TypeScript types.

const LIMITS = {
    maxPages: [1, 1_000_000],
    maxDepth: [0, 1000],
    concurrency: [1, 50],
} as const;

const MAX_UA_LENGTH = 1000;
const MAX_LINKS = 1_000_000;
const MAX_SEARCH_LENGTH = 1000;
const ANCHOR_FILTERS: readonly AnchorFilter[] = ['all', 'empty', 'generic'];
const EXTERNAL_FILTERS: readonly ExternalFilter[] = ['all', 'ok', 'redirect', 'broken', 'blocked', 'unchecked'];

function int(value: unknown, name: keyof typeof LIMITS): number {
    const [min, max] = LIMITS[name];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    }
    return value;
}

/** Returns a clean copy of `input`, or throws an Error whose message is safe to show the user. */
export function parseCrawlOptions(input: unknown): CrawlOptions {
    if (typeof input !== 'object' || input === null) throw new Error('Invalid crawl options');
    const o = input as Record<string, unknown>;

    if (typeof o.startUrl !== 'string') throw new Error('startUrl must be a string');
    let url: URL;
    try {
        url = new URL(o.startUrl);
    } catch {
        throw new Error('startUrl is not a valid URL');
    }
    // Playwright would happily open file: and other local schemes.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('startUrl must be an http or https URL');

    if (typeof o.renderJs !== 'boolean') throw new Error('renderJs must be a boolean');

    if (typeof o.checkExternalLinks !== 'boolean') throw new Error('checkExternalLinks must be a boolean');

    if (typeof o.userAgent !== 'string') throw new Error('userAgent must be a string');
    // CR/LF would make every request fail (or inject headers).
    if (/[\x00-\x1f\x7f]/.test(o.userAgent)) throw new Error('userAgent must not contain control characters');
    if (o.userAgent.length > MAX_UA_LENGTH) throw new Error(`userAgent must be at most ${MAX_UA_LENGTH} characters`);

    return {
        startUrl: o.startUrl,
        maxPages: int(o.maxPages, 'maxPages'),
        maxDepth: int(o.maxDepth, 'maxDepth'),
        concurrency: int(o.concurrency, 'concurrency'),
        renderJs: o.renderJs,
        userAgent: o.userAgent,
        checkExternalLinks: o.checkExternalLinks,
    };
}

/** Arguments of a link lookup, or an Error as parseCrawlOptions() throws. */
export function parseLinkQuery(url: unknown, direction: unknown, limit: unknown): { url: string; direction: LinkDirection; limit: number } {
    if (typeof url !== 'string') throw new Error('url must be a string');
    if (direction !== 'in' && direction !== 'out') throw new Error("direction must be 'in' or 'out'");
    return { url, direction, limit: parseLimit(limit) };
}

/** Arguments of an anchor text's link lookup. */
export function parseAnchorLinkQuery(anchor: unknown, limit: unknown): { anchor: string; limit: number } {
    if (typeof anchor !== 'string') throw new Error('anchor must be a string');
    return { anchor, limit: parseLimit(limit) };
}

/** A query of the anchor text or external URL list; `filters` are the allowed filter ids. */
export function parseListQuery<F extends string>(input: unknown, filters: readonly F[]): ListQuery<F> {
    if (typeof input !== 'object' || input === null) throw new Error('Invalid list query');
    const { filter, search, limit } = input as Record<string, unknown>;
    if (!filters.includes(filter as F)) throw new Error(`filter must be one of ${filters.join(', ')}`);
    if (typeof search !== 'string' || search.length > MAX_SEARCH_LENGTH) throw new Error(`search must be a string of at most ${MAX_SEARCH_LENGTH} characters`);
    return { filter: filter as F, search, limit: parseLimit(limit) };
}
export const parseAnchorQuery = (input: unknown) => parseListQuery(input, ANCHOR_FILTERS);
export const parseExternalQuery = (input: unknown) => parseListQuery(input, EXTERNAL_FILTERS);

function parseLimit(limit: unknown): number {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LINKS) {
        throw new Error(`limit must be a whole number from 1 to ${MAX_LINKS}`);
    }
    return limit;
}
