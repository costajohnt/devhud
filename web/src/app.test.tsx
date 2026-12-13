// @vitest-environment happy-dom
//
// Shell-level tests for App: the three top-level render branches (skeleton,
// server-unreachable, board), the tab-title and celebration side effects, and
// the detail panel's action wiring — Acknowledge reaches /api/action
// through the real useData().act().
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { App } from './app.js';
import type { DashboardData, Item, QueueEntry } from './types.js';

class StubEventSource {
  static instances: StubEventSource[] = [];
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  listeners: Record<string, ((ev: { data: string }) => void) | undefined> = {};
  closed = false;
  constructor(public url: string) { StubEventSource.instances.push(this); }
  addEventListener(name: string, fn: (ev: { data: string }) => void) { this.listeners[name] = fn; }
  close() { this.closed = true; }
  emit(d: unknown) { this.onmessage?.({ data: JSON.stringify(d) }); }
}

const item = (overrides: Partial<Item> = {}): Item => ({
  key: 'P-1', summary: 'Fix the thing', jiraStatus: 'In Progress', jiraUrl: 'https://j/browse/P-1',
  attention: [], newComments: [], comments: [], pr: null,
  createdAt: null, updatedAt: null, daysSinceActivity: null,
  ...overrides,
});

const snap = (overrides: Partial<DashboardData> = {}): DashboardData => ({
  updatedAt: '2026-08-01T00:00:00Z', errors: { jira: null, github: null }, needsAttention: [], reviewRequests: [],
  groups: [], filed: [], unlinkedPrs: [], doneCards: [], doneTotal: 0,
  newlyDone: [], recentActivity: [], prLog: [], ...overrides,
});
// One In Progress group holding these cards.
const inProgress = (...items: Item[]) => [{ status: 'In Progress', items }];

let host: HTMLElement;
const es = () => StubEventSource.instances[0]!;

// App reads localStorage on its very first render (getInitialTheme), and
// whether the DOM environment supplies one turns out to be Node-version
// dependent: under Node 26 the global came back undefined and every test in
// this file died before rendering, while 22.18 was fine. Supplying our own
// removes the dependency entirely and makes theme state deterministic
// per-test. defineProperty is the fallback for environments where the global
// is already installed and not merely absent.
function installLocalStorage() {
  const store = new Map<string, string>();
  const impl = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };
  try {
    vi.stubGlobal('localStorage', impl);
  } catch {
    Object.defineProperty(globalThis, 'localStorage', { value: impl, configurable: true, writable: true });
  }
}

beforeEach(() => {
  StubEventSource.instances.length = 0;
  vi.stubGlobal('EventSource', StubEventSource);
  // Reduced motion short-circuits both fireConfetti (no canvas-confetti
  // import) and AnimatedValue's rAF loop, so counts render synchronously.
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal('scrollTo', vi.fn());
  installLocalStorage();
  document.title = '';
  host = document.createElement('div');
  document.body.append(host);
  act(() => { render(h(App, null), host); });
});

afterEach(() => {
  // Guarded: if beforeEach ever fails before assigning `host`, teardown
  // shouldn't bury the real error under a second one from rendering into
  // undefined — which is exactly how the localStorage failure above
  // presented in CI.
  if (host) {
    act(() => { render(null, host); });
    host.remove();
  }
  vi.unstubAllGlobals();
});

test('renders and toggles the theme when localStorage access throws (blocked site data)', () => {
  act(() => { render(null, host); });
  const blocked = () => { throw new DOMException('blocked', 'SecurityError'); };
  vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
  act(() => { render(h(App, null), host); });
  expect(host.querySelector('.skeleton-wrapper')).not.toBeNull();
  act(() => { StubEventSource.instances.at(-1)!.emit(snap()); });
  expect(host.querySelector('.skeleton-wrapper')).toBeNull();
  const before = document.documentElement.dataset.theme;
  const toggle = host.querySelector<HTMLElement>('.theme-toggle');
  expect(toggle).not.toBeNull();
  act(() => { toggle!.click(); });
  expect(document.documentElement.dataset.theme).not.toBe(before);
});

