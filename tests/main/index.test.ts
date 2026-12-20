import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrawlAnalysis, CrawlOptions, CrawlProgress, ExternalCheck, LinkList, PageLink, PageResult } from '@shared/types';
import { makeResult } from '../fixtures';

/** Stands in for Electron's userData, where crawl databases are written. */
const userData = mkdtempSync(join(tmpdir(), 'yaka-userdata-'));

// --- Electron and SiteCrawler are replaced so the IPC layer can be tested on its own. ---

const electron = vi.hoisted(() => {
    const handlers = new Map<string, (event: unknown, ...args: any[]) => unknown>();
    const sent: { channel: string; payload: any }[] = [];
    return {
        handlers,
        sent,
        windows: [] as any[],
        appListeners: new Map<string, () => unknown>(),
        showSaveDialog: vi.fn(),
    };
});

vi.mock('electron', () => {
    class BrowserWindow {
        static getAllWindows = () => [];
        options: unknown;
        webContents = {
            send: (channel: string, payload: unknown) => electron.sent.push({ channel, payload }),
            mainFrame: {},
            listeners: new Map<string, (...args: any[]) => unknown>(),
            on(name: string, fn: (...args: any[]) => unknown) {
                this.listeners.set(name, fn);
            },
            windowOpenHandler: null as null | (() => unknown),
            setWindowOpenHandler(fn: () => unknown) {
                this.windowOpenHandler = fn;
            },
        };
        constructor(options: unknown) {
            this.options = options;
            electron.windows.push(this);
        }
        loadURL() {}
        loadFile() {}
        on() {}
    }
    return {
        app: { getPath: () => userData, whenReady: () => Promise.resolve(), on: (name: string, fn: () => unknown) => electron.appListeners.set(name, fn), quit: () => {} },
        BrowserWindow,
        dialog: { showSaveDialog: electron.showSaveDialog },
        ipcMain: { handle: (channel: string, fn: any) => electron.handlers.set(channel, fn) },
    };
});

const crawlerMock = vi.hoisted(() => ({
    isRunning: false,
    run: vi.fn<
        (
            options: CrawlOptions,
            onPage: (r: PageResult, links: PageLink[]) => void,
            onExternal: (check: ExternalCheck | null, checked: number, total: number) => void,
        ) => Promise<CrawlAnalysis>
    >(),
    stop: vi.fn(),
    teardown: vi.fn(),
}));

vi.mock('../../src/main/crawler', () => ({
    SiteCrawler: class {
        get isRunning() {
            return crawlerMock.isRunning;
        }
        run = crawlerMock.run;
        stop = crawlerMock.stop;
        teardown = crawlerMock.teardown;
    },
}));

const win = () => electron.windows[0];
/** Calls a handler as if from our window's top frame, which is the only sender main accepts. */
const invoke = (channel: string, ...args: unknown[]) => {
    const sender = win().webContents;
    return electron.handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args);
};
const progressEvents = () => electron.sent.filter((m) => m.channel === 'crawl:progress').map((m) => m.payload as CrawlProgress);
const resultBatches = () => electron.sent.filter((m) => m.channel === 'crawl:results').map((m) => m.payload as PageResult[]);
const options: CrawlOptions = { startUrl: 'https://example.com/', maxPages: 10, maxDepth: 2, concurrency: 2, renderJs: false, userAgent: '', checkExternalLinks: false };

beforeAll(async () => {
    await import('../../src/main/index');
    // createWindow() runs after app.whenReady() resolves.
    await vi.waitFor(() => expect(electron.handlers.size).toBeGreaterThan(0));
});

afterAll(async () => {
    // Closes the last crawl's database, which Windows otherwise won't delete.
    await electron.appListeners.get('window-all-closed')!();
    rmSync(userData, { recursive: true, force: true });
});

