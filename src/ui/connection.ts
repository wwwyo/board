/**
 * The page is an MCP client of the board, like any agent: everything it shows comes from the board's own tools and
 * resources. Opened in a browser it connects to /mcp with a writer's token; opened inside a chat that shows MCP Apps,
 * the chat connects for it.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { App } from '@modelcontextprotocol/ext-apps';

export interface Connection {
  /** Calls one of the board's tools and returns what it answered, or throws what it refused with. */
  call<T>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** Reads one of the board's resources. */
  read<T>(uri: string): Promise<T>;
  /** How often the page reads on from its cursor. */
  pollMs: number;
}

const INFO = { name: 'board-page', version: '0.1.0' };

interface ToolAnswer {
  content?: { type: string; text?: string }[];
  isError?: boolean;
}

interface ResourceAnswer {
  contents?: ({ text: string } | { blob: string })[];
}

function fromTool<T>(answer: ToolAnswer): T {
  const text = answer.content?.find((part) => part.type === 'text')?.text ?? '';
  if (answer.isError) throw new Error(text || 'The board refused.');
  return JSON.parse(text) as T;
}

function fromResource<T>(answer: ResourceAnswer): T {
  const first = answer.contents?.[0];
  return JSON.parse(first && 'text' in first ? first.text : 'null') as T;
}

/** Whether the page runs inside a chat's frame rather than in a tab of its own. */
export function inHost(): boolean {
  return window.parent !== window;
}

export async function connectToHost(): Promise<Connection> {
  const app = new App(INFO);
  await app.connect();
  return {
    call: async (name, args = {}) => fromTool(await app.callServerTool({ name, arguments: args })),
    read: async (uri) => fromResource(await app.readServerResource({ uri })),
    pollMs: 5_000,
  };
}

/** Connects to the board this page was served from, as the writer whose token this is. */
export async function connectToBoard(token: string): Promise<Connection> {
  const client = new Client(INFO);
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', window.location.origin), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return {
    call: async (name, args = {}) => fromTool(await client.callTool({ name, arguments: args })),
    read: async (uri) => fromResource(await client.readResource({ uri })),
    pollMs: 2_000,
  };
}
