import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
    AnchorFilter,
    AnchorKind,
    AnchorRow,
    BrokenLink,
    CrawlAnalysis,
    CrawlOptions,
    ExternalCheck,
    ExternalFilter,
    ExternalRow,
    LinkDirection,
    LinkList,
    LinkRow,
    ListQuery,
    ListResult,
    PageLink,
    PageResult,
} from '@shared/types';
import { anchorKind } from './extract';

/** Crawl files kept in the folder, the new one included; older ones are deleted when a crawl starts. */
export const KEEP_CRAWLS = 10;
/** Stored as `PRAGMA user_version`; raise it when the tables change, so older files can be recognised. */
const SCHEMA_VERSION = 2;
/** URL and anchor ids remembered between lookups: a site's menu repeats the same few hundred on every page. */
const MAX_CACHED_IDS = 50_000;

const SCHEMA = `
    -- One row: what this crawl was.
    CREATE TABLE crawl (
        id          INTEGER PRIMARY KEY CHECK (id = 1),
        start_url   TEXT NOT NULL,
        options     TEXT NOT NULL,          -- CrawlOptions as JSON
        status      TEXT NOT NULL,          -- running | finished | stopped | failed ('running' on disk: the app quit)
        started_at  TEXT NOT NULL,
        finished_at TEXT
    );
    -- Every URL seen, crawled or only linked to.
    CREATE TABLE urls (
        id          INTEGER PRIMARY KEY,
        url         TEXT NOT NULL UNIQUE,   -- without #fragment
        internal    INTEGER NOT NULL        -- 1 = on the crawled hostname
    );
    -- One row per PageResult. Only what SQL needs is a column, so a new SEO field doesn't change the schema.
    CREATE TABLE pages (
        url_id      INTEGER PRIMARY KEY REFERENCES urls(id),
        status_code INTEGER,
        error       TEXT,
        indexable   INTEGER NOT NULL,
        depth       INTEGER NOT NULL,
        data        TEXT NOT NULL           -- the whole PageResult as JSON
    );
    CREATE INDEX pages_status ON pages(status_code);
    CREATE TABLE anchors (
        id          INTEGER PRIMARY KEY,
        text        TEXT NOT NULL UNIQUE,
        kind        TEXT NOT NULL           -- AnchorKind: '' (descriptive), 'empty' or 'generic'
    );
    -- One row per link on a page, repeats included.
    CREATE TABLE links (
        source_id   INTEGER NOT NULL REFERENCES urls(id),
        position    INTEGER NOT NULL,       -- order on the page
        target_id   INTEGER NOT NULL REFERENCES urls(id),
        anchor_id   INTEGER NOT NULL REFERENCES anchors(id),
        element     TEXT NOT NULL,
        rel         TEXT,
        fragment    TEXT,
        js_only     INTEGER NOT NULL,
        PRIMARY KEY (source_id, position)
    ) WITHOUT ROWID;
    -- Also holds the primary key, so a page's inlinks come out in source order without sorting.
    CREATE INDEX links_target ON links(target_id);
    CREATE INDEX links_anchor ON links(anchor_id);
    -- What each external link target answered when checked after the crawl. No row: not checked (yet).
    CREATE TABLE external (
        url_id      INTEGER PRIMARY KEY REFERENCES urls(id),
        status_code INTEGER,
        status_text TEXT NOT NULL,
        error       TEXT,
        redirect_url TEXT,
        response_ms INTEGER
    );
`;

// A target is either crawled (pages) or an external URL checked after the crawl (external), never both.
const LINK_COLUMNS = `
    s.url AS source, t.url AS target, a.text AS anchor, l.element, l.rel, l.fragment, l.js_only,
    p.url_id IS NOT NULL AS crawled, e.url_id IS NOT NULL AS checked,
    coalesce(p.status_code, e.status_code) AS status_code, coalesce(p.error, e.error) AS error,
    coalesce(json_extract(p.data, '$.statusText'), e.status_text) AS status_text
`;
/** CROSS JOIN fixes the join order: the links first, then a lookup by id for everything else. */
const LINK_JOINS = `
    CROSS JOIN urls s ON s.id = l.source_id
    CROSS JOIN urls t ON t.id = l.target_id
    CROSS JOIN anchors a ON a.id = l.anchor_id
    LEFT JOIN pages p ON p.url_id = l.target_id
    LEFT JOIN external e ON e.url_id = l.target_id
`;
/** The side of a link the looked-up page is on. A page's links to itself aren't inlinks, as in the Inlinks column. */
const LINK_WHERE: Record<LinkDirection, string> = {
    in: 'l.target_id = ? AND l.source_id <> l.target_id',
    out: 'l.source_id = ?',
};

type SqlRow = Record<string, string | number | null>;

