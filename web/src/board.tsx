import { useState } from 'preact/hooks';
import type { DashboardData, Item, PrRef } from './types.js';
import { AnimatedValue } from './count-up.js';

export const ago = (iso: string | null) => {
  if (!iso) return '';
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
  return d <= 0 ? 'today' : `${d}d ago`;
};

// Finer than ago() for the event trail (#174): "2h ago" reads better than
// "today" under a card. A future time (clock skew) reads as just now.
export const agoShort = (iso: string) => {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (!(m >= 1)) return 'just now';
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : ago(iso);
};

// One trail event as a line: "Kevin approved, 2h ago".
export const trailLine = (e: { text: string; at: string }) => `${e.text}, ${agoShort(e.at)}`;

// What needs a look (CI failing, unseen comments) and the quiet hand-off
// flags. PR state and review live in prBadge.
function pill(item: Item): { text: string; cls: string } | null {
  // Driven by the PR fact, not the attention flag: acknowledging mutes the
  // queue entry, but red CI is still red and must stay visible.
  if (item.pr?.state === 'open' && item.pr.ciStatus === 'failing') {
    const fresh = item.pr.ciNewFailures;
    if (fresh?.length === 0) return { text: 'CI red on base', cls: 'pill pill--muted' };
    if (!fresh && item.pr.ciBasePending) return { text: 'CI red, base running', cls: 'pill pill--muted' };
    return { text: 'CI Failing', cls: 'pill pill--red' };
  }
  const n = item.newComments.length;
  if (n) return { text: `${n} new comment${n > 1 ? 's' : ''}`, cls: 'pill pill--red' };
  // Both hand-off gaps share one pill: they are fixed in the same sitting,
  // and two amber pills competing for the single pill slot would just hide
  // one of them.
  const handoff = ['missing_qa_instructions', 'missing_fix_version'].filter(r => item.flags?.includes(r));
  if (handoff.length === 2) return { text: 'No Fix Version or QA', cls: 'pill pill--amber' };
  if (handoff[0] === 'missing_qa_instructions') return { text: 'No QA Instructions', cls: 'pill pill--amber' };
  if (handoff[0] === 'missing_fix_version') return { text: 'No Fix Version', cls: 'pill pill--amber' };
  return null;
}

const CI_MARK: Partial<Record<PrRef['ciStatus'], string>> = { passing: 'CI ✓', failing: 'CI ✗', pending: 'CI …' };
const REVIEW_LABEL: Partial<Record<PrRef['reviewState'], string>> = {
  approved: 'Approved', changes_requested: 'Changes requested', review_required: 'Review required',
};

// Compact PR badge (#171): draft/open/merged/closed, and while open its CI
// result and review state, e.g. "Open · CI ✓ · Approved".
export function prBadge(pr: PrRef): { text: string; cls: string } {
  if (pr.state === 'merged') return { text: 'Merged', cls: 'pill pill--green' };
  if (pr.state === 'closed') return { text: 'Closed', cls: 'pill pill--muted' };
  const parts = [pr.isDraft ? 'Draft' : 'Open', CI_MARK[pr.ciStatus], REVIEW_LABEL[pr.reviewState]].filter(Boolean);
  return { text: parts.join(' · '), cls: pr.isDraft ? 'pill pill--muted' : 'pill pill--blue' };
}

// Stat cards and section dots cycle through the colors styles.css defines
// for both (.stat-card.<c>, .pr-section-dot.<c>): statuses are free text, so
// there is no fixed status-to-color map.
const GROUP_COLORS = ['blue', 'amber', 'teal', 'red', 'muted'];
const groupColor = (i: number) => GROUP_COLORS[i % GROUP_COLORS.length]!;
// Anchor id for a group's section, linked from its stat card. The index (its
// place in data.groups) keeps it unique: "In Test" and "In-Test" slug alike,
// and an all-emoji status slugs to nothing.
export const groupId = (status: string, i: number) => {
  const slug = status.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug ? `status-${i}-${slug}` : `status-${i}`;
};