test('renders the loading skeleton before any snapshot arrives', () => {
  expect(host.querySelector('.skeleton-wrapper')).not.toBeNull();
  expect(host.textContent).toContain('Loading…');
});

test('a connection error with no data yet shows the unreachable state, not a stuck skeleton', () => {
  act(() => { es().onerror?.(); });
  // The skeleton would otherwise sit on top of an error banner nobody can see.
  expect(host.querySelector('.skeleton-wrapper')).toBeNull();
  expect(host.textContent).toContain('Server unreachable.');
  expect(host.querySelector('.shell-retry')).not.toBeNull();
});

test('the connect event renders the board and the in-flight/done counters', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()), doneTotal: 4 })); });

  expect(host.querySelector('.dashboard')).not.toBeNull();
  expect(host.textContent).toContain('Fix the thing');
  const stats = host.querySelector('.header-stats')!.textContent!;
  expect(stats).toContain('1');
  expect(stats).toContain('in flight');
  expect(stats).toContain('4');
});

test('the celebrate button explains itself instead of doing nothing (#54)', async () => {
  act(() => { es().emit(snap()); });

  // beforeEach stubs matchMedia to match 'reduce', so fireConfetti returns
  // 'reduced-motion' and never touches canvas-confetti. Before #54 that was a
  // completely silent click; now it has to say why.
  const btn = host.querySelector('.celebrate-btn') as HTMLButtonElement;
  expect(btn).not.toBeNull();
  expect(host.querySelector('.celebration-toast')).toBeNull();

  await act(async () => { btn.click(); await Promise.resolve(); });

  const toast = host.querySelector('.celebration-toast')!;
  expect(toast).not.toBeNull();
  expect(toast.textContent).toContain('reduced motion');
});

test('the tab title carries the Needs Attention count and clears when it empties', () => {
  act(() => { es().emit(snap({ needsAttention: [entry('P-1'), entry('P-2')] })); });
  expect(document.title).toBe('(2) devhud');

  act(() => { es().emit(snap({ updatedAt: '2026-08-01T00:05:00Z' })); });
  expect(document.title).toBe('devhud');
});

test('a fresh snapshot with newlyDone raises the celebration toast, which is dismissable', () => {
  act(() => { es().emit(snap()); });                                    // connect replay: no toast
  expect(host.querySelector('.celebration-toast')).toBeNull();

  act(() => { es().emit(snap({ updatedAt: '2026-08-01T00:05:00Z', newlyDone: ['P-9'] })); });
  const toast = host.querySelector('.celebration-toast')!;
  expect(toast.textContent).toContain('P-9 done');

  act(() => { host.querySelector('.celebration-toast-dismiss')!.dispatchEvent(new Event('click', { bubbles: true })); });
  expect(host.querySelector('.celebration-toast')).toBeNull();
});

test('the connect replay does not celebrate a persisted newlyDone', () => {
  // newlyDone survives in the persisted snapshot until the next refresh, so
  // the very first event of a page load must not fire the toast.
  act(() => { es().emit(snap({ newlyDone: ['P-9'] })); });
  expect(host.querySelector('.celebration-toast')).toBeNull();
});

test('partial-source failures surface as banners without hiding the board', () => {
  act(() => { es().emit(snap({ errors: { jira: 'Jira 500', github: null }, groups: inProgress(item()) })); });

  expect(host.textContent).toContain('Jira fetch failed: Jira 500');
  expect(host.querySelector('.dashboard')).not.toBeNull();
  expect(host.textContent).toContain('Fix the thing');
});

// --- detail panel + actions ---

function selectFirstRow() {
  act(() => { host.querySelector('.pr-row')!.dispatchEvent(new Event('click', { bubbles: true })); });
}

test('selecting a row opens the detail panel', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  expect(host.querySelector('.pr-detail-fields')).toBeNull();

  selectFirstRow();
  expect(host.querySelector('.pr-detail-fields')).not.toBeNull();
});

// --- focus contract + announcements (audit M16 / aria-live) ---