/** Each filter of the anchor and external lists as a SQL condition (on `a`: anchors; `e`: external). */
const ANCHOR_WHERE: Record<AnchorFilter, string> = { all: '1', empty: "a.kind = 'empty'", generic: "a.kind = 'generic'" };
const EXTERNAL_WHERE: Record<ExternalFilter, string> = {
    all: '1',
    ok: 'e.status_code < 300',
    redirect: 'e.status_code BETWEEN 300 AND 399',
    broken: 'e.error IS NOT NULL OR e.status_code >= 400',
    blocked: 'e.url_id IS NOT NULL AND e.status_code IS NULL AND e.error IS NULL',
    unchecked: 'e.url_id IS NULL',
};
/** Rows of each filter, as one SELECT's columns. */
const countColumns = (where: Record<string, string>) =>
    Object.entries(where)
        .map(([id, cond]) => `coalesce(sum(${cond}), 0) AS "${id}"`)
        .join(', ');
/** Case-insensitive substring match (ASCII letters only: SQLite's lower() leaves others as they are). */
const MATCHES = (column: string) => `instr(lower(${column}), lower(?)) > 0`;

const toLinkRow = (r: SqlRow): LinkRow => ({
    source: r.source as string,
    target: r.target as string,
    anchor: r.anchor as string,
    element: r.element as string,
    rel: (r.rel ?? '') as string,
    fragment: (r.fragment ?? '') as string,
    jsOnly: r.js_only === 1,
    targetCrawled: r.crawled === 1,
    targetChecked: r.checked === 1,
    targetStatus: r.status_code as number | null,
    targetStatusText: (r.status_text ?? '') as string,
    targetError: r.error as string | null,
});

/**
 * One crawl's pages and links in a SQLite file. All calls are synchronous (node:sqlite), so callers batch writes and
 * limit reads. Doesn't depend on Electron.
 */
export class CrawlStore {
    private readonly insertUrl: StatementSync;
    private readonly selectUrl: StatementSync;
    private readonly insertAnchor: StatementSync;
    private readonly selectAnchor: StatementSync;
    private readonly insertPage: StatementSync;
    private readonly insertLink: StatementSync;
    private readonly insertExternal: StatementSync;
    // Tracked here: DatabaseSync's isOpen and isTransaction are missing in the older Node 22 the tests may run on.
    private closed = false;
    private readonly urlIds = new Map<string, number>();
    private readonly anchorIds = new Map<string, number>();

