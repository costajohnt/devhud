import { test, expect, vi } from 'vitest';
import { loadConfig } from './config.ts';
import { writeFileSync, mkdtempSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'jd-'));

test('loads config and applies defaults', () => {
  const p = join(dir, 'config.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' }
  }));
  const c = loadConfig(p);
  expect(c.port).toBe(3010);
  expect(c.jira.statuses.inTest).toBe('In Test');
  expect(c.jira.statuses.blocked).toBe('Blocked');
  expect(c.writeEnabled).toBe(false); // off by default
});

test('writeEnabled: true is normalized through untouched', () => {
  const p = join(dir, 'write-enabled.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
    writeEnabled: true,
  }));
  expect(loadConfig(p).writeEnabled).toBe(true);
});

test('DEVHUD_DEMO=1 turns on demo mode', () => {
  const p = join(dir, 'demo-env.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  }));
  process.env.DEVHUD_DEMO = '1';
  try {
    expect(loadConfig(p).demo).toBe(true);
  } finally {
    delete process.env.DEVHUD_DEMO;
  }
});

test('throws readable error when missing', () => {
  expect(() => loadConfig(join(dir, 'nope.json'))).toThrow(/config/i);
});

test('throws readable error on invalid JSON', () => {
  const p = join(dir, 'bad.json');
  writeFileSync(p, '{ not json');
  expect(() => loadConfig(p)).toThrow(/not valid JSON/);
});

test('throws readable error when jira or github key missing', () => {
  const p = join(dir, 'missing-key.json');
  writeFileSync(p, JSON.stringify({ github: { org: 'o', repos: ['r'], username: 'u' } }));
  expect(() => loadConfig(p)).toThrow(/missing required key "jira"/);
});

test('throws when jira.projectKey or jira.accountId missing', () => {
  const p = join(dir, 'missing-jira-fields.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  }));
  expect(() => loadConfig(p)).toThrow(/missing required key "jira.projectKey"/);
});

test('throws when github.username or github.org missing', () => {
  const p = join(dir, 'missing-github-fields.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { repos: ['r'] },
  }));
  expect(() => loadConfig(p)).toThrow(/missing required key "github.username"/);
});