const rowButton = (key = 'P-1') =>
  [...host.querySelectorAll<HTMLButtonElement>('.pr-row-main')].find(b => b.dataset.rowKey === key)!;

test('Enter on a row button opens the panel and moves focus into it', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  const btn = rowButton();
  btn.focus();
  act(() => { btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });

  const panel = host.querySelector<HTMLElement>('.pr-detail')!;
  expect(panel).not.toBeNull();
  expect(panel.getAttribute('role')).toBe('complementary');
  expect(panel.getAttribute('aria-label')).toContain('P-1');
  expect(panel.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(panel);
});

test('Escape closes the panel and returns focus to the row button that opened it', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  act(() => { rowButton().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const panel = host.querySelector<HTMLElement>('.pr-detail')!;

  act(() => { panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(host.querySelector('.pr-detail')).toBeNull();
  expect(document.activeElement).toBe(rowButton());
});

test('a live snapshot re-rendering the open panel does not steal focus', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  act(() => { rowButton().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  // User tabs back out to the board while the panel stays open.
  rowButton().focus();
  act(() => {
    es().emit(snap({ updatedAt: '2026-08-01T00:05:00Z', groups: inProgress(item({ summary: 'Fix the thing, v2' })) }));
  });
  expect(host.querySelector('.pr-detail')).not.toBeNull();
  expect(document.activeElement).toBe(rowButton());
});

test('the toast and action live regions are mounted before any message arrives', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  const toastRegion = host.querySelector('.toast-region')!;
  expect(toastRegion.getAttribute('role')).toBe('status');
  expect(toastRegion.getAttribute('aria-live')).toBe('polite');
  expect(toastRegion.textContent).toBe('');
  const announcer = host.querySelector('.action-announcer')!;
  expect(announcer.getAttribute('aria-live')).toBe('polite');
  expect(announcer.classList.contains('sr-only')).toBe(true);
  expect(announcer.textContent).toBe('');
});

// The success path is four promises deep (POST, its status check, the
// follow-up GET /api/data, its json()); flush a few rounds.
async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => {});
}

// #171 review: To Do and Blocked cards have nothing to ack, and a stray
// click would still advance the seen horizons.
test('Acknowledge is offered only when the card has something to acknowledge', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  selectFirstRow();
  expect(host.querySelector('.action-bar')).toBeNull();

  act(() => { es().emit(snap({ updatedAt: '2026-08-01T00:05:00Z', groups: inProgress(item({ newComments: [{ source: 'jira', author: 'qa', body: 'b', createdAt: null }] })) })); });
  expect([...host.querySelectorAll('.action-bar button')].map(b => b.textContent)).toEqual(['Acknowledge']);
});

test('a successful ack is announced in the live region', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(snap({ groups: inProgress(item({ attention: ['ci_failing'] })) })) })));
  act(() => { es().emit(snap({ groups: inProgress(item({ attention: ['ci_failing'] })) })); });
  selectFirstRow();
  const announcer = host.querySelector('.action-announcer')!;

  // Pins went with the bucket board (#171): no move control, no Unpin.
  expect(host.querySelector('.action-bar select')).toBeNull();
  expect([...host.querySelectorAll('.action-bar button')].map(b => b.textContent)).toEqual(['Acknowledge']);

  const ackBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Acknowledge')!;
  await act(async () => { ackBtn.dispatchEvent(new Event('click', { bubbles: true })); });
  await settle();
  expect(announcer.textContent).toContain('Acknowledged P-1');
});

test('a failed action is not announced as a success', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) })));
  act(() => { es().emit(snap({ groups: inProgress(item({ attention: ['ci_failing'] })) })); });
  selectFirstRow();
  const ackBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Acknowledge')!;
  await act(async () => { ackBtn.dispatchEvent(new Event('click', { bubbles: true })); });
  await act(async () => {});
  expect(host.querySelector('.action-announcer')!.textContent).toBe('');
});

