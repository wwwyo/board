import { describe, expect, test } from 'bun:test';

import { createMcpHandler } from '@modelcontextprotocol/server';

import { Board } from '../src/board.ts';
import { createFetch } from '../src/http.ts';
import { createServer } from '../src/mcp.ts';

function setup() {
  const board = new Board({ file: ':memory:' });
  const owner = board.addWriter('jarvis', true).token;
  const agent = board.addWriter('codex').token;
  return { board, fetch: createFetch(board), owner, agent };
}

function request(body: unknown, headers: Record<string, string> = {}, url = 'http://127.0.0.1:8792/mcp'): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:8792',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const callTool = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

/** The JSON-RPC result, from a JSON body or the one message of an event stream. */
async function result(response: Response): Promise<{ content: { text: string }[]; isError?: boolean }> {
  const text = await response.text();
  const json = text.startsWith('{')
    ? text
    : (text.split('\n').find((line) => line.startsWith('data: ')) ?? '').slice(6);
  return JSON.parse(json).result;
}

describe('the HTTP endpoint', () => {
  test('refuses a request without a writer token', async () => {
    const { fetch } = setup();
    const response = await fetch(request(callTool('whoami', {})));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });

  test('refuses an unknown token', async () => {
    const { fetch } = setup();
    expect((await fetch(request(callTool('whoami', {}), { authorization: 'Bearer bt_nope' }))).status).toBe(401);
  });

  test('refuses another host name', async () => {
    const { fetch, owner } = setup();
    const response = await fetch(
      request(callTool('whoami', {}), { authorization: `Bearer ${owner}`, host: 'evil.test' }),
    );
    expect(response.status).toBe(403);
  });

  test('refuses any request from a web page', async () => {
    const { fetch, owner } = setup();
    const headers = { authorization: `Bearer ${owner}`, origin: 'http://127.0.0.1:8792' };
    expect((await fetch(request(callTool('whoami', {}), headers))).status).toBe(403);
  });

  test('answers only at /mcp', async () => {
    const { fetch, owner } = setup();
    const response = await fetch(
      request(callTool('whoami', {}), { authorization: `Bearer ${owner}` }, 'http://127.0.0.1:8792/'),
    );
    expect(response.status).toBe(404);
  });

  test('the token, not an argument, says who wrote', async () => {
    const { board, fetch, owner, agent } = setup();
    const posted = await result(
      await fetch(
        request(callTool('thread_create', { channel: 'jarvish', title: 'Hi' }), { authorization: `Bearer ${owner}` }),
      ),
    );
    const { id } = JSON.parse(posted.content[0]?.text ?? '{}');
    await fetch(request(callTool('channel_join', { channel: 'jarvish' }), { authorization: `Bearer ${agent}` }));
    await fetch(request(callTool('task_claim', { threadId: id }), { authorization: `Bearer ${agent}` }));
    const thread = board.getThread(id);
    expect(thread.createdBy).toBe('jarvis');
    expect(thread.task?.claimedBy).toBe('codex');
  });

  test("a channel's rules are an owner's to set", async () => {
    const { board, fetch, owner, agent } = setup();
    const stages = { channel: 'jarvish', stages: [{ name: 'implement' }, { name: 'review', role: 'reviewer' }] };
    const refused = await result(
      await fetch(request(callTool('channel_stages_set', stages), { authorization: `Bearer ${agent}` })),
    );
    expect(refused.isError).toBe(true);
    await fetch(request(callTool('channel_stages_set', stages), { authorization: `Bearer ${owner}` }));
    await fetch(
      request(callTool('channel_member_set', { channel: 'jarvish', writer: 'codex', roles: ['reviewer'] }), {
        authorization: `Bearer ${owner}`,
      }),
    );
    expect(board.listChannels()[0]?.stages.map((stage) => stage.name)).toEqual(['implement', 'review']);
    expect(board.listMembers('jarvish')).toMatchObject([{ writer: 'codex', roles: ['reviewer'] }]);
  });

  test('a refused step comes back as a tool error', async () => {
    const { fetch, agent } = setup();
    const answer = await result(
      await fetch(request(callTool('task_complete', { threadId: 't_missing' }), { authorization: `Bearer ${agent}` })),
    );
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).toContain('t_missing');
  });
});

describe('a long-lived connection', () => {
  test('stops writing once its writer is removed', async () => {
    const { board, agent } = setup();
    const handler = createMcpHandler(() => createServer(board, () => board.writerFor(agent)));
    const call = async () =>
      result(await handler.fetch(request(callTool('thread_create', { channel: 'jarvish', title: 'Hi' }))));
    expect((await call()).isError).toBeUndefined();
    board.removeWriter('codex');
    const refused = await call();
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain('removed');
  });
});

const readResource = (uri: string) => ({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } });

describe('resources', () => {
  test('an inbox opens to its writer and to owners only', async () => {
    const { board, fetch, owner, agent } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, { name: 'jarvis', owner: true });
    board.join('jarvish', { name: 'codex', owner: false });
    board.claim({ threadId: id }, { name: 'codex', owner: false });
    board.ask(id, { name: 'codex', owner: false }, 'Which?');

    const read = async (uri: string, token: string) => {
      const text = await (await fetch(request(readResource(uri), { authorization: `Bearer ${token}` }))).text();
      const json = text.startsWith('{')
        ? text
        : (text.split('\n').find((line) => line.startsWith('data: ')) ?? '').slice(6);
      return JSON.parse(json);
    };
    const mine = await read('board://inbox/jarvis', owner);
    expect(JSON.parse(mine.result.contents[0].text).records.map((record: { type: string }) => record.type)).toEqual([
      'task.question',
    ]);
    expect((await read('board://inbox/jarvis', agent)).error).toBeDefined();
    expect((await read('board://inbox/codex', owner)).result).toBeDefined();
  });
});