// How many Done cards the board's collapsed Done group lists; the Done page
// has the rest.
const BOARD_DONE_CARDS = 20;

// Owns the search text, status/repo filters and derived counts that the
// stats bar, filter bar and section list all share. Lifted up into App (not
// into the Route's inline component) so the state survives re-renders
// instead of resetting whenever a new anonymous route-component identity
// gets mounted.
export function useBoardFilter(data: DashboardData | null) {
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [repoFilter, setRepoFilter] = useState('all');

  const groups = data?.groups ?? [];
  // Distinct repos across all groups, sorted; the dropdown itself is hidden
  // by the caller when there are fewer than 2 (nothing to filter between).
  const repos = Array.from(new Set(groups.flatMap(g => g.items.map(i => i.pr?.repo).filter((r): r is string => !!r)))).sort();

  const match = (i: Item) => {
    // Cards without a linked PR have no repo to filter on, so they are only
    // shown under "All Repos".
    if (repoFilter !== 'all' && i.pr?.repo !== repoFilter) return false;
    return !q || i.key.toLowerCase().includes(q.toLowerCase()) || i.summary.toLowerCase().includes(q.toLowerCase());
  };
  // A filter on a status no longer on the board (its last card moved on)
  // falls back to all rather than showing an empty board under a blank
  // select. Matched like the server groups: ignoring case and padding.
  const norm = (s: string) => s.trim().toLowerCase();
  const active = statusFilter === 'all' ? undefined : groups.find(g => norm(g.status) === norm(statusFilter));
  const visibleGroups = active ? [active] : groups;
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  const shown = visibleGroups.reduce((n, g) => n + g.items.filter(match).length, 0);

  return {
    q, setQ, statusFilter: active?.status ?? 'all', setStatusFilter, repoFilter, setRepoFilter, repos, match, total, shown, visibleGroups,
    statuses: groups.map(g => g.status),
  };
}

export type BoardFilter = ReturnType<typeof useBoardFilter>;

export function BoardStats({ data }: { data: DashboardData }) {
  // Every group has at least one card, so each stat card links to its
  // section.
  return (
    <div class="stats-bar animate-in delay-1">
      {data.groups.map((g, i) => (
        <a key={g.status} class={`stat-card ${groupColor(i)}`} href={`#${groupId(g.status, i)}`}>
          <span class="stat-value"><AnimatedValue value={g.items.length} /></span>
          <span class="stat-label">{g.status}</span>
        </a>
      ))}
      <a class="stat-card purple" href="/done">
        <span class="stat-value"><AnimatedValue value={data.doneTotal} /></span>
        <span class="stat-label">Done</span>
      </a>
      <a class="stat-card teal" href="/filed">
        <span class="stat-value"><AnimatedValue value={data.filed.length} /></span>
        <span class="stat-label">Filed by me</span>
      </a>
    </div>
  );
}

