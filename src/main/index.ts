import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC, type CrawlOptions, type CrawlProgress, type ExternalCheck, type PageLink, type PageResult } from '@shared/types';
import { SiteCrawler } from './crawler';
import { toCsv } from './csv';
import { CrawlStore } from './store';
import { parseAnchorLinkQuery, parseAnchorQuery, parseCrawlOptions, parseExternalQuery, parseLinkQuery } from './validate';
// electron-vite copies ?asset imports into out/ and resolves them to a file path at runtime.
import icon from '../../resources/icon.png?asset';

// Keep Crawlee from creating ./storage in whatever directory the app was launched from.
process.env.CRAWLEE_STORAGE_DIR = join(app.getPath('userData'), 'crawlee-storage');
// The installer ships its own browser (see electron-builder.yml); Playwright reads this lazily, at first launch.
if (app.isPackaged) process.env.PLAYWRIGHT_BROWSERS_PATH = join(process.resourcesPath, 'ms-playwright');

const crawler = new SiteCrawler();
let mainWindow: BrowserWindow | null = null;
/** State of the crawl in progress, shared by the start and stop handlers. */
let current: { crawled: number; stopping: boolean; external?: CrawlProgress['external'] } | null = null;
/** The database of the crawl the UI is showing, running or done, or null. */
let store: CrawlStore | null = null;
/** Why `store` is missing or incomplete, if it is. */
let storeError = '';

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        title: 'Yaka|SEO',
        icon,
        webPreferences: {
            preload: join(__dirname, '../preload/index.js'),
            contextIsolation: true,
            sandbox: true,
        },
    });

    // The window only ever shows our own UI; crawled content never loads here, but a stray link shouldn't either.
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

    if (process.env.ELECTRON_RENDERER_URL) mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
    else mainWindow.loadFile(join(__dirname, '../renderer/index.html'));

    mainWindow.on('closed', () => (mainWindow = null));
}

/** Only our window's top frame may call main; returns that window. */
function checkSender(event: IpcMainInvokeEvent): BrowserWindow {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('IPC call from an unexpected sender');
    }
    return mainWindow;
}

const send = (channel: string, payload: unknown) => mainWindow?.webContents.send(channel, payload);
const sendProgress = (progress: CrawlProgress) => send(IPC.progress, progress);

/**
 * Runs a store write. If one fails (disk full, no permission), the crawl goes on without saving: its rows still reach
 * the UI, and the status bar says why links are missing.
 */
function tryStore(write: () => void) {
    if (storeError) return;
    try {
        write();
    } catch (err) {
        storeError = `Links can't be saved: ${(err as Error).message}`;
    }
}

/** The store to read links from; throws if it would give an incomplete answer. */
function readableStore(): CrawlStore {
    if (storeError) throw new Error(storeError);
    if (!store) throw new Error('There is no crawl to read links from');
    return store;
}

