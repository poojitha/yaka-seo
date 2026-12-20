import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExternalCheck } from '@shared/types';
import { checkExternalLinks, type CheckOptions } from '../../src/main/external';

/*
 * An "external" site on 127.0.0.1: the checker doesn't care which host is the crawled one.
 *   /ok 200, /gone 410, /moved 301 -> /ok, /private/* disallowed by robots.txt,
 *   /no-head 405 to HEAD and 200 to GET, /endless 404 to HEAD and a body that never ends to GET.
 */
let server: Server;
let origin: string;
const requests: { method: string; path: string; ua: string }[] = [];

beforeAll(async () => {
    server = createServer((req, res) => {
        const path = req.url ?? '/';
        requests.push({ method: req.method ?? '', path, ua: req.headers['user-agent'] ?? '' });
        const head = req.method === 'HEAD';
        if (path === '/robots.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nDisallow: /private\n');
        if (path === '/ok' || path.startsWith('/private')) return res.writeHead(200).end('ok');
        if (path === '/gone') return res.writeHead(410).end();
        if (path === '/moved') return res.writeHead(301, { location: '/ok' }).end();
        if (path === '/no-head') return res.writeHead(head ? 405 : 200).end();
        if (path === '/endless') {
            if (head) return res.writeHead(404).end();
            res.writeHead(200, { 'content-type': 'video/mp4' });
            const timer = setInterval(() => res.write(Buffer.alloc(1024)), 10);
            res.on('close', () => clearInterval(timer));
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
    server.closeAllConnections();
    server.close();
});

async function check(paths: string[], options: Partial<CheckOptions> = {}) {
    const checks: ExternalCheck[] = [];
    await checkExternalLinks(
        paths.map((p) => (p.startsWith('http') ? p : origin + p)),
        { concurrency: 4, userAgent: '', signal: new AbortController().signal, onCheck: (c) => checks.push(c), ...options },
    );
    return new Map(checks.map((c) => [c.url.replace(origin, ''), c]));
}

describe('checkExternalLinks', () => {
    it('reports each URL once with its status, a redirect with its target, and doesn\'t follow it', async () => {
        requests.length = 0;
        const checks = await check(['/ok', '/gone', '/moved', '/ok']);
        expect(checks.size).toBe(3);
        expect(checks.get('/ok')).toMatchObject({ status: 200, statusText: 'OK', error: null, redirectUrl: null });
        expect(checks.get('/ok')!.responseTimeMs).toBeGreaterThanOrEqual(0);
        expect(checks.get('/gone')).toMatchObject({ status: 410, statusText: 'Gone' });
        expect(checks.get('/moved')).toMatchObject({ status: 301, redirectUrl: `${origin}/ok` });
        expect(requests.filter((r) => r.path === '/ok')).toEqual([expect.objectContaining({ method: 'HEAD' })]);
    });

    it('falls back to GET when HEAD fails, without reading the whole body', async () => {
        const checks = await check(['/no-head', '/endless']);
        expect(checks.get('/no-head')).toMatchObject({ status: 200 });
        expect(checks.get('/endless')).toMatchObject({ status: 200 });
    });

    it('skips URLs robots.txt disallows', async () => {
        requests.length = 0;
        const checks = await check(['/private/page']);
        expect(checks.get('/private/page')).toMatchObject({ status: null, statusText: 'Blocked by robots.txt', error: null });
        expect(requests.map((r) => r.path)).toEqual(['/robots.txt']);
    });

    it('reports a failed request as an error', async () => {
        const checks = await check(['http://nowhere.invalid/']);
        expect(checks.get('http://nowhere.invalid/')).toMatchObject({ status: null, error: expect.stringMatching(/ENOTFOUND|EAI_AGAIN/) });
    });

    it('sends the custom User-Agent', async () => {
        requests.length = 0;
        await check(['/ok'], { userAgent: 'TestBot/1.0' });
        expect(requests.find((r) => r.path === '/ok')?.ua).toBe('TestBot/1.0');
    });

    it('checks nothing more once aborted', async () => {
        const abort = new AbortController();
        abort.abort();
        expect((await check(['/ok', '/gone'], { signal: abort.signal })).size).toBe(0);
    });
});
