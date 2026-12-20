import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import type { AnchorFilter, AnchorRow, CrawlProgress, ExternalFilter, ExternalRow, ListQuery, ListResult } from '@shared/types';
import { LinkTable } from './DetailsPanel';
import { ipcMessage } from './ipc';

/** Rows fetched at a time; "Show more" adds as many again. */
const PAGE_SIZE = 500;

type Tab = 'anchors' | 'external';

interface Props {
    progress: CrawlProgress;
    /** Opens a crawled URL in the results table. */
    onSelectUrl: (url: string) => void;
}

const ANCHOR_FILTERS: { id: AnchorFilter; label: string }[] = [
    { id: 'all', label: 'All anchor texts' },
    { id: 'generic', label: 'Non-descriptive' },
    { id: 'empty', label: 'Empty' },
];
const EXTERNAL_FILTERS: { id: ExternalFilter; label: string }[] = [
    { id: 'all', label: 'All external URLs' },
    { id: 'broken', label: 'Broken (4xx / 5xx / failed)' },
    { id: 'redirect', label: 'Redirects (3xx)' },
    { id: 'ok', label: 'OK (2xx)' },
    { id: 'blocked', label: 'Blocked by robots.txt' },
    { id: 'unchecked', label: 'Not checked' },
];
const KIND_LABEL = { '': '', empty: 'Empty', generic: 'Non-descriptive' } as const;

/** Anchor texts and external URLs across the whole crawl, each with the links behind it. */
export function LinksView({ progress, onSelectUrl }: Props) {
    const [tab, setTab] = useState<Tab>('anchors');
    const [anchor, setAnchor] = useState<string | null>(null);
    const [external, setExternal] = useState<string | null>(null);
    // Read again as the crawl and the external checks go on, but not on every progress event: each is a query
    // over all links.
    const reloadKey = `${progress.status} ${Math.floor(progress.crawled / 200)} ${Math.floor((progress.external?.checked ?? 0) / 50)}`;

    const tabs: { id: Tab; label: string }[] = [
        { id: 'anchors', label: 'Anchor text' },
        { id: 'external', label: 'External links' },
    ];
    const selected = tab === 'anchors' ? anchor : external;

    return (
        <>
            <div className="links-view flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
                <div role="tablist" aria-label="Links" className="flex shrink-0 items-center gap-1 border-b border-line px-2">
                    {tabs.map((t) => (
                        <button
                            key={t.id}
                            type="button"
                            role="tab"
                            aria-selected={tab === t.id}
                            className={`rounded-none border-x-0 border-t-0 border-b-2 bg-transparent px-3 py-2 text-[14px] font-semibold ${
                                tab === t.id ? 'border-info text-info' : 'border-transparent text-muted hover:text-fg'
                            }`}
                            onClick={() => setTab(t.id)}
                        >
                            {t.label}
                        </button>
                    ))}
                    {tab === 'external' && progress.external && progress.status === 'running' && (
                        <span className="ml-auto pr-2 text-[13px] text-muted">
                            Checking {progress.external.checked} / {progress.external.total}
                        </span>
                    )}
                </div>
                {tab === 'anchors' ? (
                    <ListPanel<AnchorFilter, AnchorRow>
                        key="anchors"
                        filters={ANCHOR_FILTERS}
                        noun="anchor texts"
                        searchPlaceholder="Search anchor text…"
                        load={(q) => window.api.getAnchors(q)}
                        reloadKey={reloadKey}
                        rowKey={(r) => r.anchor}
                        selected={anchor}
                        onSelect={setAnchor}
                        columns={[
                            { header: 'Anchor text', cell: (r) => r.anchor || <span className="text-muted">(empty)</span>, className: 'break-all' },
                            { header: 'Issue', cell: (r) => <span className={r.kind ? 'text-warn' : ''}>{KIND_LABEL[r.kind]}</span>, className: 'whitespace-nowrap' },
                            { header: 'Links', cell: (r) => r.links, className: 'text-right tabular-nums' },
                            { header: 'Pages', cell: (r) => r.pages, className: 'text-right tabular-nums' },
                            { header: 'Targets', cell: (r) => r.targets, className: 'text-right tabular-nums' },
                        ]}
                    />
                ) : (
                    <ListPanel<ExternalFilter, ExternalRow>
                        key="external"
                        filters={EXTERNAL_FILTERS}
                        noun="external URLs"
                        searchPlaceholder="Search URL…"
                        load={(q) => window.api.getExternalLinks(q)}
                        reloadKey={reloadKey}
                        rowKey={(r) => r.url}
                        selected={external}
                        onSelect={setExternal}
                        columns={[
                            { header: 'URL', cell: (r) => r.url, className: 'break-all' },
                            { header: 'Status', cell: externalStatus, className: 'whitespace-nowrap' },
                            { header: 'Redirects to / error', cell: (r) => r.redirectUrl ?? r.error ?? '', className: 'break-all text-muted' },
                            { header: 'Links', cell: (r) => r.links, className: 'text-right tabular-nums' },
                            { header: 'Pages', cell: (r) => r.pages, className: 'text-right tabular-nums' },
                            { header: 'Response', cell: (r) => (r.responseTimeMs === null ? '' : `${r.responseTimeMs} ms`), className: 'text-right tabular-nums whitespace-nowrap' },
                        ]}
                    />
                )}
            </div>

            {selected !== null && (
                <div className="flex h-52 shrink-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
                    <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 text-[13px]">
                        <span className="font-semibold">{tab === 'anchors' ? 'Links with this anchor text' : 'Pages linking here'}</span>
                        <span className="min-w-0 truncate text-muted" title={selected}>
                            {tab === 'anchors' ? selected || '(empty)' : selected}
                        </span>
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto">
                        {tab === 'anchors' ? (
                            <LinkTable
                                key={`anchor ${selected}`}
                                load={(limit) => window.api.getAnchorLinks(selected, limit)}
                                reloadKey={reloadKey}
                                show={{ from: true, to: true }}
                                empty="No links."
                                onSelectUrl={onSelectUrl}
                            />
                        ) : (
                            <LinkTable
                                key={`external ${selected}`}
                                load={(limit) => window.api.getLinks(selected, 'in', limit)}
                                reloadKey={reloadKey}
                                show={{ from: true, anchor: true }}
                                empty="No links."
                                onSelectUrl={onSelectUrl}
                            />
                        )}
                    </div>
                </div>
            )}
        </>
    );
}

