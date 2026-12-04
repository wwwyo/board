/**
 * The board over HTTP on the loopback address: one MCP endpoint at /mcp, and the board's page at /. Every request must
 * name a local host. A request to /mcp must carry a writer's token, which says who is writing, and come from no web
 * page but the board's own.
 */
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
} from '@modelcontextprotocol/server';

import type { Board } from './board.ts';
import { createServer } from './mcp.ts';
import { loadPage, pagePolicy } from './page.ts';

export const MCP_PATH = '/mcp';
export const PAGE_PATH = '/';

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: message }, { status, headers });
}

/**
 * Whether a request comes from the board's own page: a browser names the page's origin in Origin, and the page is
 * served from the very host and port the request went to. Any other page, on this machine or not, is refused.
 */
function fromOwnPage(request: Request): boolean {
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  return origin !== null && host !== null && origin === `http://${host}`;
}

export function createFetch(board: Board): (request: Request) => Promise<Response> {
  return createHttp(board).fetch;
}

/** The HTTP endpoint, and a way to tell its listening subscribers that a resource changed. */
export function createHttp(board: Board): {
  fetch: (request: Request) => Promise<Response>;
  announce: (uri: string) => void;
} {
  const handler = createMcpHandler(({ authInfo }) => {
    const token = authInfo?.token;
    if (!token) throw new Error('A request reached the MCP handler without a writer.');
    return createServer(board, () => board.writerFor(token));
  });

  const fetch = async (request: Request): Promise<Response> => {
    const badHost = hostHeaderValidationResponse(request, localhostAllowedHostnames());
    if (badHost) return badHost;
    const path = new URL(request.url).pathname;

    // The page holds no board data: it asks /mcp for it with the token the person types in.
    if (path === PAGE_PATH) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405, 'Only GET.', { Allow: 'GET' });
      if (request.headers.has('origin')) return refuse(403, 'Requests from web pages are refused.');
      const page = await loadPage();
      return new Response(page.html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': pagePolicy(page),
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // The board serves programs and its own page: any other web page is refused.
    if (request.headers.has('origin') && !fromOwnPage(request)) {
      return refuse(403, 'Requests from web pages are refused.');
    }
    if (path !== MCP_PATH) return refuse(404, 'Not found.');

    const header = request.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const writer = board.writerFor(token);
    if (!writer) return refuse(401, 'A writer token is required.', { 'WWW-Authenticate': 'Bearer' });

    return handler.fetch(request, {
      authInfo: { token, clientId: writer.name, scopes: writer.owner ? ['owner'] : [] },
    });
  };
  return { fetch, announce: (uri) => void handler.notify.resourceUpdated(uri) };
}