ipcMain.handle(IPC.startCrawl, async (event, input: unknown) => {
    checkSender(event);
    const options = parseCrawlOptions(input);
    if (crawler.isRunning) throw new Error('A crawl is already running');

    const state: NonNullable<typeof current> = { crawled: 0, stopping: false };
    current = state;
    const status = () => (state.stopping ? 'stopping' : 'running');

    storeError = '';
    store?.close();
    store = null;
    tryStore(() => (store = CrawlStore.create(join(app.getPath('userData'), 'crawls'), options)));
    /** Adds the store's error, if any, to a progress event. */
    const withStoreError = (progress: CrawlProgress): CrawlProgress => (storeError ? { message: storeError, ...progress } : progress);

    // Batch results so a fast crawl doesn't flood the renderer with one IPC message per page.
    let buffer: { row: PageResult; links: PageLink[] }[] = [];
    let checks: ExternalCheck[] = [];
    const progress = (): CrawlProgress => withStoreError({ status: status(), crawled: state.crawled, ...(state.external && { external: state.external }) });
    const flush = () => {
        if (checks.length > 0) {
            const batch = checks;
            checks = [];
            tryStore(() => store?.addExternalChecks(batch));
            // The checks only change the store, so the progress is all the renderer hears of them.
            if (buffer.length === 0) sendProgress(progress());
        }
        if (buffer.length === 0) return;
        const pages = buffer;
        buffer = [];
        // Saved first, so a row the user can click already has its links.
        tryStore(() => store?.addPages(pages));
        send(IPC.results, pages.map((p) => p.row));
        sendProgress(progress());
    };
    const timer = setInterval(flush, 250);

    sendProgress({ status: 'running', crawled: 0 });
    // Not awaited: the renderer gets results via events and shouldn't block on the whole crawl.
    crawler
        .run(
            options,
            (row, links) => {
                state.crawled++;
                buffer.push({ row, links });
            },
            (check, checked, total) => {
                state.external = { checked, total };
                if (check) checks.push(check);
                // The start, so the UI shows the checks before the first one is done.
                else sendProgress(progress());
            },
        )
        .then((analysis) => {
            flush();
            // Before the final status, so the UI has inlinks, link scores and near duplicates when it says "complete".
            send(IPC.analysis, analysis);
            const ended = state.stopping ? 'stopped' : 'finished';
            tryStore(() => {
                store?.applyAnalysis(analysis);
                store?.finish(ended);
            });
            sendProgress(withStoreError({ status: ended, crawled: state.crawled }));
        })
        .catch((err: Error) => {
            flush();
            tryStore(() => store?.finish('failed'));
            sendProgress({ status: 'error', crawled: state.crawled, message: err.message });
        })
        .finally(() => {
            clearInterval(timer);
            if (current === state) current = null;
        });
});

ipcMain.handle(IPC.stopCrawl, (event) => {
    checkSender(event);
    if (!current || current.stopping) return;
    current.stopping = true;
    sendProgress({ status: 'stopping', crawled: current.crawled, ...(current.external && { external: current.external }) });
    crawler.stop();
});

ipcMain.handle(IPC.getLinks, (event, ...args: unknown[]) => {
    checkSender(event);
    const { url, direction, limit } = parseLinkQuery(args[0], args[1], args[2]);
    return readableStore().links(url, direction, limit);
});

ipcMain.handle(IPC.getAnchorLinks, (event, ...args: unknown[]) => {
    checkSender(event);
    const { anchor, limit } = parseAnchorLinkQuery(args[0], args[1]);
    return readableStore().anchorLinks(anchor, limit);
});

ipcMain.handle(IPC.getAnchors, (event, query: unknown) => {
    checkSender(event);
    return readableStore().anchors(parseAnchorQuery(query));
});

ipcMain.handle(IPC.getExternalLinks, (event, query: unknown) => {
    checkSender(event);
    return readableStore().externalLinks(parseExternalQuery(query));
});

/** Asks where to save, then writes the rows as CSV. Returns the path, or null if cancelled. */
async function saveCsv(win: BrowserWindow, defaultPath: string, rows: object[]) {
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath, filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (canceled || !filePath) return null;
    await writeFile(filePath, toCsv(rows), 'utf8');
    return filePath;
}

ipcMain.handle(IPC.exportCsv, async (event, rows: unknown) => {
    const win = checkSender(event);
    if (!Array.isArray(rows)) throw new Error('Export expects a list of rows');
    return saveCsv(win, 'crawl.csv', rows as PageResult[]);
});

ipcMain.handle(IPC.exportBrokenLinks, async (event) => {
    const win = checkSender(event);
    const rows = readableStore().brokenLinks();
    if (rows.length === 0) throw new Error('No links to broken URLs were found');
    return saveCsv(win, 'broken-links.csv', rows);
});

app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', async () => {
    await crawler.teardown();
    store?.close();
    store = null;
    if (process.platform !== 'darwin') app.quit();
});