function externalStatus(r: ExternalRow): ReactNode {
    if (!r.checked) return <span className="text-muted">Not checked</span>;
    if (r.error !== null) return <span className="text-bad">Failed</span>;
    // No status and no error: robots.txt disallows it (the status text says so).
    if (r.status === null) return <span className="text-muted">{r.statusText}</span>;
    const tone = r.status >= 400 ? 'text-bad' : r.status >= 300 ? 'text-warn' : '';
    return <span className={tone}>{`${r.status} ${r.statusText}`.trim()}</span>;
}

interface Column<R> {
    header: string;
    cell: (row: R) => ReactNode;
    className?: string;
}

interface ListPanelProps<F extends string, R> {
    filters: { id: F; label: string }[];
    /** What the rows are, plural: '12 anchor texts'. */
    noun: string;
    searchPlaceholder: string;
    load: (query: ListQuery<F>) => Promise<ListResult<F, R>>;
    reloadKey: unknown;
    columns: Column<R>[];
    rowKey: (row: R) => string;
    selected: string | null;
    onSelect: (key: string) => void;
}

/** A filterable, searchable list read from the crawl's store a page at a time. */
function ListPanel<F extends string, R>({ filters, noun, searchPlaceholder, load, reloadKey, columns, rowKey, selected, onSelect }: ListPanelProps<F, R>) {
    const [filter, setFilter] = useState<F>(filters[0].id);
    const [search, setSearch] = useState('');
    const [query, setQuery] = useState('');
    const [limit, setLimit] = useState(PAGE_SIZE);
    const [result, setResult] = useState<ListResult<F, R> | null>(null);
    const [error, setError] = useState('');
    const loadRef = useRef(load);
    loadRef.current = load;

    // Each keystroke would otherwise be a query over every link.
    useEffect(() => {
        const timer = setTimeout(() => setQuery(search), 250);
        return () => clearTimeout(timer);
    }, [search]);

    useEffect(() => {
        let current = true;
        loadRef.current({ filter, search: query, limit }).then(
            (r) => {
                if (!current) return;
                setResult(r);
                setError('');
            },
            (err) => current && setError(ipcMessage(err)),
        );
        return () => {
            current = false;
        };
    }, [filter, query, limit, reloadKey]);

    const th = 'sticky top-0 bg-surface-2 px-3 py-1.5 text-left font-semibold';
    return (
        <>
            <div className="flex shrink-0 items-center gap-3 px-4 py-3">
                <span className="text-lg font-semibold tabular-nums">
                    {result?.total ?? 0} {noun}
                </span>
                <select
                    aria-label="Filter"
                    className="h-9 rounded-[var(--radius)] border-line bg-surface-2 px-3"
                    value={filter}
                    onChange={(e) => {
                        setFilter(e.target.value as F);
                        setLimit(PAGE_SIZE);
                    }}
                >
                    {filters.map((f) => (
                        <option key={f.id} value={f.id}>
                            {f.label}
                            {result && ` (${result.counts[f.id]})`}
                        </option>
                    ))}
                </select>
                <div className="relative ml-auto w-80">
                    <Search size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" aria-hidden />
                    <input
                        className="search h-9 w-full rounded-[var(--radius)] border-line bg-surface-2 pr-3 pl-9"
                        placeholder={searchPlaceholder}
                        value={search}
                        onChange={(e) => {
                            setSearch(e.target.value);
                            setLimit(PAGE_SIZE);
                        }}
                    />
                </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
                {error ? (
                    <p className="m-0 px-4 py-2 text-bad">{error}</p>
                ) : !result ? (
                    <p className="m-0 px-4 py-2 text-muted">Loading…</p>
                ) : result.total === 0 ? (
                    <p className="m-0 px-4 py-2 text-muted">None found.</p>
                ) : (
                    <>
                        <table className="w-full border-collapse text-[13px]">
                            <thead>
                                <tr>
                                    {columns.map((c) => (
                                        <th key={c.header} className={`${th} ${c.className?.includes('text-right') ? 'text-right' : ''}`}>
                                            {c.header}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {result.rows.map((row) => {
                                    const key = rowKey(row);
                                    return (
                                        <tr
                                            key={key}
                                            aria-selected={key === selected}
                                            className={`cursor-pointer border-b border-line ${key === selected ? 'bg-info/15' : 'even:bg-surface-2 hover:bg-surface-2'}`}
                                            onClick={() => onSelect(key)}
                                        >
                                            {columns.map((c) => (
                                                <td key={c.header} className={`px-3 py-1.5 align-top ${c.className ?? ''}`}>
                                                    {c.cell(row)}
                                                </td>
                                            ))}
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                        {result.rows.length < result.total && (
                            <div className="flex items-center gap-3 px-4 py-2 text-[13px] text-muted">
                                Showing {result.rows.length} of {result.total}
                                <button type="button" className="rounded-[var(--radius)] border border-line bg-surface-2 px-3 py-1" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
                                    Show more
                                </button>
                            </div>
                        )}
                    </>
                )}
            </div>
        </>
    );
}
