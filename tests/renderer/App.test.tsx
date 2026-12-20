import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { CrawlAnalysis, CrawlProgress, LinkRow, PageResult, ScreamingApi } from '@shared/types';
import { makeResult } from '../fixtures';
import { App } from '../../src/renderer/src/App';

let emitResults: (rows: PageResult[]) => void;
let emitProgress: (p: CrawlProgress) => void;
let emitAnalysis: (a: CrawlAnalysis) => void;
let api: { [K in keyof ScreamingApi]: ReturnType<typeof vi.fn> };

beforeEach(() => {
    api = {
        startCrawl: vi.fn().mockResolvedValue(undefined),
        stopCrawl: vi.fn().mockResolvedValue(undefined),
        exportCsv: vi.fn().mockResolvedValue('C:/out.csv'),
        exportBrokenLinks: vi.fn().mockResolvedValue('C:/broken.csv'),
        getLinks: vi.fn().mockResolvedValue({ total: 0, rows: [] }),
        getAnchorLinks: vi.fn().mockResolvedValue({ total: 0, rows: [] }),
        getAnchors: vi.fn().mockResolvedValue({ total: 0, rows: [], counts: { all: 0, empty: 0, generic: 0 } }),
        getExternalLinks: vi.fn().mockResolvedValue({ total: 0, rows: [], counts: { all: 0, ok: 0, redirect: 0, broken: 0, blocked: 0, unchecked: 0 } }),
        onResults: vi.fn((cb) => {
            emitResults = cb;
            return () => {};
        }),
        onProgress: vi.fn((cb) => {
            emitProgress = cb;
            return () => {};
        }),
        onAnalysis: vi.fn((cb) => {
            emitAnalysis = cb;
            return () => {};
        }),
    };
    (window as unknown as { api: ScreamingApi }).api = api as unknown as ScreamingApi;
});

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

/** Fill in a URL, press Start, and simulate main reporting some pages. */
async function startCrawl(url = 'https://example.com/') {
    fireEvent.change(field('Website URL'), { target: { value: url } });
    await act(async () => click('Start'));
    act(() => emitProgress({ status: 'running', crawled: 0 }));
}

const pages = [
    makeResult({ url: 'https://example.com/', title: 'Home' }),
    makeResult({ url: 'https://example.com/missing', status: 404, indexable: false, indexabilityReason: 'Status 404' }),
    makeResult({ url: 'https://example.com/no-title', title: '', titleLength: 0 }),
];

