// @vitest-environment happy-dom
//
// Component tests for the board: the filter/search derivations and the
// rendered group/row/stat markup. All of this rode on manual testing until
// the SSE work brought a DOM environment into the repo.
import { test, expect, vi, beforeEach } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { useBoardFilter, BoardList, BoardStats, BoardFilterBar, ago, agoShort, prBadge } from './board.js';
import type { DashboardData, Item, PrRef } from './types.js';

const pr = (overrides: Partial<PrRef> = {}): PrRef => ({
  repo: 'acme/webapp', number: 12, url: 'https://github.com/acme/webapp/pull/12', branch: 'b',
  state: 'open', ciStatus: 'passing', reviewState: 'none', isDraft: false, ...overrides,
});

const item = (overrides: Partial<Item> = {}): Item => ({
  key: 'P-1', summary: 'Fix the thing', jiraStatus: 'In Progress', jiraUrl: 'https://j/browse/P-1',
  attention: [], newComments: [], comments: [], pr: null,
  createdAt: null, updatedAt: null, daysSinceActivity: null,
  ...overrides,
});

// Groups in the order given, as the server sends them.
const data = (groups: Record<string, Item[]> = {}): DashboardData => ({
  updatedAt: '2026-08-01T00:00:00Z', errors: { jira: null, github: null }, needsAttention: [], queue: [], reviewRequests: [],
  groups: Object.entries(groups).map(([status, items]) => ({ status, items })),
  filed: [], unlinkedPrs: [], doneCards: [], doneTotal: 3, newlyDone: [], recentActivity: [], prLog: [],
});

let board: ReturnType<typeof useBoardFilter>;
let host: HTMLElement;

function mountFilter(d: DashboardData | null) {
  function Probe() {
    board = useBoardFilter(d);
    return null;
  }
  host = document.createElement('div');
  act(() => { render(h(Probe, null), host); });
}

beforeEach(() => {
  // Reduced motion keeps AnimatedValue synchronous (no rAF) so stat counts
  // are assertable on first render.
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
});

// --- filtering ---

test('search matches key and summary case-insensitively, and counts reflect it', () => {
  const d = data({ 'In Progress': [item({ key: 'P-1', summary: 'Fix login' }), item({ key: 'P-2', summary: 'Charts' })] });
  mountFilter(d);

  expect(board.total).toBe(2);
  act(() => { board.setQ('LOGIN'); });
  expect(board.shown).toBe(1);
  expect(d.groups[0]!.items.filter(board.match).map(i => i.key)).toEqual(['P-1']);

  act(() => { board.setQ('p-2'); });
  expect(d.groups[0]!.items.filter(board.match).map(i => i.key)).toEqual(['P-2']);
});

test('the repo filter hides cards with no linked PR, and repos are distinct and sorted', () => {
  const d = data({
    'In Progress': [
      item({ key: 'P-1', pr: pr({ repo: 'acme/webapp' }) }),
      item({ key: 'P-2', pr: pr({ repo: 'acme/api' }) }),
      item({ key: 'P-3', pr: null }),
      item({ key: 'P-4', pr: pr({ repo: 'acme/webapp' }) }),
    ],
  });
  mountFilter(d);

  expect(board.repos).toEqual(['acme/api', 'acme/webapp']);

  act(() => { board.setRepoFilter('acme/webapp'); });
  expect(d.groups[0]!.items.filter(board.match).map(i => i.key)).toEqual(['P-1', 'P-4']);
});

test('the status filter narrows to one group', () => {
  const d = data({ 'In Progress': [item({ key: 'P-1' })], 'Code Review': [item({ key: 'P-2', jiraStatus: 'Code Review' })] });
  mountFilter(d);

  expect(board.statuses).toEqual(['In Progress', 'Code Review']);
  act(() => { board.setStatusFilter('Code Review'); });
  expect(board.shown).toBe(1);
  expect(board.visibleGroups.map(g => g.status)).toEqual(['Code Review']);
});

// --- rendered markup ---

function mountList(d: DashboardData, onSelect = vi.fn()) {
  function Harness() {
    const b = useBoardFilter(d);
    return h(BoardList, { data: d, selectedKey: null, onSelect, board: b });
  }
  host = document.createElement('div');
  document.body.append(host);
  act(() => { render(h(Harness, null), host); });
  return onSelect;
}

