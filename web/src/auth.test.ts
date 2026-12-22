// @vitest-environment happy-dom
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { authHeaders, claimSession, eventsUrl, takeLoginCode } from './auth.js';

const KEY = 'devhud-session';
const address = () => location.pathname + location.search + location.hash;

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(() => { vi.unstubAllGlobals(); });

test('without a stored session, no header is sent and the events URL is bare', () => {
  expect(authHeaders()).toEqual({});
  expect(eventsUrl()).toBe('/api/events');
});

test('a stored session goes in the header as is and in the events URL encoded', () => {
  localStorage.setItem(KEY, 'a+b/c=&d');
  expect(authHeaders()).toEqual({ 'x-devhud-session': 'a+b/c=&d' });
  expect(eventsUrl()).toBe('/api/events?session=a%2Bb%2Fc%3D%26d');
});

test('takeLoginCode returns null and leaves the URL alone when there is no login parameter', () => {
  // %20 would become + if the query were rewritten.
  history.replaceState(null, '', '/done?q=a%20b#top');
  expect(takeLoginCode()).toBeNull();
  expect(address()).toBe('/done?q=a%20b#top');
});

test('takeLoginCode returns the code and removes only it from the address bar', () => {
  history.replaceState(null, '', '/done?a=1&login=c0de&b=2#top');
  expect(takeLoginCode()).toBe('c0de');
  expect(address()).toBe('/done?a=1&b=2#top');
});

test('takeLoginCode leaves no bare ? when login was the only parameter', () => {
  history.replaceState(null, '', '/?login=c0de');
  expect(takeLoginCode()).toBe('c0de');
  expect(location.href).toBe(`${location.origin}/`);
});

test('claimSession posts the code and stores the session', async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ session: 's3ss' }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await claimSession('c0de')).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('/api/session');
  expect(init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' } });
  expect(JSON.parse(init.body as string)).toEqual({ code: 'c0de' });
  expect(localStorage.getItem(KEY)).toBe('s3ss');
});

test('claimSession returns false and stores nothing when the server refuses', async () => {
  // The body carries a session so only the status check can keep it out.
  vi.stubGlobal('fetch', async () => Response.json({ session: 's3ss' }, { status: 401 }));
  expect(await claimSession('c0de')).toBe(false);
  expect(localStorage.length).toBe(0);
});

test('claimSession returns false and stores nothing when the request fails', async () => {
  vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
  expect(await claimSession('c0de')).toBe(false);
  expect(localStorage.length).toBe(0);
});