describe('App', () => {
    it('opens on the start screen with default settings (Render JavaScript on)', () => {
        render(<App />);
        expect(screen.getByRole('heading', { name: 'Yaka|SEO' })).toBeTruthy();
        expect(field('Max pages').value).toBe('500');
        expect(field('Depth').value).toBe('10');
        expect(field('Threads').value).toBe('10');
        expect(field('Render JavaScript').checked).toBe(true);
        expect(screen.queryByText('Export CSV')).toBeNull();
    });

    it('Start sends the options to main and shows the crawling screen with the latest URL', async () => {
        render(<App />);
        await startCrawl();
        expect(api.startCrawl).toHaveBeenCalledWith({ startUrl: 'https://example.com/', maxPages: 500, maxDepth: 10, concurrency: 10, renderJs: true, userAgent: '', checkExternalLinks: true });
        expect(screen.getByRole('heading').textContent).toBe('Crawling…');

        act(() => emitResults(pages.slice(0, 2)));
        expect(screen.getByText('https://example.com/missing')).toBeTruthy();
        expect(screen.getByText('2 pages crawled (max 500)')).toBeTruthy();

        act(() => emitProgress({ status: 'finished', crawled: 2 }));
        expect(screen.getByRole('heading').textContent).toBe('Crawl complete');
    });

    it('Stop on the crawling screen asks main to stop', async () => {
        render(<App />);
        await startCrawl();
        await act(async () => click('Stop'));
        expect(api.stopCrawl).toHaveBeenCalledOnce();
        expect(screen.getByRole('button', { name: 'Stopping…' })).toBeTruthy();
    });

    it('closing the crawling screen after the crawl finished does not stop anything', async () => {
        render(<App />);
        await startCrawl();
        act(() => emitProgress({ status: 'finished', crawled: 0 }));
        await act(async () => click('Close'));
        expect(api.stopCrawl).not.toHaveBeenCalled();
        expect(screen.getByText('Export CSV')).toBeTruthy();
    });

    it('View results shows the results table, with filters, counts and search', async () => {
        render(<App />);
        await startCrawl();
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');

        const allTab = screen.getByRole('button', { name: /^All/ });
        expect(allTab.textContent).toBe('All URLs 3');
        expect(screen.getByRole('button', { name: /4xx/ }).textContent).toContain('1');

        click('4xx / 5xx / Failed 1');
        expect(screen.queryByText('https://example.com/no-title')).toBeNull();
        expect(screen.getByText('https://example.com/missing', { selector: '.cell' })).toBeTruthy();

        fireEvent.click(allTab);
        fireEvent.change(screen.getByPlaceholderText('Search URL or title…'), { target: { value: 'home' } });
        expect(screen.getAllByText(/https:\/\/example\.com/, { selector: '.row:not(.header) .cell:nth-child(2)' })).toHaveLength(1);
    });

    it('Dashboard summarises the crawl, and clicking an issue opens the table filtered to it', async () => {
        render(<App />);
        await startCrawl();
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');
        click('Dashboard');

        expect(screen.getByRole('heading', { name: 'Status codes' })).toBeTruthy();
        expect(screen.getByText('2xx Success')).toBeTruthy();
        expect(screen.getByText('4xx Client error')).toBeTruthy();
        // The URL table is replaced while the dashboard is shown.
        expect(screen.queryByPlaceholderText('Search URL or title…')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: /^Title missing/ }));
        expect(screen.getByRole('button', { name: 'Dashboard' })).toBeTruthy();
        expect(screen.getAllByText(/https:\/\/example\.com/, { selector: '.row:not(.header) .cell:nth-child(2)' }).map((c) => c.textContent)).toEqual([
            'https://example.com/no-title',
        ]);
    });

    it('selecting a row shows its details', async () => {
        render(<App />);
        await startCrawl();
        act(() => emitResults(pages));
        click('Show live results');
        fireEvent.click(screen.getByText('Home', { selector: '.cell' }));
        expect(screen.getByText('indexabilityReason', { selector: 'dt' })).toBeTruthy();
    });

    it('merges the post-crawl analysis into the rows and the open details panel', async () => {
        render(<App />);
        await startCrawl();
        const live = pages.map((p) => ({ ...p, inlinks: null, linkScore: null }));
        act(() => emitResults(live));
        click('Show live results');
        fireEvent.click(screen.getByText('Home', { selector: '.cell' }));
        const detail = (name: string) => screen.getByText(name, { selector: 'dt' }).nextElementSibling!.textContent;
        expect(detail('linkScore')).toBe('');

        const { url, ...rest } = makeResult({ url: 'https://example.com/', inlinks: 7, linkScore: 100 });
        const fields = { inlinks: rest.inlinks, uniqueInlinks: 2, uniqueJsInlinks: 0, percentOfTotal: 66.667, linkScore: rest.linkScore, closestNearDuplicate: '', closestNearDuplicateSimilarity: null, nearDuplicates: 0, brokenExternalOutlinks: 0 };
        act(() => emitAnalysis({ [url]: fields }));
        expect(detail('linkScore')).toBe('100');
        expect(detail('inlinks')).toBe('7');
    });

    describe('links in the details panel', () => {
        const link = (extra: Partial<LinkRow>): LinkRow => ({
            source: 'https://example.com/',
            target: 'https://example.com/missing',
            anchor: 'Read more',
            element: 'a',
            rel: '',
            fragment: '',
            jsOnly: false,
            targetCrawled: true,
            targetChecked: false,
            targetStatus: 404,
            targetStatusText: 'Not Found',
            targetError: null,
            ...extra,
        });
        const tab = (name: RegExp) => act(async () => fireEvent.click(screen.getByRole('tab', { name })));

        async function openHome() {
            render(<App />);
            await startCrawl();
            act(() => {
                emitResults(pages);
                emitProgress({ status: 'finished', crawled: 3 });
            });
            click('View results');
            fireEvent.click(screen.getByText('Home', { selector: '.cell' }));
        }

        it('lists outlinks with their target status, and a crawled target opens on click', async () => {
            api.getLinks.mockResolvedValue({
                total: 2,
                rows: [link({ rel: 'nofollow' }), link({ target: 'https://other.example/', anchor: '', targetCrawled: false, targetStatus: null, targetStatusText: '' })],
            });
            await openHome();
            await tab(/^Outlinks \(4\)/);
            expect(api.getLinks).toHaveBeenCalledWith('https://example.com/', 'out', 500);
            expect(screen.getByText('404 Not Found')).toBeTruthy();
            expect(screen.getByText('nofollow')).toBeTruthy();
            expect(screen.getByText('Not crawled')).toBeTruthy();
            expect(screen.queryByRole('button', { name: 'https://other.example/' })).toBeNull();

            // The tab stays open on the newly selected page.
            await act(async () => click('https://example.com/missing'));
            expect(api.getLinks).toHaveBeenLastCalledWith('https://example.com/missing', 'out', 500);
        });

        it('lists inlinks and loads more on request', async () => {
            api.getLinks.mockResolvedValue({ total: 501, rows: Array.from({ length: 500 }, () => link({})) });
            await openHome();
            await tab(/^Inlinks \(5\)/);
            expect(screen.getByText(/Showing 500 of 501/)).toBeTruthy();
            await act(async () => click('Show more'));
            expect(api.getLinks).toHaveBeenLastCalledWith('https://example.com/', 'in', 1000);
        });

        it('shows why links could not be read', async () => {
            api.getLinks.mockRejectedValue(new Error("Error invoking remote method 'crawl:links': Error: Links can't be saved: disk full"));
            await openHome();
            await tab(/^Inlinks/);
            expect(screen.getByText("Links can't be saved: disk full")).toBeTruthy();
        });
    });

    it('offers the broken-link export only when something is broken', async () => {
        render(<App />);
        await startCrawl();
        act(() => emitResults([pages[0]]));
        click('Show live results');
        expect(screen.queryByRole('button', { name: 'Export broken links' })).toBeNull();

        act(() => emitResults([pages[1]]));
        api.exportBrokenLinks.mockRejectedValue(new Error("Error invoking remote method 'export:broken-links': Error: No links to broken URLs were found"));
        await act(async () => click('Export broken links'));
        expect(screen.getByText('Export failed: No links to broken URLs were found')).toBeTruthy();
    });

    it('offers the broken-link export for broken external links too', async () => {
        render(<App />);
        await startCrawl();
        act(() => emitResults([makeResult({ url: 'https://example.com/', brokenExternalOutlinks: 1 })]));
        click('Show live results');
        expect(screen.getByRole('button', { name: 'Export broken links' })).toBeTruthy();
    });

    it('Links view lists anchor texts and external URLs, with the links behind each', async () => {
        api.getAnchors.mockResolvedValue({
            total: 2,
            counts: { all: 2, empty: 0, generic: 1 },
            rows: [
                { anchor: 'Read more', kind: 'generic', links: 12, pages: 4, targets: 6 },
                { anchor: 'Pricing', kind: '', links: 1, pages: 1, targets: 1 },
            ],
        });
        const anchorLink: LinkRow = {
            source: 'https://example.com/',
            target: 'https://example.com/blog/1',
            anchor: 'Read more',
            element: 'a',
            rel: '',
            fragment: '',
            jsOnly: false,
            targetCrawled: false,
            targetChecked: false,
            targetStatus: null,
            targetStatusText: '',
            targetError: null,
        };
        api.getAnchorLinks.mockResolvedValue({ total: 1, rows: [anchorLink] });
        api.getExternalLinks.mockResolvedValue({
            total: 1,
            counts: { all: 1, ok: 0, redirect: 0, broken: 1, blocked: 0, unchecked: 0 },
            rows: [{ url: 'https://other.example/gone', checked: true, status: 404, statusText: 'Not Found', error: null, redirectUrl: null, responseTimeMs: 20, links: 2, pages: 1 }],
        });
        render(<App />);
        await startCrawl();
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');
        await act(async () => click('Links'));
        expect(api.getAnchors).toHaveBeenCalledWith({ filter: 'all', search: '', limit: 500 });
        expect(screen.getByText('Non-descriptive')).toBeTruthy();
        expect(screen.getByRole('option', { name: 'Non-descriptive (1)' })).toBeTruthy();

        await act(async () => fireEvent.click(screen.getByText('Read more')));
        expect(api.getAnchorLinks).toHaveBeenCalledWith('Read more', 500);
        expect(screen.getByText('Not crawled')).toBeTruthy();

        await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'External links' })));
        expect(screen.getByText('404 Not Found')).toBeTruthy();
        api.getLinks.mockResolvedValue({ total: 1, rows: [{ ...anchorLink, target: 'https://other.example/gone', anchor: 'Old page' }] });
        await act(async () => fireEvent.click(screen.getByText('https://other.example/gone')));
        expect(api.getLinks).toHaveBeenCalledWith('https://other.example/gone', 'in', 500);
        expect(screen.getByText('Old page')).toBeTruthy();

        // A page in the link lists opens in the results table, selected.
        await act(async () => click('https://example.com/'));
        expect(screen.getByRole('button', { name: 'Links' })).toBeTruthy();
        expect(screen.getByRole('tab', { name: 'Details' })).toBeTruthy();
    });

    it('Export CSV sends the visible rows to main', async () => {
        render(<App />);
        await startCrawl();
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');
        click('4xx / 5xx / Failed 1');
        await act(async () => click('Export CSV'));
        expect(api.exportCsv).toHaveBeenCalledWith([pages[1]]);
    });

    it('the results toolbar shows Stop while running and New crawl when done', async () => {
        render(<App />);
        await startCrawl();
        click('Show live results');
        expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'New crawl' })).toBeNull();

        act(() => emitProgress({ status: 'finished', crawled: 0 }));
        expect(screen.getByRole('button', { name: 'New crawl' })).toBeTruthy();
    });

    it('New crawl reopens setup with the last settings, and a new crawl clears old results', async () => {
        render(<App />);
        fireEvent.change(field('Depth'), { target: { value: '3' } });
        await startCrawl('https://first.example/');
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');
        click('New crawl');

        expect(field('Website URL').value).toBe('https://first.example/');
        expect(field('Depth').value).toBe('3');

        await startCrawl('https://second.example/');
        expect(screen.getByText('0 pages crawled (max 500)')).toBeTruthy();
    });

    it('closing the start screen returns to the previous results', async () => {
        render(<App />);
        await startCrawl();
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');
        click('New crawl');
        click('Close');
        expect(screen.getByRole('button', { name: /^All/ }).textContent).toBe('All URLs 3');
        expect(api.startCrawl).toHaveBeenCalledOnce();
    });

    it('shows a crawl error in the status bar', async () => {
        render(<App />);
        await startCrawl();
        click('Show live results');
        act(() => emitProgress({ status: 'error', crawled: 0, message: 'Browser crashed' }));
        expect(screen.getByText('Browser crashed')).toBeTruthy();
        expect(screen.getByText('ERROR')).toBeTruthy();
    });

    it('shows main rejecting the start as a failed crawl, without the IPC prefix', async () => {
        api.startCrawl.mockRejectedValue(new Error("Error invoking remote method 'crawl:start': Error: startUrl must be an http or https URL"));
        render(<App />);
        fireEvent.change(field('Website URL'), { target: { value: 'ftp://example.com/' } });
        await act(async () => click('Start'));
        expect(screen.getByRole('heading').textContent).toBe('Crawl failed');
        expect(screen.getByText('startUrl must be an http or https URL')).toBeTruthy();
    });

    it('shows an export failure in the status bar', async () => {
        api.exportCsv.mockRejectedValue(new Error("Error invoking remote method 'export:csv': Error: EACCES: permission denied"));
        render(<App />);
        await startCrawl();
        act(() => {
            emitResults(pages);
            emitProgress({ status: 'finished', crawled: 3 });
        });
        click('View results');
        await act(async () => click('Export CSV'));
        expect(screen.getByText('Export failed: EACCES: permission denied')).toBeTruthy();
    });

    it('after a stop, the results toolbar offers New crawl and the status bar says STOPPED', async () => {
        render(<App />);
        await startCrawl();
        click('Show live results');
        act(() => emitProgress({ status: 'stopped', crawled: 0 }));
        expect(screen.getByRole('button', { name: 'New crawl' })).toBeTruthy();
        expect(screen.getByText('STOPPED')).toBeTruthy();
    });
});