export function BoardFilterBar({ board }: { board: BoardFilter }) {
  return (
    <div class="filter-bar animate-in delay-2">
      <select
        class="filter-select"
        aria-label="Filter by status"
        value={board.statusFilter}
        onChange={e => board.setStatusFilter((e.target as HTMLSelectElement).value)}
      >
        <option value="all">All Statuses</option>
        {board.statuses.map(st => (
          <option key={st} value={st}>{st}</option>
        ))}
      </select>
      {board.repos.length > 1 && (
        <select
          class="filter-select"
          aria-label="Filter by repository"
          value={board.repoFilter}
          onChange={e => board.setRepoFilter((e.target as HTMLSelectElement).value)}
        >
          <option value="all">All Repos</option>
          {board.repos.map(r => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
      )}
      <input
        class="filter-input"
        aria-label="Search cards"
        placeholder="Search cards…"
        value={board.q}
        onInput={e => board.setQ((e.target as HTMLInputElement).value)}
      />
      <span class="filter-count">Showing {board.shown} of {board.total} cards</span>
    </div>
  );
}

export function BoardList({ data, selectedKey, onSelect, board }:
  { data: DashboardData; selectedKey: string | null; onSelect: (k: string | null) => void; board: BoardFilter }) {
  const done = data.doneCards.slice(0, BOARD_DONE_CARDS);
  return (
    <div class="pr-list">
      {board.shown === 0 && <p class="pr-list-empty">No cards to display</p>}
      {board.visibleGroups.map(g => {
        const items = g.items.filter(board.match);
        if (!items.length) return null;
        return (
          <section key={g.status} id={groupId(g.status, data.groups.indexOf(g))} class="pr-section">
            <div class="pr-section-header">
              <span class={`pr-section-dot ${groupColor(data.groups.indexOf(g))}`} aria-hidden="true" />
              <span class="pr-section-title">{g.status}</span>
              <span class="pr-section-count">{items.length}</span>
            </div>
            {items.map(i => {
              const p = pill(i);
              const badge = i.pr && prBadge(i.pr);
              return (
                // The row is a plain container (a mouse click target anywhere
                // on it). Button semantics live on .pr-row-main, which wraps
                // only the key + summary: a role="button" row holding the PR
                // <a> nested an interactive control inside a button, which
                // ARIA forbids (audit M15). The link stays its own tab stop
                // beside the button.
                // pr-row--attention: the card has an entry in Needs Attention
                // (#172); it stays in its status group, marked.
                <div
                  key={i.key}
                  class={`pr-row ${selectedKey === i.key ? 'pr-row--selected' : ''} ${i.attention.length ? 'pr-row--attention' : ''}`}
                  onClick={() => onSelect(i.key)}
                >
                  <button
                    type="button"
                    class="pr-row-main"
                    data-row-key={i.key}
                    aria-current={selectedKey === i.key ? 'true' : undefined}
                    onKeyDown={(e: KeyboardEvent) => {
                      // A native button's key activation fires a click that
                      // bubbles to the row; handling the keys explicitly (and
                      // preventing that default) keeps Enter/Space selecting
                      // even where no click is synthesized. Selecting twice is
                      // idempotent either way.
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelect(i.key);
                      }
                    }}
                  >
                    {i.attention.length > 0 && <span class="attention-dot" role="img" aria-label="Needs attention" />}
                    <span class="pr-row-id">{i.key}</span>
                    <span class="pr-row-title">{i.summary}</span>
                  </button>
                  {!!i.fixVersions?.length && <span class="pill pill--muted">{i.fixVersions.join(', ')}</span>}
                  {i.pr && (
                    <a class="pr-row-id" href={i.pr.url} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>
                      {i.pr.repo.split('/')[1]}#{i.pr.number}
                    </a>
                  )}
                  {badge && <span class={badge.cls}>{badge.text}</span>}
                  {p && <span class={p.cls}>{p.text}</span>}
                  <span class="pr-row-age">{ago(i.updatedAt)}</span>
                  {i.trail?.[0] && <span class="pr-row-trail">{trailLine(i.trail[0])}</span>}
                </div>
              );
            })}
          </section>
        );
      })}
      {/* Done cards, collapsed at the bottom (#171). The newest only; the
          Done page lists them all. */}
      {done.length > 0 && (
        <details class="pr-section board-done">
          <summary class="pr-section-header">
            <span class="pr-section-dot muted" aria-hidden="true" />
            <span class="pr-section-title">Done</span>
            <span class="pr-section-count">{data.doneTotal}</span>
          </summary>
          {done.map(d => (
            <div key={d.key} class="pr-row">
              <span class="pr-row-id">{d.key}</span>
              <a class="pr-row-title" href={d.jiraUrl} target="_blank" rel="noopener noreferrer">{d.summary}</a>
              <span class="pr-row-age">{ago(d.doneAt)}</span>
            </div>
          ))}
          {data.doneTotal > done.length && <a class="pr-row" href="/done">All {data.doneTotal} on the Done page</a>}
        </details>
      )}
    </div>
  );
}
