// M9: mcp/index.ts connects a StdioServerTransport at import time, so it is
// exercised as a real child process through the SDK client: this covers the
// tool registration and the index.ts -> handlers argument wiring (a dropped
// `reason` there turns a per-entry dismissal into a whole-card ack).
import { test, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { saveState, loadState, emptyState, emptySnapshot } from '../server/state.ts';
import type { QueueEntry } from '../server/types.ts';

// Same convention as handlers.test.ts: nothing listens here, so the child
// takes the direct-mode path against the temp state file.
const FREE_PORT = await (async () => {
  const srv = createNetServer();
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>(r => srv.close(() => r()));
  return port;
})();

test('devhud-mcp lists its tools and routes needs_attention / ack_card (with reason) to the state file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'jd-mcp-stdio-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    jira: { projectKey: 'DEMO', accountId: 'me' }, github: { org: 'acme', username: 'me', repos: [] }, demo: true, port: FREE_PORT,
  }));
  mkdirSync(join(home, 'data'));
  const statePath = join(home, 'data', 'state.json');
  const state = emptyState();
  state.snapshot = { ...emptySnapshot(), updatedAt: '2026-07-01T00:00:00Z' };
  state.snapshot.groups.push({ status: 'In Progress', items: [{
    key: 'P-1', summary: 'Fix it', jiraStatus: 'In Progress', jiraUrl: 'https://x/browse/P-1',
    attention: ['new_pr_comments', 'new_jira_comments'],
    newComments: [
      { source: 'github', author: 'sarah', body: 'ping', createdAt: '2026-07-01T00:00:00Z' },
      { source: 'jira', author: 'qa', body: 'repro?', createdAt: '2026-07-01T00:00:00Z' },
    ],
    comments: [], pr: null, createdAt: null, updatedAt: null, daysSinceActivity: 0,
  }] });
  saveState(statePath, state);

  const { DEVHUD_HOME: _, ...env } = process.env as Record<string, string>;
  const client = new Client({ name: 'devhud-test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, DEVHUD_HOME: home },
    stderr: 'pipe',
  }));
  try {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['needs_attention', 'ack_card']));
    // todo_list was the pre-#172 alias of needs_attention, removed in 0.3.0.
    for (const gone of ['move_card', 'unpin_card', 'todo_list']) expect(tools.map(t => t.name)).not.toContain(gone);
    expect(Object.keys(tools.find(t => t.name === 'ack_card')!.inputSchema.properties ?? {}).sort()).toEqual(['key', 'reason']);

    const textOf = (r: Awaited<ReturnType<typeof client.callTool>>) => (r.content as { type: string; text: string }[])[0]!.text;
    const attention = await client.callTool({ name: 'needs_attention', arguments: {} });
    expect(attention.isError).toBeFalsy();
    const list = (JSON.parse(textOf(attention)) as { needsAttention: QueueEntry[] }).needsAttention;
    expect(list.map(e => e.reason).sort()).toEqual(['new_jira_comments', 'new_pr_comments']);
    expect(JSON.parse(textOf(attention))).not.toHaveProperty('queue');
    const board = await client.callTool({ name: 'board_status', arguments: {} });
    expect(JSON.parse(textOf(board))).not.toHaveProperty('queue');

    const ack = await client.callTool({ name: 'ack_card', arguments: { key: 'P-1', reason: 'new_pr_comments' } });
    expect(ack.isError).toBeFalsy();
    expect(JSON.parse(textOf(ack))).toEqual({ ok: true, jiraStatus: 'In Progress' });
    const persisted = loadState(statePath).snapshot!;
    expect(persisted.groups[0]!.items[0]!.attention).toEqual(['new_jira_comments']);
    expect(persisted.needsAttention.map(e => e.reason)).toEqual(['new_jira_comments']);
  } finally {
    await client.close();
  }
}, 20_000);