test('a failed action surfaces a dismissable error banner', async () => {
  const fetchSpy = vi.fn(() => Promise.resolve({
    ok: false, status: 400, json: () => Promise.resolve({ error: 'reason must be one of …' }),
  }));
  vi.stubGlobal('fetch', fetchSpy);

  act(() => { es().emit(snap({ groups: inProgress(item({ attention: ['ci_failing'] })) })); });
  selectFirstRow();
  const ackBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Acknowledge')!;
  await act(async () => { ackBtn.dispatchEvent(new Event('click', { bubbles: true })); });
  // act() flushes the click, but the error is set two microtasks deep (the
  // fetch promise, then res.json()); a second empty flush lets that settle.
  await act(async () => {});

  expect(fetchSpy).toHaveBeenCalled();
  expect(host.textContent).toContain('Action failed: reason must be one of');
  act(() => { host.querySelector('.error-banner-dismiss')!.dispatchEvent(new Event('click', { bubbles: true })); });
  expect(host.textContent).not.toContain('Action failed');
});

test('unmounting closes the event stream', () => {
  act(() => { render(null, host); });
  expect(es().closed).toBe(true);
});

// --- attention notifications ---

// Minimal Notification stand-in: happy-dom has none, and the app must also
// behave when a browser doesn't either (the bell hides entirely).
class StubNotification {
  static permission = 'default';
  static requested = 0;
  static grantOnRequest = 'granted';
  static fired: { title: string; body?: string; tag?: string }[] = [];
  onclick: (() => void) | null = null;
  constructor(public title: string, public options?: { body?: string; tag?: string }) {
    StubNotification.fired.push({ title, ...options });
  }
  close() {}
  static requestPermission() {
    StubNotification.requested++;
    StubNotification.permission = StubNotification.grantOnRequest;
    return Promise.resolve(StubNotification.permission);
  }
}

function installNotification(permission = 'default', grantOnRequest = 'granted') {
  StubNotification.permission = permission;
  StubNotification.grantOnRequest = grantOnRequest;
  StubNotification.requested = 0;
  StubNotification.fired = [];
  vi.stubGlobal('Notification', StubNotification);
}

// document.hidden is a getter in happy-dom; redefine it per-test.
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
}

function remount() {
  act(() => { render(null, host); });
  StubEventSource.instances.length = 0;
  act(() => { render(h(App, null), host); });
}

const entry = (key: string, reason = 'ci_failing'): QueueEntry => ({
  id: `${key}:${reason}`, kind: 'card', key, summary: `summary ${key}`, reason, priority: 1,
  title: `CI failing on o/r#1`, detail: null, url: 'https://gh/pr/1', at: null,
});

const attentionSnap = (keys: string[], updatedAt = '2026-08-01T00:05:00Z') => snap({
  updatedAt,
  needsAttention: keys.map(k => entry(k)),
});

test('the bell is hidden entirely when the browser has no Notification API', () => {
  act(() => { es().emit(snap()); });
  const labels = [...host.querySelectorAll('button')].map(b => b.getAttribute('aria-label'));
  expect(labels.some(l => l?.includes('notifications'))).toBe(false);
});

test('turning the bell on requests permission once and remembers the choice', async () => {
  installNotification('default');
  remount();
  act(() => { es().emit(snap()); });

  const bell = () => [...host.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.includes('notifications'))!;
  expect(bell().getAttribute('aria-pressed')).toBe('false');

  await act(async () => { bell().dispatchEvent(new Event('click', { bubbles: true })); });
  await act(async () => {}); // requestPermission resolves a tick after the click
  expect(StubNotification.requested).toBe(1);
  expect(bell().getAttribute('aria-pressed')).toBe('true');
  expect(localStorage.getItem('devhud-notify')).toBe('1');

  // Off again, without re-prompting.
  await act(async () => { bell().dispatchEvent(new Event('click', { bubbles: true })); });
  await act(async () => {});
  expect(bell().getAttribute('aria-pressed')).toBe('false');
  expect(localStorage.getItem('devhud-notify')).toBe('0');
  expect(StubNotification.requested).toBe(1);
});

