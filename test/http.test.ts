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

  test('refuses a request from any web page but its own', async () => {
    const { fetch, owner } = setup();
    for (const origin of ['http://evil.test', 'http://127.0.0.1:3000', 'http://localhost:8792', 'null']) {
      const headers = { authorization: `Bearer ${owner}`, origin };
      expect((await fetch(request(callTool('whoami', {}), headers))).status).toBe(403);
    }
  });

  test('answers its own page, which still needs a token', async () => {
    const { fetch, owner } = setup();
    const origin = 'http://127.0.0.1:8792';
    expect((await fetch(request(callTool('whoami', {}), { origin }))).status).toBe(401);
    const response = await fetch(request(callTool('whoami', {}), { authorization: `Bearer ${owner}`, origin }));
    expect(response.status).toBe(200);
    expect(JSON.parse((await result(response)).content[0]?.text ?? '{}').name).toBe('jarvis');
  });

  test('answers only at /mcp and its page', async () => {
    const { fetch, owner } = setup();
    const elsewhere = await fetch(
      request(callTool('whoami', {}), { authorization: `Bearer ${owner}` }, 'http://127.0.0.1:8792/api'),
    );
    expect(elsewhere.status).toBe(404);
    const posted = await fetch(
      request(callTool('whoami', {}), { authorization: `Bearer ${owner}` }, 'http://127.0.0.1:8792/'),
    );
    expect(posted.status).toBe(405);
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

  describe('the page', () => {
    const page = (headers: Record<string, string> = {}) =>
      new Request('http://127.0.0.1:8792/', { headers: { host: '127.0.0.1:8792', ...headers } });

    test('is served without a token and holds no board data', async () => {
      const { board, fetch } = setup();
      board.createThread({ channel: 'jarvish', title: 'Secret plans' }, { name: 'jarvis', owner: true });
      const response = await fetch(page());
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      const html = await response.text();
      expect(html).toContain('<div id="root">');
      expect(html).not.toContain('Secret plans');
    }, 20_000);

    test('runs only its own script, talks only to this board, and stays out of other pages', async () => {
      const { fetch } = setup();
      const response = await fetch(page());
      const policy = response.headers.get('content-security-policy') ?? '';
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("connect-src 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      const scripts = [...(await response.text()).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
      expect(scripts.length).toBe(1);
      const hash = new Bun.CryptoHasher('sha256').update(scripts[0]?.[1] ?? '').digest('base64');
      expect(policy).toContain(`'sha256-${hash}'`);
    }, 20_000);

    test('is refused to another host name or a web page', async () => {
      const { fetch } = setup();
      expect((await fetch(page({ host: 'evil.test' }))).status).toBe(403);
      expect((await fetch(page({ origin: 'http://evil.test' }))).status).toBe(403);
    });

    test('opens in a chat that shows MCP Apps, for a writer only', async () => {
      const { fetch, owner } = setup();
      const ask = (method: string, params: unknown = {}) =>
        fetch(request({ jsonrpc: '2.0', id: 1, method, params }, { authorization: `Bearer ${owner}` })).then(
          async (response) => {
            const text = await response.text();
            return JSON.parse(
              text.startsWith('{') ? text : (text.split('\n').find((l) => l.startsWith('data: ')) ?? '').slice(6),
            );
          },
        );
      const tools = (await ask('tools/list')).result.tools as {
        name: string;
        _meta?: { ui?: { resourceUri?: string } };
      }[];
      const open = tools.find((tool) => tool.name === 'board_open');
      expect(open?._meta?.ui?.resourceUri).toBe('ui://board/board.html');
      const page = (await ask('resources/read', { uri: 'ui://board/board.html' })).result.contents[0];
      expect(page.mimeType).toBe('text/html;profile=mcp-app');
      expect(page.text).toContain('<div id="root">');
      const summary = JSON.parse(
        (await ask('tools/call', { name: 'board_open', arguments: {} })).result.content[0].text,
      );
      expect(summary).toEqual({ writer: 'jarvis', channels: 0, open: 0, held: 0, waiting: 0 });
    }, 20_000);
  });
});
