import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// paths.ts reads process.env and the filesystem at import time, so each test
// stubs the environment and imports a fresh copy of the module.
const packageRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

const loadPaths = () => import('./paths.ts');

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test('DEVHUD_HOME sets HOME, CONFIG_PATH and STATE_PATH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'devhud-home-'));
  vi.stubEnv('DEVHUD_HOME', dir);
  const paths = await loadPaths();
  expect(paths.HOME).toBe(resolve(dir));
  expect(paths.CONFIG_PATH).toBe(join(resolve(dir), 'config.json'));
  expect(paths.STATE_PATH).toBe(join(resolve(dir), 'data', 'state.json'));
});

test('a relative DEVHUD_HOME is resolved to an absolute path', async () => {
  vi.stubEnv('DEVHUD_HOME', 'some/rel/dir');
  const paths = await loadPaths();
  expect(paths.HOME).toBe(resolve('some/rel/dir'));
  expect(paths.CONFIG_PATH).toBe(join(resolve('some/rel/dir'), 'config.json'));
});

test('in a source checkout without DEVHUD_HOME, HOME is the package root', async () => {
  vi.stubEnv('DEVHUD_HOME', '');
  const paths = await loadPaths();
  expect(paths.IS_CHECKOUT).toBe(true);
  expect(paths.PACKAGE_ROOT).toBe(packageRoot);
  expect(paths.HOME).toBe(packageRoot);
  expect(paths.CONFIG_PATH).toBe(join(packageRoot, 'config.json'));
  expect(paths.STATE_PATH).toBe(join(packageRoot, 'data', 'state.json'));
});

test('WEB_DIST is web/dist under the package root', async () => {
  vi.stubEnv('DEVHUD_HOME', '');
  const paths = await loadPaths();
  expect(paths.WEB_DIST).toBe(join(packageRoot, 'web', 'dist'));
});