test('a blocked permission explains itself instead of silently doing nothing', async () => {
  installNotification('default', 'denied');
  remount();
  act(() => { es().emit(snap()); });

  const bell = [...host.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.includes('notifications'))!;
  await act(async () => { bell.dispatchEvent(new Event('click', { bubbles: true })); });
  await act(async () => {});

  expect(host.textContent).toContain('Notifications are blocked for this site');
  expect(localStorage.getItem('devhud-notify')).not.toBe('1');
});

test('a new Needs Attention entry on a hidden tab fires one notification', () => {
  installNotification('granted');
  localStorage.setItem('devhud-notify', '1');
  remount();
  setHidden(true);

  act(() => { es().emit(attentionSnap(['P-1'], '2026-08-01T00:00:00Z')); }); // connect replay: baseline
  expect(StubNotification.fired).toEqual([]);

  act(() => { es().emit(attentionSnap(['P-1', 'P-2'])); });
  expect(StubNotification.fired).toHaveLength(1);
  expect(StubNotification.fired[0]!.title).toBe('Needs attention');
  expect(StubNotification.fired[0]!.body).toBe('P-2: CI failing on o/r#1');
  expect(StubNotification.fired[0]!.tag).toBe('devhud-attention');
});

// #184 review: notifications keyed on the entry alone never fired for a newer
// event on an entry that stayed (another failing push, a newer comment).
test('a newer event on an entry that never left fires a notification', () => {
  installNotification('granted');
  localStorage.setItem('devhud-notify', '1');
  remount();
  setHidden(true);
  const snapAt = (eventId: string, updatedAt: string) => snap({ updatedAt, needsAttention: [{ ...entry('P-1'), eventId }] });

  act(() => { es().emit(snapAt('sha1', '2026-08-01T00:00:00Z')); }); // connect replay: baseline
  act(() => { es().emit(snapAt('sha1', '2026-08-01T00:05:00Z')); });
  expect(StubNotification.fired).toEqual([]);
  act(() => { es().emit(snapAt('sha2', '2026-08-01T00:10:00Z')); });
  expect(StubNotification.fired).toHaveLength(1);
  expect(StubNotification.fired[0]!.body).toBe('P-1: CI failing on o/r#1');
});

test('nothing fires while the tab is visible', () => {
  installNotification('granted');
  localStorage.setItem('devhud-notify', '1');
  remount();
  setHidden(false);

  act(() => { es().emit(attentionSnap([], '2026-08-01T00:00:00Z')); });
  act(() => { es().emit(attentionSnap(['P-1'])); });
  expect(StubNotification.fired).toEqual([]);
});

test('a granted permission revoked in site settings leaves the bell off', () => {
  // localStorage still says on, but the browser no longer agrees.
  installNotification('denied');
  localStorage.setItem('devhud-notify', '1');
  remount();
  act(() => { es().emit(snap()); });

  const bell = [...host.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.includes('notifications'))!;
  expect(bell.getAttribute('aria-pressed')).toBe('false');
});

// #171: To Do and Blocked cards are status groups on the board now, not
// separate lists below it.
test('To Do and Blocked cards render as status groups inside the board', () => {
  act(() => {
    es().emit(snap({
      groups: [
        { status: 'In Progress', items: [item()] },
        { status: 'Blocked', items: [item({ key: 'P-8', summary: 'Waiting on vendor', jiraStatus: 'Blocked' })] },
        { status: 'To Do', items: [item({ key: 'P-9', summary: 'Not started yet', jiraStatus: 'To Do' })] },
      ],
    }));
  });
  const board = host.querySelector('.dashboard-content')!;
  expect([...board.querySelectorAll('.pr-section-title')].map(t => t.textContent)).toEqual(['In Progress', 'Blocked', 'To Do']);
  expect(board.textContent).toContain('Waiting on vendor');
  expect(host.querySelector('#todo')).toBeNull();
  expect(host.querySelector('#blocked')).toBeNull();
});