test('throws when jira.baseUrl/email/apiToken missing outside demo mode', () => {
  const p = join(dir, 'missing-jira-creds.json');
  writeFileSync(p, JSON.stringify({
    jira: { projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  }));
  expect(() => loadConfig(p)).toThrow(/missing required key "jira.baseUrl"/);
});

test('jira.baseUrl/email/apiToken are not required in demo mode', () => {
  const p = join(dir, 'demo-no-creds.json');
  writeFileSync(p, JSON.stringify({
    jira: { projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
    demo: true,
  }));
  expect(loadConfig(p).demo).toBe(true);
});

test('loadConfig warns when config.json is group/world-readable (0644)', () => {
  const p = join(dir, 'loose-perms.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  }));
  chmodSync(p, 0o644);
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  loadConfig(p);
  expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('chmod 600'));
  warnSpy.mockRestore();
});

test('loadConfig does not warn when config.json is already 0600', () => {
  const p = join(dir, 'tight-perms.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  }));
  chmodSync(p, 0o600);
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  loadConfig(p);
  expect(warnSpy).not.toHaveBeenCalled();
  warnSpy.mockRestore();
});

test('accepts a valid explicit port at both ends of the range, including 0 (OS-assigned)', () => {
  const base = { jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' } };
  const p0 = join(dir, 'port-zero.json');
  // 0 is Node's own convention for "bind to any free port" (server.listen(0)),
  // relied on throughout this suite's own test servers — not an edge case to reject.
  writeFileSync(p0, JSON.stringify({ ...base, port: 0 }));
  expect(loadConfig(p0).port).toBe(0);
  const p1 = join(dir, 'port-min.json');
  writeFileSync(p1, JSON.stringify({ ...base, port: 1 }));
  expect(loadConfig(p1).port).toBe(1);
  const p2 = join(dir, 'port-max.json');
  writeFileSync(p2, JSON.stringify({ ...base, port: 65535 }));
  expect(loadConfig(p2).port).toBe(65535);
});

test('throws a readable error for a port outside 0-65535', () => {
  const base = { jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' } };
  const p2 = join(dir, 'port-too-big.json');
  writeFileSync(p2, JSON.stringify({ ...base, port: 65536 }));
  expect(() => loadConfig(p2)).toThrow(/invalid "port"/);
  const p3 = join(dir, 'port-negative.json');
  writeFileSync(p3, JSON.stringify({ ...base, port: -1 }));
  expect(() => loadConfig(p3)).toThrow(/invalid "port"/);
});

test('throws a readable error for a non-integer port (fraction or string)', () => {
  const base = { jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' } };
  const p1 = join(dir, 'port-fraction.json');
  writeFileSync(p1, JSON.stringify({ ...base, port: 3010.5 }));
  expect(() => loadConfig(p1)).toThrow(/invalid "port"/);
  const p2 = join(dir, 'port-string.json');
  writeFileSync(p2, JSON.stringify({ ...base, port: '3010' }));
  expect(() => loadConfig(p2)).toThrow(/invalid "port"/);
});

test('rejects config values that would rewrite downstream queries/paths (JQL, GitHub URL)', () => {
  const base = { jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' } };
  const cases: [string, object][] = [
    ['bad-projectkey', { ...base, jira: { ...base.jira, projectKey: 'PROJ" OR project = "X' } }],
    ['bad-accountid', { ...base, jira: { ...base.jira, accountId: 'id" OR x="y' } }],
    ['bad-org', { ...base, github: { ...base.github, org: 'o/../other' } }],
    ['bad-repo', { ...base, github: { ...base.github, repos: ['r?per_page=1'] } }],
  ];
  for (const [name, cfg] of cases) {
    const p = join(dir, `${name}.json`);
    writeFileSync(p, JSON.stringify(cfg));
    expect(() => loadConfig(p), name).toThrow(/invalid "(jira\.(projectKey|accountId)|github\.(org|repos))"/);
  }
  // Qualified "owner/name" entries are a supported fetchPrs form (cross-org
  // repos) and must pass — exactly one slash.
  const ok = join(dir, 'qualified-repo.json');
  writeFileSync(ok, JSON.stringify({ ...base, github: { ...base.github, repos: ['r', 'otherorg/svc'] } }));
  // Emitted qualified (audit M18): bare names get the org.
  expect(loadConfig(ok).github.repos).toEqual(['o/r', 'otherorg/svc']);
  const twoSlashes = join(dir, 'two-slash-repo.json');
  writeFileSync(twoSlashes, JSON.stringify({ ...base, github: { ...base.github, repos: ['a/b/c'] } }));
  expect(() => loadConfig(twoSlashes)).toThrow(/invalid "github\.repos"/);
});

test('passes refreshIntervalSeconds through and leaves it undefined when absent', () => {
  const base = { jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' } };
  const p0 = join(dir, 'interval-absent.json');
  writeFileSync(p0, JSON.stringify(base));
  expect(loadConfig(p0).refreshIntervalSeconds).toBeUndefined();
  const p1 = join(dir, 'interval-set.json');
  writeFileSync(p1, JSON.stringify({ ...base, refreshIntervalSeconds: 60 }));
  expect(loadConfig(p1).refreshIntervalSeconds).toBe(60);
});

test('throws a readable error for a non-positive or non-integer refreshIntervalSeconds', () => {
  const base = { jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' } };
  for (const [name, value] of [['zero', 0], ['negative', -5], ['fraction', 1.5], ['string', '60']] as const) {
    const p = join(dir, `interval-${name}.json`);
    writeFileSync(p, JSON.stringify({ ...base, refreshIntervalSeconds: value }));
    expect(() => loadConfig(p)).toThrow(/invalid "refreshIntervalSeconds"/);
  }
});

// --- Multi-identity (#108) ---

const baseJira = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' };

test('multi-identity: identities array is normalised; each token is resolved from env', () => {
  const p = join(dir, 'multi-id.json');
  writeFileSync(p, JSON.stringify({
    jira: baseJira,
    github: {
      org: 'myorg',
      identities: [
        { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK', repos: ['myorg/repo1'] },
        { username: 'personal-user', tokenEnv: 'GH_TOKEN_PERSONAL', repos: ['otherorg/repo2'] },
      ],
    },
  }));
  process.env.GH_TOKEN_WORK = 'tok-work';
  process.env.GH_TOKEN_PERSONAL = 'tok-personal';
  try {
    const cfg = loadConfig(p);
    expect(cfg.github.identities).toHaveLength(2);
    expect(cfg.github.identities![0]).toEqual({ username: 'work-user', token: 'tok-work', repos: ['myorg/repo1'] });
    expect(cfg.github.identities![1]).toEqual({ username: 'personal-user', token: 'tok-personal', repos: ['otherorg/repo2'] });
    expect(cfg.github.usernames).toEqual(['work-user', 'personal-user']);
    // Legacy fields are derived from the first identity.
    expect(cfg.github.username).toBe('work-user');
    expect(cfg.github.token).toBe('tok-work');
    // Repos is the union across identities.
    expect(cfg.github.repos).toEqual(['myorg/repo1', 'otherorg/repo2']);
  } finally {
    delete process.env.GH_TOKEN_WORK;
    delete process.env.GH_TOKEN_PERSONAL;
  }
});

test('multi-identity: single-identity config is also normalised to identities array', () => {
  const p = join(dir, 'single-id-normalised.json');
  writeFileSync(p, JSON.stringify({
    jira: baseJira,
    github: { org: 'o', repos: ['r'], username: 'u', token: 'tok' },
  }));
  const cfg = loadConfig(p);
  expect(cfg.github.identities).toHaveLength(1);
  expect(cfg.github.identities![0]).toMatchObject({ username: 'u', token: 'tok', repos: ['o/r'] });
  expect(cfg.github.usernames).toEqual(['u']);
});

test('multi-identity: missing tokenEnv or username in an identity throws a readable error', () => {
  const base2 = { jira: baseJira, github: { org: 'o' } };

  const noUser = join(dir, 'id-no-username.json');
  writeFileSync(noUser, JSON.stringify({ ...base2, github: { org: 'o',
    identities: [{ tokenEnv: 'GH_TOKEN_WORK', repos: [] }] } }));
  expect(() => loadConfig(noUser)).toThrow(/identities\[0\]\.username/);

  const noEnv = join(dir, 'id-no-tokenenv.json');
  writeFileSync(noEnv, JSON.stringify({ ...base2, github: { org: 'o',
    identities: [{ username: 'u', repos: [] }] } }));
  expect(() => loadConfig(noEnv)).toThrow(/identities\[0\]\.tokenEnv/);
});

test('multi-identity: unset tokenEnv env var throws a readable error at load time', () => {
  const p = join(dir, 'id-unset-env.json');
  writeFileSync(p, JSON.stringify({
    jira: baseJira,
    github: { org: 'o', identities: [
      { username: 'u', tokenEnv: 'GH_TOKEN_DEFINITELY_NOT_SET_XYZ123', repos: [] },
    ] },
  }));
  delete process.env.GH_TOKEN_DEFINITELY_NOT_SET_XYZ123;
  expect(() => loadConfig(p)).toThrow(/GH_TOKEN_DEFINITELY_NOT_SET_XYZ123.*is not set/);
});

test('multi-identity: invalid repo entry inside identities throws a readable error', () => {
  const p = join(dir, 'id-bad-repo.json');
  writeFileSync(p, JSON.stringify({
    jira: baseJira,
    github: { org: 'o', identities: [
      { username: 'u', tokenEnv: 'GH_TOKEN_WORK', repos: ['bad repo?'] },
    ] },
  }));
  expect(() => loadConfig(p)).toThrow(/identities\[0\]\.repos/);
});

test('multi-identity: a catch-all identity (no repos) covers the top-level github.repos list', () => {
  const p = join(dir, 'id-catch-all.json');
  writeFileSync(p, JSON.stringify({
    jira: baseJira,
    github: { org: 'acme', repos: ['webapp', 'api'], identities: [
      { username: 'personal-user', tokenEnv: 'GH_TOKEN_PERSONAL', repos: ['me/side'] },
      { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK' },
    ] },
  }));
  process.env.GH_TOKEN_WORK = 'tok-work';
  process.env.GH_TOKEN_PERSONAL = 'tok-personal';
  try {
    const cfg = loadConfig(p);
    // Top-level repos are kept (not dropped), unioned with identity repos.
    expect(cfg.github.repos).toEqual(['acme/webapp', 'acme/api', 'me/side']);
    expect(cfg.github.identities![1]).toEqual({ username: 'work-user', token: 'tok-work', repos: [] });
  } finally {
    delete process.env.GH_TOKEN_WORK;
    delete process.env.GH_TOKEN_PERSONAL;
  }
});

test('multi-identity: more than one catch-all identity is a config error', () => {
  const p = join(dir, 'id-two-catch-alls.json');
  writeFileSync(p, JSON.stringify({
    jira: baseJira,
    github: { org: 'acme', repos: ['webapp'], identities: [
      { username: 'a', tokenEnv: 'GH_TOKEN_WORK' },
      { username: 'b', tokenEnv: 'GH_TOKEN_WORK' },
    ] },
  }));
  process.env.GH_TOKEN_WORK = 'tok-work';
  try {
    expect(() => loadConfig(p)).toThrow(/at most one github\.identities entry may omit "repos"/);
  } finally {
    delete process.env.GH_TOKEN_WORK;
  }
});

// Writes a multi-identity config with both tokens set and returns loadConfig's result (or throw).
function loadIdentities(name: string, github: Record<string, unknown>) {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify({ jira: baseJira, github: { org: 'acme', ...github } }));
  process.env.GH_TOKEN_WORK = 'tok-work';
  process.env.GH_TOKEN_PERSONAL = 'tok-personal';
  try { return loadConfig(p); } finally {
    delete process.env.GH_TOKEN_WORK;
    delete process.env.GH_TOKEN_PERSONAL;
  }
}

test('multi-identity: a top-level repo no identity owns, with no catch-all, is a config error', () => {
  expect(() => loadIdentities('id-unowned.json', { repos: ['webapp', 'api'], identities: [
    { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK', repos: ['webapp'] },
    { username: 'personal-user', tokenEnv: 'GH_TOKEN_PERSONAL', repos: ['me/side'] },
  ] })).toThrow(/"acme\/api" is in github\.repos but no github\.identities entry lists it.*catch-all/);
});

test('multi-identity: top-level repos all claimed by explicit identities need no catch-all', () => {
  const cfg = loadIdentities('id-all-claimed.json', { repos: ['webapp'], identities: [
    { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK', repos: ['acme/webapp'] },
  ] });
  expect(cfg.github.repos).toEqual(['acme/webapp']);
});

test('multi-identity: a repo listed under two identities is a config error', () => {
  expect(() => loadIdentities('id-double-claim.json', { identities: [
    { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK', repos: ['svc'] },
    { username: 'personal-user', tokenEnv: 'GH_TOKEN_PERSONAL', repos: ['acme/svc'] },
  ] })).toThrow(/"acme\/svc" is listed under more than one github\.identities entry/);
});

test('multi-identity: case-variant duplicate repos are a config error', () => {
  expect(() => loadIdentities('id-case-dup.json', { repos: ['WebApp'], identities: [
    { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK', repos: ['acme/webapp'] },
  ] })).toThrow(/"acme\/WebApp" and "acme\/webapp" differ only in case/);
  expect(() => loadIdentities('id-case-dup2.json', { identities: [
    { username: 'work-user', tokenEnv: 'GH_TOKEN_WORK', repos: ['Svc'] },
    { username: 'personal-user', tokenEnv: 'GH_TOKEN_PERSONAL', repos: ['svc'] },
  ] })).toThrow(/differ only in case/);
});

test('jira.statuses accepts lists and rejects empty or non-string entries', () => {
  const base = {
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  };
  const ok = join(dir, 'statuses-list.json');
  writeFileSync(ok, JSON.stringify({ ...base, jira: { ...base.jira, statuses: { review: ['Code Review', 'PR Review'] } } }));
  expect(loadConfig(ok).jira.statuses.review).toEqual(['Code Review', 'PR Review']);
  expect(loadConfig(ok).jira.statuses.inTest).toBe('In Test');
  for (const [name, v] of [['empty', []], ['blank', ['']], ['number', 5]] as const) {
    const p = join(dir, `statuses-${name}.json`);
    writeFileSync(p, JSON.stringify({ ...base, jira: { ...base.jira, statuses: { inTest: v } } }));
    expect(() => loadConfig(p)).toThrow(/invalid "jira.statuses.inTest"/);
  }
});

test('ignoreAuthors defaults to Rovo only', () => {
  const p = join(dir, 'ignore-default.json');
  writeFileSync(p, JSON.stringify({
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  }));
  expect(loadConfig(p).ignoreAuthors).toEqual(['Rovo']);
});

// Audit 2026-10-29: JSON.parse's message quotes the surrounding source, which
// for this file can be a token, and it reached HTTP/MCP callers verbatim.
test('a malformed config never echoes its contents, only the position', () => {
  const p = join(dir, 'leaky.json');
  writeFileSync(p, '{"github":{"token":ghp_SECRET123456}}');
  let msg = '';
  try { loadConfig(p); } catch (e) { msg = (e as Error).message; }
  expect(msg).toMatch(/is not valid JSON/);
  expect(msg).not.toContain('ghp_');
  const trailing = join(dir, 'trailing.json');
  writeFileSync(trailing, '{\n"a":1,\n}');
  expect(() => loadConfig(trailing)).toThrow(/line 3, column 1/);
});

test('jira.baseUrl must be https (Basic auth would go over cleartext); demo mode skips it', () => {
  const base = { github: { org: 'o', repos: ['r'], username: 'u' } };
  const jira = { email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' };
  for (const baseUrl of ['http://x.atlassian.net', 'x.atlassian.net', 'ftp://x', 'http://localhost.evil.test']) {
    const p = join(dir, 'http-base.json');
    writeFileSync(p, JSON.stringify({ ...base, jira: { ...jira, baseUrl } }));
    expect(() => loadConfig(p)).toThrow(/jira.baseUrl.*https/);
  }
  const ok = join(dir, 'https-base.json');
  writeFileSync(ok, JSON.stringify({ ...base, jira: { ...jira, baseUrl: 'https://x.atlassian.net' } }));
  expect(loadConfig(ok).jira.baseUrl).toBe('https://x.atlassian.net');
  // A local Jira (Data Center over an SSH tunnel) may use http to loopback.
  for (const baseUrl of ['http://localhost:8080', 'http://127.0.0.1:2990/jira', 'http://[::1]:8080']) {
    const p = join(dir, 'loopback-base.json');
    writeFileSync(p, JSON.stringify({ ...base, jira: { ...jira, baseUrl } }));
    expect(loadConfig(p).jira.baseUrl).toBe(baseUrl);
  }
  const demo = join(dir, 'demo-base.json');
  writeFileSync(demo, JSON.stringify({ ...base, demo: true, jira: { projectKey: 'PROJ', accountId: 'id' } }));
  expect(loadConfig(demo).demo).toBe(true);
});

test('autoTransition: defaults, a valid block, and readable errors for bad values (#175)', () => {
  const base = {
    jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
    github: { org: 'o', repos: ['r'], username: 'u' },
  };
  const load = (name: string, autoTransition: unknown) => {
    const p = join(dir, `auto-${name}.json`);
    writeFileSync(p, JSON.stringify(autoTransition === undefined ? base : { ...base, autoTransition }));
    return () => loadConfig(p);
  };
  expect(load('default', undefined)().autoTransition).toEqual({ multiPrLabel: 'multi-pr', fixVersionByBaseBranch: {} });
  expect(load('ok', { multiPrLabel: 'needs-more-prs', fixVersionByBaseBranch: { main: '2.0', 'release/*': '1.2', '*': 'next' }, qaTemplate: 'Steps: {prBody}' })().autoTransition)
    .toEqual({ multiPrLabel: 'needs-more-prs', fixVersionByBaseBranch: { main: '2.0', 'release/*': '1.2', '*': 'next' }, qaTemplate: 'Steps: {prBody}' });
  expect(load('partial', { qaTemplate: 'x' })().autoTransition).toEqual({ multiPrLabel: 'multi-pr', fixVersionByBaseBranch: {}, qaTemplate: 'x' });
  const bad: [string, unknown, RegExp][] = [
    ['array', [], /invalid "autoTransition" \(\[\]\); must be an object/],
    ['label', { multiPrLabel: '' }, /invalid "autoTransition.multiPrLabel" \(""\); must be a non-empty string/],
    ['map-array', { fixVersionByBaseBranch: ['main'] }, /invalid "autoTransition.fixVersionByBaseBranch"/],
    ['map-glob', { fixVersionByBaseBranch: { 'rel*ease': '1.2' } }, /keys must be a branch name, or a prefix ending in a single trailing "\*"/],
    ['map-value', { fixVersionByBaseBranch: { main: 2 } }, /invalid "autoTransition.fixVersionByBaseBranch\["main"\]" \(2\); must be a non-empty fix version name/],
    ['template', { qaTemplate: 5 }, /invalid "autoTransition.qaTemplate" \(5\)/],
  ];
  for (const [name, v, err] of bad) expect(load(name, v), name).toThrow(err);
});

test('jira.statusOrder passes through when a list of names, and is rejected otherwise', () => {
  const jira = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' };
  const github = { org: 'o', repos: ['r'], username: 'u' };
  const ok = join(dir, 'order-ok.json');
  writeFileSync(ok, JSON.stringify({ jira: { ...jira, statusOrder: ['In Test', 'New'] }, github }));
  expect(loadConfig(ok).jira.statusOrder).toEqual(['In Test', 'New']);
  const none = join(dir, 'order-none.json');
  writeFileSync(none, JSON.stringify({ jira, github }));
  expect(loadConfig(none).jira.statusOrder).toBeUndefined();
  for (const [i, bad] of ['New', [1], ['  '], null].entries()) {
    const p = join(dir, `order-bad-${i}.json`);
    writeFileSync(p, JSON.stringify({ jira: { ...jira, statusOrder: bad }, github }));
    expect(() => loadConfig(p)).toThrow(/invalid "jira.statusOrder"/);
  }
});

test('autoTransitionStarted: off by default, true passes, anything but a boolean is rejected (#176)', () => {
  const load = (name: string, value: unknown) => {
    const p = join(dir, `auto-start-${name}.json`);
    writeFileSync(p, JSON.stringify({
      jira: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' },
      github: { org: 'o', repos: ['r'], username: 'u' },
      ...(value === undefined ? {} : { autoTransitionStarted: value }),
    }));
    return () => loadConfig(p);
  };
  expect(load('default', undefined)().autoTransitionStarted).toBe(false);
  expect(load('on', true)().autoTransitionStarted).toBe(true);
  expect(load('off', false)().autoTransitionStarted).toBe(false);
  expect(load('string', 'false')).toThrow(/invalid "autoTransitionStarted" \("false"\); must be true or false/);
  expect(load('number', 1)).toThrow(/invalid "autoTransitionStarted"/);
});

test('jira.excludeIssueTypes passes through when a list of names, and is rejected otherwise (#222)', () => {
  const jira = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't', projectKey: 'PROJ', accountId: 'id' };
  const github = { org: 'o', repos: ['r'], username: 'u' };
  const ok = join(dir, 'types-ok.json');
  writeFileSync(ok, JSON.stringify({ jira: { ...jira, excludeIssueTypes: [] }, github }));
  expect(loadConfig(ok).jira.excludeIssueTypes).toEqual([]);
  for (const [i, bad] of ['Epic', [1], ['  '], ['Ep"ic'], ['a\\b']].entries()) {
    const p = join(dir, `types-bad-${i}.json`);
    writeFileSync(p, JSON.stringify({ jira: { ...jira, excludeIssueTypes: bad }, github }));
    expect(() => loadConfig(p)).toThrow(/invalid "jira.excludeIssueTypes"/);
  }
});
