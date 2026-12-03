/**
 * The board over HTTP on the loopback address: one MCP endpoint at /mcp. Every request must name a local host,
 * come from no web page (no Origin), and carry a writer's token, which says who is writing.
 */
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
} from '@modelcontextprotocol/server';

import type { Board } from './board.ts';
import { createServer } from './mcp.ts';

export const MCP_PATH = '/mcp';

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: message }, { status, headers });
}

export function createFetch(board: Board): (request: Request) => Promise<Response> {
  const handler = createMcpHandler(({ authInfo }) => {
    const writer = authInfo ? board.writerFor(authInfo.token) : undefined;
    if (!writer) throw new Error('A request reached the MCP handler without a writer.');
    return createServer(board, writer);
  });

  return async (request) => {
    const badHost = hostHeaderValidationResponse(request, localhostAllowedHostnames());
    if (badHost) return badHost;
    // The board serves programs, not web pages: a browser always sends Origin, so any Origin is refused.
    if (request.headers.has('origin')) return refuse(403, 'Requests from web pages are refused.');
    if (new URL(request.url).pathname !== MCP_PATH) return refuse(404, 'Not found.');

    const header = request.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const writer = board.writerFor(token);
    if (!writer) return refuse(401, 'A writer token is required.', { 'WWW-Authenticate': 'Bearer' });

    return handler.fetch(request, {
      authInfo: { token, clientId: writer.name, scopes: writer.owner ? ['owner'] : [] },
    });
  };
}