test('every external PR link carries rel="noopener noreferrer"', () => {
  const d = data({
    'In Progress': [item({ key: 'P-1', pr: pr() })],
    'Code Review': [item({ key: 'P-2', jiraStatus: 'Code Review', pr: pr({ number: 34, reviewState: 'approved' }) })],
  });
  d.doneCards = [{ key: 'P-0', summary: 'Shipped', jiraStatus: 'Done', jiraUrl: 'https://j/browse/P-0', pr: null, doneAt: null }];
  mountList(d);

  const links = [...host.querySelectorAll('a[target="_blank"]')];
  expect(links.length).toBe(3);
  // The audit found this drifted on exactly one anchor; assert on all of them
  // rather than a representative sample.
  for (const a of links) expect(a.getAttribute('rel')).toBe('noopener noreferrer');
});

test('a card shows its latest trail event as one muted line; a card without a trail (older snapshot) shows none (#174)', () => {
  const at = new Date(Date.now() - 2 * 3600_000).toISOString();
  mountList(data({ 'In Progress': [
    item({ key: 'P-1', trail: [{ kind: 'review', text: 'Kevin approved', actor: 'Kevin', at }, { kind: 'pr_opened', text: 'PR opened', actor: null, at }] }),
    item({ key: 'P-2' }),
  ] }));
  expect([...host.querySelectorAll('.pr-row-trail')].map(e => e.textContent)).toEqual(['Kevin approved, 2h ago']);
});

test('clicking a row selects it; clicking its PR link does not', () => {
  const onSelect = mountList(data({ 'In Progress': [item({ key: 'P-1', pr: pr() })] }));

  const row = host.querySelector('.pr-row')!;
  act(() => { row.dispatchEvent(new Event('click', { bubbles: true })); });
  expect(onSelect).toHaveBeenCalledWith('P-1');

  onSelect.mockClear();
  const link = host.querySelector('a[target="_blank"]')!;
  act(() => { link.dispatchEvent(new Event('click', { bubbles: true })); });
  expect(onSelect).not.toHaveBeenCalled(); // stopPropagation keeps the row out of it
});

