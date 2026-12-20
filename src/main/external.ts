import { STATUS_CODES } from 'node:http';
import { gotScraping, RobotsTxtFile } from 'crawlee';
import type { ExternalCheck } from '@shared/types';
import { resolveUrl } from './extract';

/** Requests to one host at a time, so a page linking 150 URLs on one site doesn't hammer it. */
const PER_HOST = 2;
const TIMEOUT_MS = 15_000;
/** Failures where a GET would fail the same way, so the HEAD isn't retried as one. */
const FINAL_ERROR = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ERR_INVALID_URL|timeout|aborted/i;

export interface CheckOptions {
    concurrency: number;
    /** '' sends got-scraping's generated browser headers, as the crawl does. */
    userAgent: string;
    signal: AbortSignal;
    /** Called once per URL as its check finishes; not for URLs the abort cut off. */
    onCheck: (check: ExternalCheck) => void;
}

/**
 * Requests each URL once: HEAD, then GET if the HEAD failed or answered 4xx/5xx (many servers mishandle HEAD). A URL
 * its host's robots.txt disallows isn't requested. Redirects aren't followed: a 3xx is the answer, with its Location.
 * Resolves when every URL is checked or `signal` aborts.
 */
export async function checkExternalLinks(urls: string[], options: CheckOptions): Promise<void> {
    const byHost = new Map<string, string[]>();
    for (const url of new Set(urls)) {
        let host: string;
        try {
            host = new URL(url).host;
        } catch {
            continue;
        }
        byHost.set(host, [...(byHost.get(host) ?? []), url]);
    }
    const slot = limiter(options.concurrency);
    const robots = new RobotsCache(options.signal);

    await Promise.all(
        [...byHost.values()].map(async (queue) => {
            // Each host runs up to PER_HOST lanes, all sharing the overall concurrency limit.
            const lane = async () => {
                for (let url = queue.shift(); url !== undefined && !options.signal.aborted; url = queue.shift()) {
                    const check = await slot(() => checkUrl(url!, robots, options));
                    if (check && !options.signal.aborted) options.onCheck(check);
                }
            };
            await Promise.all(Array.from({ length: Math.min(PER_HOST, queue.length) }, lane));
        }),
    );
}

async function checkUrl(url: string, robots: RobotsCache, options: CheckOptions): Promise<ExternalCheck | null> {
    if (options.signal.aborted) return null;
    if (!(await robots.allows(url))) {
        return { url, status: null, statusText: 'Blocked by robots.txt', error: null, redirectUrl: null, responseTimeMs: null };
    }
    const started = Date.now();
    let answer = await request(url, 'HEAD', options);
    if ('error' in answer ? !FINAL_ERROR.test(answer.error) : answer.status >= 400) answer = await request(url, 'GET', options);
    if (options.signal.aborted) return null;
    const responseTimeMs = Date.now() - started;
    if ('error' in answer) return { url, status: null, statusText: '', error: answer.error, redirectUrl: null, responseTimeMs };
    const location = answer.status >= 300 && answer.status < 400 ? answer.location : '';
    return {
        url,
        status: answer.status,
        statusText: answer.statusText || STATUS_CODES[answer.status] || '',
        error: null,
        redirectUrl: location ? resolveUrl(location, url) ?? location : null,
        responseTimeMs,
    };
}

type Answer = { status: number; statusText: string; location: string } | { error: string };

/** One request, ended as soon as the headers arrive: only the status matters, and a GET may be a video. */
async function request(url: string, method: 'HEAD' | 'GET', options: CheckOptions): Promise<Answer> {
    try {
        // Awaited: Crawlee's gotScraping loads got-scraping on its first call, which returns a promise of the stream.
        const stream = (await gotScraping({
            url,
            method,
            isStream: true,
            followRedirect: false,
            throwHttpErrors: false,
            retry: { limit: 0 },
            timeout: { request: TIMEOUT_MS },
            signal: options.signal,
            ...(options.userAgent && { headers: { 'user-agent': options.userAgent } }),
        })) as unknown as NodeJS.ReadableStream & { destroy(): void };
        // got can emit more than one error (another after the stream is destroyed); only the first is the answer.
        stream.on('error', () => {});
        const response = await new Promise<{ statusCode: number; statusMessage?: string; headers: Record<string, string | string[] | undefined> }>(
            (resolveResponse, reject) => {
                stream.once('response', resolveResponse);
                stream.once('error', reject);
            },
        );
        stream.destroy();
        const location = response.headers.location;
        return { status: response.statusCode, statusText: response.statusMessage ?? '', location: (Array.isArray(location) ? location[0] : location) ?? '' };
    } catch (err) {
        return { error: (err as Error).message };
    }
}

/** Each host's robots.txt, fetched once. One that can't be fetched allows everything, as a missing one does. */
class RobotsCache {
    private readonly files = new Map<string, Promise<RobotsTxtFile | null>>();

    constructor(private readonly signal: AbortSignal) {}

    async allows(url: string): Promise<boolean> {
        const origin = new URL(url).origin;
        let file = this.files.get(origin);
        if (!file) {
            file = RobotsTxtFile.find(url, undefined, { signal: this.signal, timeoutMillis: TIMEOUT_MS }).catch(() => null);
            this.files.set(origin, file);
        }
        return (await file)?.isAllowed(url) ?? true;
    }
}

/** Runs at most `n` of the given tasks at a time. */
function limiter(n: number) {
    let running = 0;
    const waiting: (() => void)[] = [];
    return async <T>(task: () => Promise<T>): Promise<T> => {
        // A finished task hands its slot straight to the next waiter, so a new caller can't take it in between.
        if (running >= n) await new Promise<void>((r) => waiting.push(r));
        else running++;
        try {
            return await task();
        } finally {
            const next = waiting.shift();
            if (next) next();
            else running--;
        }
    };
}
