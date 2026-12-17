import { useEffect, useState } from 'react';
import type { LinkList, LinkRow, PageResult } from '@shared/types';
import { ipcMessage } from './ipc';

/** Links fetched at a time: a site's home page can have one from every page. */
const PAGE_SIZE = 500;

type Tab = 'details' | 'in' | 'out';

interface Props {
    row: PageResult;
    /** While a crawl runs, a page's inlinks are still growing; the list is read again when it ends. */
    running: boolean;
    /** Selects a crawled URL from the link lists. */
    onSelectUrl: (url: string) => void;
}

/** The selected URL's fields, and the links to and from it. */
export function DetailsPanel({ row, running, onSelectUrl }: Props) {
    const [tab, setTab] = useState<Tab>('details');
    const tabs: { id: Tab; label: string; count: number | null }[] = [
        { id: 'details', label: 'Details', count: null },
        { id: 'in', label: 'Inlinks', count: row.inlinks },
        { id: 'out', label: 'Outlinks', count: row.internalLinks + row.externalLinks },
    ];

    return (
        <div className="details flex h-52 shrink-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
            <div role="tablist" aria-label="Selected URL" className="flex shrink-0 items-center gap-1 border-b border-line px-2">
                {tabs.map((t) => (
                    <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={tab === t.id}
                        className={`rounded-none border-x-0 border-t-0 border-b-2 bg-transparent px-3 py-1.5 text-[13px] font-semibold ${
                            tab === t.id ? 'border-info text-info' : 'border-transparent text-muted hover:text-fg'
                        }`}
                        onClick={() => setTab(t.id)}
                    >
                        {t.label}
                        {t.count !== null && ` (${t.count})`}
                    </button>
                ))}
                <span className="ml-auto min-w-0 truncate pl-4 text-[13px] text-muted" title={row.url}>
                    {row.url}
                </span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto" role="tabpanel">
                {tab === 'details' ? (
                    // One field per row (name | value), striped by row.
                    <dl className="m-0">
                        {Object.entries(row).map(([k, v]) => (
                            <div key={k} className="flex border-b border-line bg-surface last:border-b-0 even:bg-surface-2">
                                <dt className="w-[200px] shrink-0 border-r border-line px-3 py-1.5 text-muted">{k}</dt>
                                <dd className="m-0 min-w-0 break-all px-3 py-1.5">{String(v ?? '')}</dd>
                            </div>
                        ))}
                    </dl>
                ) : (
                    // The key starts a new list, back at the first page of links, for another URL or direction.
                    <LinkTable key={`${tab} ${row.url}`} url={row.url} direction={tab} running={running} onSelectUrl={onSelectUrl} />
                )}
            </div>
        </div>
    );
}

interface LinkTableProps {
    url: string;
    direction: 'in' | 'out';
    running: boolean;
    onSelectUrl: (url: string) => void;
}

function LinkTable({ url, direction, running, onSelectUrl }: LinkTableProps) {
    const [limit, setLimit] = useState(PAGE_SIZE);
    const [list, setList] = useState<LinkList | null>(null);
    const [error, setError] = useState('');

    useEffect(() => {
        // A slow answer for a list that has since been replaced is ignored.
        let current = true;
        window.api.getLinks(url, direction, limit).then(
            (result) => {
                if (!current) return;
                setList(result);
                setError('');
            },
            (err) => current && setError(ipcMessage(err)),
        );
        return () => {
            current = false;
        };
    }, [url, direction, limit, running]);

    if (error) return <p className="m-0 px-3 py-2 text-bad">{error}</p>;
    if (!list) return <p className="m-0 px-3 py-2 text-muted">Loading links…</p>;
    if (list.total === 0) {
        const none = direction === 'in' ? 'No crawled page links here' : 'No links on this page';
        return (
            <p className="m-0 px-3 py-2 text-muted">
                {none}
                {direction === 'in' && running ? ' yet.' : '.'}
            </p>
        );
    }

    const th = 'sticky top-0 bg-surface-2 px-3 py-1.5 text-left font-semibold';
    const td = 'px-3 py-1.5 align-top';
    return (
        <>
            <table className="w-full border-collapse text-[13px]">
                <thead>
                    <tr>
                        <th className={th}>{direction === 'in' ? 'From' : 'To'}</th>
                        {direction === 'out' && <th className={th}>Status</th>}
                        <th className={th}>Anchor text</th>
                        <th className={th}>Rel</th>
                        <th className={th}>Found in</th>
                    </tr>
                </thead>
                <tbody>
                    {list.rows.map((link, i) => {
                        const other = direction === 'in' ? link.source : link.target;
                        const fragment = direction === 'out' && link.fragment ? `#${link.fragment}` : '';
                        return (
                            <tr key={i} className="border-b border-line even:bg-surface-2">
                                <td className={`${td} break-all`}>
                                    {direction === 'in' || link.targetCrawled ? (
                                        <button type="button" className="border-0 bg-transparent p-0 text-left text-info hover:underline" onClick={() => onSelectUrl(other)}>
                                            {other + fragment}
                                        </button>
                                    ) : (
                                        other + fragment
                                    )}
                                </td>
                                {direction === 'out' && <td className={`${td} whitespace-nowrap ${isBroken(link) ? 'text-bad' : ''}`}>{targetStatus(link)}</td>}
                                <td className={td}>{link.anchor || <span className="text-muted">(empty)</span>}</td>
                                <td className={td}>{link.rel}</td>
                                <td className={`${td} whitespace-nowrap`}>{link.jsOnly ? 'JavaScript' : 'HTML'}</td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
            {list.rows.length < list.total && (
                <div className="flex items-center gap-3 px-3 py-2 text-[13px] text-muted">
                    Showing {list.rows.length} of {list.total}
                    <button type="button" className="rounded-[var(--radius)] border border-line bg-surface-2 px-3 py-1" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
                        Show more
                    </button>
                </div>
            )}
        </>
    );
}

const isBroken = (link: LinkRow) => link.targetError !== null || (link.targetStatus ?? 0) >= 400;

function targetStatus(link: LinkRow) {
    if (!link.targetCrawled) return 'Not crawled';
    // No status: the request failed, or robots.txt blocked it (which its status text says).
    if (link.targetStatus === null) return link.targetError !== null ? 'Failed' : link.targetStatusText;
    return `${link.targetStatus} ${link.targetStatusText}`.trim();
}