test('rows are keyboard-operable with Enter and Space on the row button', () => {
  const onSelect = mountList(data({ 'In Progress': [item({ key: 'P-1' })] }));
  const btn = host.querySelector('.pr-row .pr-row-main')!;
  expect(btn.tagName).toBe('BUTTON');
  expect(btn.getAttribute('type')).toBe('button');

  for (const key of ['Enter', ' ']) {
    onSelect.mockClear();
    act(() => { btn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
    expect(onSelect).toHaveBeenCalledWith('P-1');
  }
});

// Audit M15: the row used to be role="button" wrapping the PR <a>, an
// interactive control nested in a button. Now the row is a plain container,
// the button holds only key + summary, and the link is its sibling.
test('the row button contains no links, and the PR link is a sibling tab stop', () => {
  mountList(data({ 'In Progress': [item({ key: 'P-1', pr: pr() })] }));
  const row = host.querySelector('.pr-row')!;
  expect(row.getAttribute('role')).toBeNull();
  expect(row.hasAttribute('tabindex')).toBe(false);

  const btn = row.querySelector('button.pr-row-main')!;
  expect(btn.querySelectorAll('a, button, input, select, [tabindex]')).toHaveLength(0);
  expect(btn.textContent).toContain('P-1');

  const link = row.querySelector('a[target="_blank"]')!;
  expect(link.parentElement).toBe(row);
  expect(btn.contains(link)).toBe(false);
});

test('the search input has an accessible name', () => {
  function Harness() {
    const b = useBoardFilter(data());
    return h(BoardFilterBar, { board: b });
  }
  host = document.createElement('div');
  document.body.append(host);
  act(() => { render(h(Harness, null), host); });
  expect(host.querySelector('.filter-input')!.getAttribute('aria-label')).toBe('Search cards');
});

test('CI failing and unread comments wear the attention pill; the PR badge sits beside it', () => {
  mountList(data({
    'In Progress': [
      item({ key: 'P-1', pr: pr({ ciStatus: 'failing' }) }),
      item({ key: 'P-2', pr: pr({ state: 'merged' }) }),
      item({ key: 'P-3', pr: pr({ state: 'merged' }), newComments: [{ source: 'github', author: 'a', body: 'b', createdAt: null }] }),
    ],
  }));

  const pills = [...host.querySelectorAll('.pill')].map(p => p.textContent);
  expect(pills).toEqual(['Open · CI ✗', 'CI Failing', 'Merged', 'Merged', '1 new comment']);
});

// #171: key, title, fix version and a compact PR badge on every card.
test('a card shows its fix version and PR badge', () => {
  mountList(data({ 'In Test': [item({ key: 'P-1', jiraStatus: 'In Test', fixVersions: ['2026.9', '2026.10'], pr: pr({ reviewState: 'approved' }) })] }));
  const row = host.querySelector('.pr-row')!;
  expect(row.textContent).toContain('P-1');
  expect(row.textContent).toContain('Fix the thing');
  expect([...row.querySelectorAll('.pill')].map(p => p.textContent)).toEqual(['2026.9, 2026.10', 'Open · CI ✓ · Approved']);
});

test('prBadge: draft/open/merged/closed, with CI and review only while open', () => {
  expect(prBadge(pr({ isDraft: true, ciStatus: 'pending', reviewState: 'none' }))).toEqual({ text: 'Draft · CI …', cls: 'pill pill--muted' });
  expect(prBadge(pr({ ciStatus: 'failing', reviewState: 'changes_requested' })).text).toBe('Open · CI ✗ · Changes requested');
  expect(prBadge(pr({ ciStatus: 'unknown', reviewState: 'review_required' })).text).toBe('Open · Review required');
  expect(prBadge(pr({ state: 'merged', reviewState: 'approved' }))).toEqual({ text: 'Merged', cls: 'pill pill--green' });
  expect(prBadge(pr({ state: 'closed' })).text).toBe('Closed');
});

// A quiet flag since #173: a pill on the card, no Needs Attention highlight.
test('a card missing QA instructions wears a pill', () => {
  mountList(data({ 'In Test': [item({ key: 'P-1', jiraStatus: 'In Test', flags: ['missing_qa_instructions'] })] }));
  expect([...host.querySelectorAll('.pill')].map(p => p.textContent)).toEqual(['No QA Instructions']);
  expect(host.querySelector('.pr-row--attention')).toBeNull();
});

// #172: a card with a Needs Attention entry stays in its status group, marked.
test('a card in Needs Attention is highlighted where it sits', () => {
  mountList(data({ 'In Progress': [item({ key: 'P-1', attention: ['ci_failing'] }), item({ key: 'P-2' })] }));
  const rows = [...host.querySelectorAll('.pr-row')];
  expect(rows.map(r => r.classList.contains('pr-row--attention'))).toEqual([true, false]);
  expect(rows[0]!.querySelector('.attention-dot')!.getAttribute('aria-label')).toBe('Needs attention');
});

// #171 review: "In Test" and "In-Test" slugged to the same anchor, and an
// all-emoji status to "status--".
test('section anchors stay unique when statuses slug alike', () => {
  mountList(data({ 'In Test': [item()], 'In-Test': [item({ key: 'P-2' })], '🚧': [item({ key: 'P-3' })] }));
  expect([...host.querySelectorAll('section.pr-section')].map(s => s.id)).toEqual(['status-0-in-test', 'status-1-in-test', 'status-2']);
});

// #171 review: a filter on a status that left the board showed an empty
// board under a blank select.
test('a status filter whose group disappears or is re-cased falls back sensibly', () => {
  let d = data({ 'In Progress': [item()], 'Code Review': [item({ key: 'P-2' })] });
  function Harness() { board = useBoardFilter(d); return h(BoardFilterBar, { board }); }
  host = document.createElement('div');
  act(() => { render(h(Harness, null), host); });
  act(() => { board.setStatusFilter('In Progress'); });
  expect(board.shown).toBe(1);

  d = data({ 'in progress': [item()], 'Code Review': [item({ key: 'P-2' })] });
  act(() => { render(h(Harness, null), host); });
  expect(board.statusFilter).toBe('in progress');
  expect(board.shown).toBe(1);
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="Filter by status"]')!.value).toBe('in progress');

  d = data({ 'Code Review': [item({ key: 'P-2' })] });
  act(() => { render(h(Harness, null), host); });
  expect(board.statusFilter).toBe('all');
  expect(board.shown).toBe(1);
});

test('groups render in the order the server sent them, one section each', () => {
  mountList(data({ 'Code Review': [item({ key: 'P-2' })], 'In Progress': [item({ key: 'P-1' }), item({ key: 'P-3' })] }));
  const sections = [...host.querySelectorAll('section.pr-section')];
  expect(sections.map(s => s.querySelector('.pr-section-title')!.textContent)).toEqual(['Code Review', 'In Progress']);
  expect(sections.map(s => s.id)).toEqual(['status-0-code-review', 'status-1-in-progress']);
  expect(sections[1]!.querySelector('.pr-section-count')!.textContent).toBe('2');
});

test('an empty board renders the empty state instead of empty sections', () => {
  mountList(data());
  expect(host.querySelector('.pr-list-empty')?.textContent).toBe('No cards to display');
  expect(host.querySelectorAll('.pr-section')).toHaveLength(0);
});

test('Done cards sit collapsed at the bottom, newest 20, with a link to the rest', () => {
  const d = data({ 'In Progress': [item()] });
  d.doneCards = Array.from({ length: 25 }, (_, i) => ({ key: `D-${i}`, summary: `Done ${i}`, jiraStatus: 'Done', jiraUrl: `https://j/browse/D-${i}`, pr: null, doneAt: null }));
  d.doneTotal = 25;
  mountList(d);
  const done = host.querySelector('details.board-done')!;
  expect(host.querySelector('.pr-list')!.lastElementChild).toBe(done);
  expect(done.hasAttribute('open')).toBe(false);
  expect(done.querySelector('summary')!.textContent).toContain('25');
  expect(done.querySelectorAll('.pr-row-id')).toHaveLength(20);
  expect(done.querySelector('a[href="/done"]')!.textContent).toBe('All 25 on the Done page');
});

test('stat cards: one per group linking to its section, then Done', () => {
  const d = data({ 'In Progress': [item()], 'Code Review': [item({ key: 'P-2' })] });
  host = document.createElement('div');
  act(() => { render(h(BoardStats, { data: d }), host); });

  const cards = [...host.querySelectorAll('.stat-card')];
  expect(cards.map(c => c.querySelector('.stat-label')!.textContent)).toEqual(['In Progress', 'Code Review', 'Done', 'Filed by me']);
  expect(cards[0]!.getAttribute('href')).toBe('#status-0-in-progress');
  expect(cards[1]!.getAttribute('href')).toBe('#status-1-code-review');
});

test('the Filed by me stat card always links to /filed', () => {
  host = document.createElement('div');
  act(() => { render(h(BoardStats, { data: data() }), host); });
  const filedCard = [...host.querySelectorAll('.stat-card')].find(c => c.textContent?.includes('Filed by me'))!;
  expect(filedCard.tagName).toBe('A');
  expect(filedCard.getAttribute('href')).toBe('/filed');
});

test('agoShort() reads minutes and hours, a future time as just now, then whole days (#174)', () => {
  const now = Date.now();
  expect(agoShort(new Date(now + 3600_000).toISOString())).toBe('just now');
  expect(agoShort(new Date(now - 30_000).toISOString())).toBe('just now');
  expect(agoShort(new Date(now - 5 * 60_000).toISOString())).toBe('5m ago');
  expect(agoShort(new Date(now - 2 * 3600_000).toISOString())).toBe('2h ago');
  expect(agoShort(new Date(now - 3 * 86400000).toISOString())).toBe('3d ago');
});

test('ago() reads today as "today" and older dates in whole days', () => {
  const now = Date.now();
  expect(ago(null)).toBe('');
  expect(ago(new Date(now).toISOString())).toBe('today');
  expect(ago(new Date(now - 3 * 86400000).toISOString())).toBe('3d ago');
});