    private constructor(
        private readonly db: DatabaseSync,
        readonly path: string,
    ) {
        this.insertUrl = db.prepare('INSERT INTO urls (url, internal) VALUES (?, ?)');
        this.selectUrl = db.prepare('SELECT id FROM urls WHERE url = ?');
        this.insertAnchor = db.prepare('INSERT INTO anchors (text, kind) VALUES (?, ?)');
        this.selectAnchor = db.prepare('SELECT id FROM anchors WHERE text = ?');
        this.insertPage = db.prepare('INSERT INTO pages (url_id, status_code, error, indexable, depth, data) VALUES (?, ?, ?, ?, ?, ?)');
        this.insertLink = db.prepare(
            'INSERT INTO links (source_id, position, target_id, anchor_id, element, rel, fragment, js_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        );
        this.insertExternal = db.prepare(
            'INSERT OR REPLACE INTO external (url_id, status_code, status_text, error, redirect_url, response_ms) VALUES (?, ?, ?, ?, ?, ?)',
        );
    }

    /** Opens a new file for a crawl in `dir`, and deletes the oldest ones past KEEP_CRAWLS. */
    static create(dir: string, options: CrawlOptions): CrawlStore {
        mkdirSync(dir, { recursive: true });
        // Starts with the time, so names sort by age.
        const now = new Date().toISOString();
        const path = join(dir, `${now.replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.db`);
        const db = new DatabaseSync(path);
        try {
            // WAL with NORMAL: a commit doesn't wait for the disk, and an app crash still can't corrupt the file.
            db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
            db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
            db.prepare("INSERT INTO crawl (id, start_url, options, status, started_at) VALUES (1, ?, ?, 'running', ?)").run(
                options.startUrl,
                JSON.stringify(options),
                now,
            );
            const store = new CrawlStore(db, path);
            // Only once the new file works, so a failure never costs an old crawl.
            prune(dir);
            return store;
        } catch (err) {
            db.close();
            throw err;
        }
    }

    /** Saves a batch of pages with their links; all of it or, on an error, none. */
    addPages(pages: { row: PageResult; links: PageLink[] }[]) {
        this.transaction(() => {
            for (const { row, links } of pages) {
                const source = this.urlId(row.url, true);
                this.insertPage.run(source, row.status, row.error, Number(row.indexable), row.depth, JSON.stringify(row));
                links.forEach((link, position) => {
                    this.insertLink.run(
                        source,
                        position,
                        this.urlId(link.target, link.internal),
                        this.anchorId(link.anchor),
                        link.element,
                        link.rel || null,
                        link.fragment || null,
                        Number(link.jsOnly),
                    );
                });
            }
        });
    }

    /** Saves a batch of external link check results. */
    addExternalChecks(checks: ExternalCheck[]) {
        this.transaction(() => {
            for (const c of checks) {
                this.insertExternal.run(this.urlId(c.url, false), c.status, c.statusText, c.error, c.redirectUrl, c.responseTimeMs);
            }
        });
    }

    /** Fills in the post-crawl fields of the saved pages. */
    applyAnalysis(analysis: CrawlAnalysis) {
        const entries = Object.entries(analysis);
        if (entries.length === 0) return;
        // Every page has the same fields. They're bound as JSON so that each keeps its type (null included).
        const fields = Object.keys(entries[0][1]) as (keyof CrawlAnalysis[string])[];
        const update = this.db.prepare(
            `UPDATE pages SET data = json_set(data, ${fields.map((f) => `'$.${f}', json(?)`).join(', ')}) WHERE url_id = (SELECT id FROM urls WHERE url = ?)`,
        );
        this.transaction(() => {
            for (const [url, values] of entries) update.run(...fields.map((f) => JSON.stringify(values[f])), url);
        });
    }

    finish(status: 'finished' | 'stopped' | 'failed') {
        this.db.prepare('UPDATE crawl SET status = ?, finished_at = ?').run(status, new Date().toISOString());
    }

    /** The first `limit` links to or from a page, and how many there are. */
    links(url: string, direction: LinkDirection, limit: number): LinkList {
        const id = (this.selectUrl.get(url) as { id: number } | undefined)?.id;
        if (id === undefined) return { total: 0, rows: [] };
        const where = LINK_WHERE[direction];
        const { total } = this.db.prepare(`SELECT count(*) AS total FROM links l WHERE ${where}`).get(id) as { total: number };
        const rows = this.db
            .prepare(`SELECT ${LINK_COLUMNS} FROM links l ${LINK_JOINS} WHERE ${where} ORDER BY l.source_id, l.position LIMIT ?`)
            .all(id, limit) as SqlRow[];
        return { total, rows: rows.map(toLinkRow) };
    }

    /** The first `limit` links with exactly this anchor text, and how many there are. */
    anchorLinks(anchor: string, limit: number): LinkList {
        const id = (this.selectAnchor.get(anchor) as { id: number } | undefined)?.id;
        if (id === undefined) return { total: 0, rows: [] };
        const { total } = this.db.prepare('SELECT count(*) AS total FROM links WHERE anchor_id = ?').get(id) as { total: number };
        const rows = this.db
            .prepare(`SELECT ${LINK_COLUMNS} FROM links l ${LINK_JOINS} WHERE l.anchor_id = ? ORDER BY l.source_id, l.position LIMIT ?`)
            .all(id, limit) as SqlRow[];
        return { total, rows: rows.map(toLinkRow) };
    }

    /** Anchor texts with how many links, pages and targets use each, the most used first. */
    anchors({ filter, search, limit }: ListQuery<AnchorFilter>): ListResult<AnchorFilter, AnchorRow> {
        const counts = this.db.prepare(`SELECT ${countColumns(ANCHOR_WHERE)} FROM anchors a WHERE ${MATCHES('a.text')}`).get(search) as Record<AnchorFilter, number>;
        const rows = this.db
            .prepare(
                `SELECT a.text, a.kind, count(*) AS links, count(DISTINCT l.source_id) AS pages, count(DISTINCT l.target_id) AS targets
                 FROM anchors a CROSS JOIN links l ON l.anchor_id = a.id
                 WHERE (${ANCHOR_WHERE[filter]}) AND ${MATCHES('a.text')}
                 GROUP BY a.id ORDER BY links DESC, a.text LIMIT ?`,
            )
            .all(search, limit) as SqlRow[];
        return {
            total: counts[filter],
            counts: { ...counts },
            rows: rows.map((r) => ({
                anchor: r.text as string,
                kind: r.kind as AnchorKind,
                links: r.links as number,
                pages: r.pages as number,
                targets: r.targets as number,
            })),
        };
    }

    /** External link targets with their check results and how often they're linked, the most linked first. */
    externalLinks({ filter, search, limit }: ListQuery<ExternalFilter>): ListResult<ExternalFilter, ExternalRow> {
        // Every external URL is a link target: only links add them.
        const from = `FROM urls u LEFT JOIN external e ON e.url_id = u.id WHERE u.internal = 0 AND ${MATCHES('u.url')}`;
        const counts = this.db.prepare(`SELECT ${countColumns(EXTERNAL_WHERE)} ${from}`).get(search) as Record<ExternalFilter, number>;
        const rows = this.db
            .prepare(
                `SELECT u.url, e.url_id IS NOT NULL AS checked, e.status_code, e.status_text, e.error, e.redirect_url, e.response_ms,
                        (SELECT count(*) FROM links l WHERE l.target_id = u.id) AS links,
                        (SELECT count(DISTINCT l.source_id) FROM links l WHERE l.target_id = u.id) AS pages
                 ${from} AND (${EXTERNAL_WHERE[filter]})
                 ORDER BY links DESC, u.url LIMIT ?`,
            )
            .all(search, limit) as SqlRow[];
        return {
            total: counts[filter],
            counts: { ...counts },
            rows: rows.map((r) => ({
                url: r.url as string,
                checked: r.checked === 1,
                status: r.status_code as number | null,
                statusText: (r.status_text ?? '') as string,
                error: r.error as string | null,
                redirectUrl: r.redirect_url as string | null,
                responseTimeMs: r.response_ms as number | null,
                links: r.links as number,
                pages: r.pages as number,
            })),
        };
    }

    /**
     * Every link to a URL that answered 4xx/5xx or failed: crawled URLs (the same as the "4xx / 5xx / Failed" filter,
     * so one robots.txt blocks isn't broken), then checked external ones. Grouped by target.
     */
    brokenLinks(): BrokenLink[] {
        const select = (type: string, columns: string, from: string, where: string) =>
            `SELECT '${type}' AS type, t.url AS target, ${columns}, s.url AS source, a.text AS anchor, l.rel, l.js_only, l.position
             FROM ${from}
             CROSS JOIN urls t ON t.id = l.target_id
             CROSS JOIN urls s ON s.id = l.source_id
             CROSS JOIN anchors a ON a.id = l.anchor_id
             WHERE ${where}`;
        const rows = this.db
            .prepare(
                `${select(
                    'Internal',
                    "p.status_code, p.error, json_extract(p.data, '$.statusText') AS status_text",
                    'pages p CROSS JOIN links l ON l.target_id = p.url_id',
                    'p.error IS NOT NULL OR p.status_code >= 400',
                )}
                 UNION ALL
                 ${select('External', 'e.status_code, e.error, e.status_text', 'external e CROSS JOIN links l ON l.target_id = e.url_id', EXTERNAL_WHERE.broken)}
                 ORDER BY type DESC, target, source, position`,
            )
            .all() as SqlRow[];
        return rows.map((r) => ({
            brokenUrl: r.target as string,
            type: r.type as BrokenLink['type'],
            status: r.status_code as number | null,
            statusText: (r.status_text ?? '') as string,
            error: r.error as string | null,
            source: r.source as string,
            anchor: r.anchor as string,
            rel: (r.rel ?? '') as string,
            jsOnly: r.js_only === 1,
        }));
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.db.close();
    }

    private transaction(fn: () => void) {
        this.db.exec('BEGIN');
        try {
            fn();
            this.db.exec('COMMIT');
        } catch (err) {
            // Ids handed out in this transaction are gone with it.
            this.urlIds.clear();
            this.anchorIds.clear();
            try {
                this.db.exec('ROLLBACK');
            } catch {
                // SQLite already rolled back by itself, as it does on some errors (disk full); `err` is the real one.
            }
            throw err;
        }
    }

    private urlId(url: string, internal: boolean) {
        return cachedId(this.urlIds, url, this.selectUrl, () => this.insertUrl.run(url, Number(internal)));
    }

    private anchorId(text: string) {
        return cachedId(this.anchorIds, text, this.selectAnchor, () => this.insertAnchor.run(text, anchorKind(text)));
    }
}

/** The id of a value in `urls` or `anchors`, adding it if it's new. */
function cachedId(cache: Map<string, number>, key: string, select: StatementSync, insert: () => { lastInsertRowid: number | bigint }) {
    let id = cache.get(key);
    if (id !== undefined) return id;
    id = (select.get(key) as { id: number } | undefined)?.id ?? Number(insert().lastInsertRowid);
    if (cache.size >= MAX_CACHED_IDS) cache.clear();
    cache.set(key, id);
    return id;
}

function prune(dir: string) {
    const old = readdirSync(dir)
        .filter((f) => f.endsWith('.db'))
        .sort()
        .slice(0, -KEEP_CRAWLS);
    for (const file of old) {
        try {
            // SQLite leaves the side files behind if the app was killed.
            for (const suffix of ['', '-wal', '-shm']) rmSync(join(dir, file + suffix), { force: true });
        } catch {
            // In use (another instance of the app has it open): it goes next time.
        }
    }
}