test('Needs Attention renders above the board, empty state included', () => {
  act(() => { es().emit(snap({ groups: inProgress(item()) })); });
  const queue = host.querySelector('#queue')!;
  expect(queue.textContent).toContain('Needs Attention');
  expect(queue.textContent).toContain('Nothing needs you right now.');
  // Above the board stats: the queue is the first thing on the page.
  expect(queue.compareDocumentPosition(host.querySelector('.pr-row-main:not(.queue-main)')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  act(() => { es().emit(snap({ updatedAt: '2026-08-01T00:05:00Z', needsAttention: [entry('P-1'), entry('P-2', 'new_pr_comments')] })); });
  const rows = [...host.querySelectorAll('#queue .queue-row')];
  expect(rows).toHaveLength(2);
  expect(rows[0]!.textContent).toContain('P1');
  expect(rows[0]!.querySelector('a')!.getAttribute('href')).toBe('https://gh/pr/1');
});

test('Done on a Needs Attention entry acks just that reason', async () => {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve({ ok: true, json: () => Promise.resolve(snap()) }));
  vi.stubGlobal('fetch', fetchMock);
  act(() => { es().emit(snap({ needsAttention: [entry('P-1', 'new_pr_comments')] })); });

  const done = host.querySelector('#queue .queue-done')!;
  await act(async () => { done.dispatchEvent(new Event('click', { bubbles: true })); });

  const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/action');
  expect(JSON.parse((call![1] as { body: string }).body)).toEqual({ type: 'ack', key: 'P-1', reason: 'new_pr_comments' });
});

// Review finding: Done on a queue entry ran the full-ack "advance to the next
// needs-attention card" logic and opened a card the user never selected.
test('Done on a Needs Attention entry does not open or move the detail selection', async () => {
  const board = snap({
    groups: inProgress(item(), item({ key: 'P-2' })),
    needsAttention: [entry('P-1', 'new_pr_comments')],
  });
  const fetchMock = vi.fn((url: string, _init?: RequestInit) => Promise.resolve({
    ok: true, json: () => Promise.resolve(url === '/api/data' ? board : { ok: true, jiraStatus: 'In Progress' }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  act(() => { es().emit(board); });
  const done = host.querySelector('#queue .queue-done')!;
  await act(async () => { done.dispatchEvent(new Event('click', { bubbles: true })); });
  // Let the action's fetch -> /api/data -> setSelected chain settle.
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/data')).toBe(true);
  expect(host.querySelector('.pr-detail')).toBeNull();
});

test('a review-request entry links to the PR instead of selecting a card', () => {
  const pr: QueueEntry = { ...entry('o/a#9', 'review_requested'), kind: 'pr', title: 'Review requested: o/a#9 Add retries (sam)', url: 'https://gh/o/a/9' };
  act(() => { es().emit(snap({ needsAttention: [pr] })); });
  const main = host.querySelector('#queue .queue-main')!;
  expect(main.tagName).toBe('A');
  expect(main.getAttribute('href')).toBe('https://gh/o/a/9');
  expect(main.textContent).toContain('Review requested');
});

// #178: cardKey, not the source or kind, decides whether a row opens a card.
test('an entry with cardKey null links out; one with a cardKey selects that card', () => {
  const other: QueueEntry = { ...entry('cal:1', 'meeting'), source: 'calendar', cardKey: null, url: 'https://cal/1' };
  act(() => { es().emit(snap({ groups: inProgress(item()), needsAttention: [other, { ...entry('P-1'), cardKey: 'P-1' }] })); });
  const [first, second] = [...host.querySelectorAll('#queue .queue-main')];
  expect(first!.tagName).toBe('A');
  expect(first!.getAttribute('href')).toBe('https://cal/1');
  expect(second!.tagName).toBe('BUTTON');
});

// Review finding: queue entries saved before review requests existed have no
// kind and rendered as PR links until the first refresh.
test('a queue entry with no kind (older snapshot) still selects its card', () => {
  const legacy = { ...entry('P-1') } as Partial<QueueEntry>;
  delete legacy.kind;
  act(() => { es().emit(snap({ groups: inProgress(item()), needsAttention: [legacy as QueueEntry] })); });
  expect(host.querySelector('#queue .queue-main')!.tagName).toBe('BUTTON');
});