beforeEach(() => {
    vi.useFakeTimers();
    electron.sent.length = 0;
    crawlerMock.isRunning = false;
    crawlerMock.run.mockReset();
    crawlerMock.stop.mockReset();
    electron.showSaveDialog.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('main process IPC', () => {
    it('points Crawlee storage at userData, not the working directory', () => {
        expect(process.env.CRAWLEE_STORAGE_DIR).toBe(join(userData, 'crawlee-storage'));
    });

    it('crawl:start reports running, streams results in 250 ms batches, then sends the analysis and reports finished', async () => {
        let onPage!: (r: PageResult, links: PageLink[]) => void;
        let finish!: (analysis: CrawlAnalysis) => void;
        crawlerMock.run.mockImplementation((_opts, cb) => {
            onPage = cb;
            return new Promise<CrawlAnalysis>((r) => (finish = r));
        });

        await invoke('crawl:start', options);
        expect(crawlerMock.run).toHaveBeenCalledWith(options, expect.any(Function), expect.any(Function));
        expect(progressEvents()).toEqual([{ status: 'running', crawled: 0 }]);

        onPage(makeResult({ url: 'https://example.com/1' }), []);
        onPage(makeResult({ url: 'https://example.com/2' }), []);
        expect(resultBatches()).toHaveLength(0); // buffered, not sent per page

        await vi.advanceTimersByTimeAsync(250);
        expect(resultBatches()).toEqual([[expect.objectContaining({ url: 'https://example.com/1' }), expect.objectContaining({ url: 'https://example.com/2' })]]);
        expect(progressEvents().at(-1)).toEqual({ status: 'running', crawled: 2 });

        await vi.advanceTimersByTimeAsync(1000);
        expect(resultBatches()).toHaveLength(1); // nothing new, nothing sent

        onPage(makeResult({ url: 'https://example.com/3' }), []);
        const { inlinks, uniqueInlinks, uniqueJsInlinks, percentOfTotal, linkScore, closestNearDuplicate, closestNearDuplicateSimilarity, nearDuplicates, brokenExternalOutlinks } =
            makeResult();
        const analysis: CrawlAnalysis = {
            'https://example.com/1': { inlinks, uniqueInlinks, uniqueJsInlinks, percentOfTotal, linkScore, closestNearDuplicate, closestNearDuplicateSimilarity, nearDuplicates, brokenExternalOutlinks },
        };
        finish(analysis);
        await vi.runOnlyPendingTimersAsync();

        // Last page is flushed immediately on completion, then the analysis, then 'finished'.
        expect(resultBatches().at(-1)).toEqual([expect.objectContaining({ url: 'https://example.com/3' })]);
        expect(electron.sent.slice(-4).map((m) => m.channel)).toEqual(['crawl:results', 'crawl:progress', 'crawl:analysis', 'crawl:progress']);
        expect(electron.sent.find((m) => m.channel === 'crawl:analysis')!.payload).toEqual(analysis);
        expect(progressEvents().at(-1)).toEqual({ status: 'finished', crawled: 3 });
        expect(vi.getTimerCount()).toBe(0); // flush interval cleared
    });

    it('crawl:start does not wait for the crawl to finish', async () => {
        crawlerMock.run.mockReturnValue(new Promise(() => {}));
        await expect(invoke('crawl:start', options)).resolves.toBeUndefined();
    });

    it('crawl:start reports an error with the crawled count and message when the crawl fails', async () => {
        let onPage!: (r: PageResult, links: PageLink[]) => void;
        let fail!: (e: Error) => void;
        crawlerMock.run.mockImplementation((_opts, cb) => {
            onPage = cb;
            return new Promise<CrawlAnalysis>((_r, reject) => (fail = reject));
        });

        await invoke('crawl:start', options);
        onPage(makeResult(), []);
        fail(new Error('Browser crashed'));
        await vi.runOnlyPendingTimersAsync();

        expect(resultBatches()).toHaveLength(1);
        expect(progressEvents().at(-1)).toEqual({ status: 'error', crawled: 1, message: 'Browser crashed' });
    });

    it('crawl:start is rejected while a crawl is running', async () => {
        crawlerMock.isRunning = true;
        await expect(invoke('crawl:start', options)).rejects.toThrow('A crawl is already running');
        expect(crawlerMock.run).not.toHaveBeenCalled();
    });

    it('crawl:stop asks the crawler to stop gracefully, reports stopping, then stopped', async () => {
        let finish!: () => void;
        crawlerMock.run.mockImplementation(() => new Promise<CrawlAnalysis>((r) => (finish = () => r({}))));
        await invoke('crawl:start', options);

        await invoke('crawl:stop');
        await invoke('crawl:stop'); // a second click doesn't stop twice
        expect(crawlerMock.stop).toHaveBeenCalledOnce();
        expect(progressEvents().at(-1)).toEqual({ status: 'stopping', crawled: 0 });

        finish();
        await vi.runOnlyPendingTimersAsync();
        expect(progressEvents().at(-1)).toEqual({ status: 'stopped', crawled: 0 });
    });

    it('crawl:stop does nothing when no crawl is running', async () => {
        await invoke('crawl:stop');
        expect(crawlerMock.stop).not.toHaveBeenCalled();
        expect(progressEvents()).toEqual([]);
    });

    it('rejects calls that do not come from the app window', async () => {
        const handler = electron.handlers.get('crawl:start')!;
        const foreign = { mainFrame: {} };
        await expect(handler({ sender: foreign, senderFrame: foreign.mainFrame }, options)).rejects.toThrow('unexpected sender');
        // A subframe of our own window isn't trusted either.
        await expect(handler({ sender: win().webContents, senderFrame: {} }, options)).rejects.toThrow('unexpected sender');
        expect(crawlerMock.run).not.toHaveBeenCalled();
    });

    it('crawl:start validates options before crawling', async () => {
        await expect(invoke('crawl:start', { ...options, startUrl: 'file:///C:/Windows/win.ini' })).rejects.toThrow('http or https');
        await expect(invoke('crawl:start', { ...options, maxPages: Number.NaN })).rejects.toThrow('maxPages');
        await expect(invoke('crawl:start', { ...options, userAgent: 'Bot\r\nX-Evil: 1' })).rejects.toThrow('control characters');
        expect(crawlerMock.run).not.toHaveBeenCalled();
        expect(progressEvents()).toEqual([]);
    });

    it('the window is sandboxed and cannot open popups or navigate away', () => {
        expect(win().options.webPreferences).toMatchObject({ contextIsolation: true, sandbox: true });
        expect(win().webContents.windowOpenHandler()).toEqual({ action: 'deny' });
        const event = { preventDefault: vi.fn() };
        win().webContents.listeners.get('will-navigate')(event, 'https://evil.example/');
        expect(event.preventDefault).toHaveBeenCalled();
    });

    describe('stored links', () => {
        const link: PageLink = { target: 'https://example.com/gone', internal: true, anchor: 'Gone', element: 'a', rel: '', fragment: '', jsOnly: false };

        /** Runs a crawl of a page linking to a 404 to its end. */
        async function crawl() {
            crawlerMock.run.mockImplementation(async (_opts, cb) => {
                cb(makeResult({ url: 'https://example.com/' }), [link]);
                cb(makeResult({ url: 'https://example.com/gone', status: 404 }), []);
                return {};
            });
            await invoke('crawl:start', options);
            await vi.runOnlyPendingTimersAsync();
        }

        it('crawl:links answers from the last crawl, and a new crawl starts empty', async () => {
            await crawl();
            expect(progressEvents().at(-1)).toEqual({ status: 'finished', crawled: 2 });
            const list = (await invoke('crawl:links', 'https://example.com/gone', 'in', 10)) as LinkList;
            expect(list).toMatchObject({ total: 1, rows: [{ source: 'https://example.com/', anchor: 'Gone', targetStatus: 404 }] });

            crawlerMock.run.mockResolvedValue({});
            await invoke('crawl:start', options);
            expect(await invoke('crawl:links', 'https://example.com/gone', 'in', 10)).toEqual({ total: 0, rows: [] });
        });

        it('crawl:links validates its arguments and sender', () => {
            expect(() => invoke('crawl:links', 1, 'in', 10)).toThrow('url');
            expect(() => invoke('crawl:links', 'https://example.com/', 'both', 10)).toThrow('direction');
            expect(() => invoke('crawl:links', 'https://example.com/', 'in', 0)).toThrow('limit');
            expect(() => electron.handlers.get('crawl:links')!({ sender: {}, senderFrame: {} }, 'x', 'in', 1)).toThrow('unexpected sender');
        });

        it('saves external link checks as they come, reports their progress, and answers anchor and external queries', async () => {
            const external: PageLink = { ...link, target: 'https://other.example/x', internal: false, anchor: 'Click here' };
            let onExternal!: (check: ExternalCheck | null, checked: number, total: number) => void;
            let finish!: (analysis: CrawlAnalysis) => void;
            crawlerMock.run.mockImplementation((_opts, onPage, cb) => {
                onPage(makeResult({ url: 'https://example.com/' }), [link, external]);
                onExternal = cb;
                return new Promise<CrawlAnalysis>((r) => (finish = r));
            });
            await invoke('crawl:start', { ...options, checkExternalLinks: true });
            await vi.advanceTimersByTimeAsync(250);
            onExternal(null, 0, 1);
            expect(progressEvents().at(-1)).toEqual({ status: 'running', crawled: 1, external: { checked: 0, total: 1 } });
            onExternal({ url: external.target, status: 500, statusText: 'Internal Server Error', error: null, redirectUrl: null, responseTimeMs: 9 }, 1, 1);
            await vi.advanceTimersByTimeAsync(250);
            expect(progressEvents().at(-1)).toEqual({ status: 'running', crawled: 1, external: { checked: 1, total: 1 } });

            const query = { filter: 'broken', search: '', limit: 10 };
            expect(await invoke('crawl:external-links', query)).toMatchObject({ total: 1, rows: [{ url: external.target, status: 500, links: 1 }] });
            expect(await invoke('crawl:anchors', { ...query, filter: 'generic' })).toMatchObject({ total: 1, rows: [{ anchor: 'Click here', kind: 'generic' }] });
            expect(await invoke('crawl:anchor-links', 'Click here', 10)).toMatchObject({ total: 1, rows: [{ target: external.target, targetChecked: true, targetStatus: 500 }] });
            expect(() => invoke('crawl:external-links', { ...query, filter: 'nope' })).toThrow('filter');
            expect(() => invoke('crawl:anchor-links', null, 10)).toThrow('anchor');
            finish({});
            await vi.runOnlyPendingTimersAsync();
        });

        it('export:broken-links writes each broken link with its source page', async () => {
            await crawl();
            vi.useRealTimers();
            const filePath = join(userData, 'broken.csv');
            electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath });
            await expect(invoke('export:broken-links')).resolves.toBe(filePath);
            const [header, row] = (await readFile(filePath, 'utf8')).slice(1).split('\r\n');
            expect(header).toBe('brokenUrl,type,status,statusText,error,source,anchor,rel,jsOnly');
            expect(row).toBe('https://example.com/gone,Internal,404,OK,,https://example.com/,Gone,,false');
        });

        it('export:broken-links says so when nothing links to a broken URL', async () => {
            crawlerMock.run.mockResolvedValue({});
            await invoke('crawl:start', options);
            await expect(invoke('export:broken-links')).rejects.toThrow('No links to broken URLs');
            expect(electron.showSaveDialog).not.toHaveBeenCalled();
        });

        it('still crawls when the database cannot be created, and says why links are missing', async () => {
            await crawl();
            // A file where the crawls folder should be.
            await electron.appListeners.get('window-all-closed')!();
            rmSync(join(userData, 'crawls'), { recursive: true });
            writeFileSync(join(userData, 'crawls'), '');
            electron.sent.length = 0;
            try {
                await crawl();
                expect(resultBatches().flat()).toHaveLength(2);
                expect(progressEvents().at(-1)).toEqual({ status: 'finished', crawled: 2, message: expect.stringContaining("Links can't be saved") });
                expect(() => invoke('crawl:links', 'https://example.com/', 'out', 10)).toThrow("Links can't be saved");
            } finally {
                rmSync(join(userData, 'crawls'));
            }
        });
    });

    describe('export:csv', () => {
        let dir: string;
        beforeEach(async () => {
            vi.useRealTimers();
            dir = await mkdtemp(join(tmpdir(), 'screamingai-csv-'));
        });
        afterEach(() => rm(dir, { recursive: true, force: true }));

        it('writes the rows as CSV to the chosen file and returns its path', async () => {
            const filePath = join(dir, 'out.csv');
            electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath });

            const rows = [makeResult({ url: 'https://example.com/a', title: 'Hello, world' })];
            await expect(invoke('export:csv', rows)).resolves.toBe(filePath);

            const csv = await readFile(filePath, 'utf8');
            expect(csv.startsWith('﻿url,')).toBe(true);
            expect(csv).toContain('https://example.com/a');
            expect(csv).toContain('"Hello, world"');
            expect(electron.showSaveDialog).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ defaultPath: 'crawl.csv' }));
        });

        it('rejects a payload that is not a list of rows', async () => {
            await expect(invoke('export:csv', 'not rows')).rejects.toThrow('list of rows');
            expect(electron.showSaveDialog).not.toHaveBeenCalled();
        });

        it('returns null and writes nothing when the dialog is cancelled', async () => {
            electron.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined });
            await expect(invoke('export:csv', [makeResult()])).resolves.toBeNull();
        });
    });
});
