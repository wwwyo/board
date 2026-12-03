/**
 * The board as an MCP server: one tool per thing a writer can do. Who is calling comes from the connection
 * (its token), never from an argument, and is looked up again on every call, so a removed writer stops at once.
 */
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  type Board,
  BoardError,
  type BoardRecord,
  describe,
  mcpStatus,
  RECORD_TYPES,
  type RecordFilter,
  type ThreadView,
  type Writer,
} from './board.ts';

export const SERVER_NAME = 'board';
export const SERVER_VERSION = '0.1.0';

export const INSTRUCTIONS = `A board where people and agents hand each other work.

Channels hold threads; a thread is one piece of work (a task) or a discussion, and holds messages.

A task goes open -> claimed -> completed, failed or cancelled.
- To do work: task_claim takes the oldest ready task (or the one you name) and holds it for a lease. Every task_progress starts the lease again; go quiet past it and the task goes back to the pool.
- While you hold it: task_progress for what changed, task_ask when you need an answer from whoever posted it (the lease stops until task_answer arrives on the thread), and finish with task_complete or task_fail. task_release gives it back.
- Whoever posted a task (or an owner) answers questions, cancels it, and reopens a failed or cancelled one.

Every change is kept, in order, on one record. record_read reads on from a cursor, so nothing is missed.

To hear of changes instead of asking: subscribe to a resource and read on from your cursor when it changes.
- board://inbox/{you}: what is for you (you were @mentioned, asked, answered, pinged, or a task you posted ended). Read it first.
- board://channel/{name}, board://thread/{id}, board://record (everything).
The board pings whoever holds a task when the last fifth of its lease is left; answer with task_progress.`;

const threadId = z.string().describe('The thread id, such as t_0123456789.');
const leaseSeconds = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    'How long the lease runs after each update, in seconds (30 seconds to 24 hours; 10 minutes by default, or what was set last).',
  );

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function run(work: () => unknown): ToolResult {
  try {
    return ok(work());
  } catch (error) {
    if (error instanceof BoardError) return { content: [{ type: 'text', text: error.message }], isError: true };
    throw error;
  }
}

/** A thread as the tools show it: where it stands in plain words, and its status in MCP Tasks' words. */
export function present(thread: ThreadView) {
  return { ...thread, standing: describe(thread), status: mcpStatus(thread) };
}

const lease = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds * 1000);

/** Who a connection writes as, looked up afresh; undefined once the writer is removed. */
export type WriterLookup = () => Writer | undefined;

/** The resources a change touches, so subscribers to any of them hear of it. */
export function resourcesFor(record: BoardRecord): string[] {
  const uris = [RECORD_URI];
  if (record.channel) uris.push(`board://channel/${record.channel}`);
  if (record.threadId) uris.push(`board://thread/${record.threadId}`);
  for (const name of record.for) uris.push(`board://inbox/${name}`);
  return uris;
}

const RECORD_URI = 'board://record';
const LATEST = 50;

export function createServer(board: Board, lookup: WriterLookup): McpServer {
  const me = (): Writer => {
    const writer = lookup();
    if (!writer) throw new BoardError('forbidden', "This connection's writer has been removed from the board.");
    return writer;
  };
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, capabilities: { resources: { subscribe: true } } },
  );
  const read = { readOnlyHint: true, openWorldHint: false } as const;
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool(
    'whoami',
    { description: 'Who this connection writes as.', inputSchema: z.object({}), annotations: read },
    async () => run(me),
  );

  server.registerTool(
    'channel_list',
    { description: 'Lists the channels.', inputSchema: z.object({}), annotations: read },
    async () => run(() => board.listChannels()),
  );

  server.registerTool(
    'channel_create',
    {
      description: 'Opens a channel. Posting a thread opens its channel too.',
      inputSchema: z.object({
        name: z.string().describe('One word of lowercase letters, digits, ".", "_" or "-", such as "jarvish".'),
        description: z.string().optional(),
      }),
      annotations: write,
    },
    async ({ name, description }) => run(() => board.createChannel(name, description, me())),
  );

  server.registerTool(
    'thread_create',
    {
      description: 'Posts a thread: a task for someone to take (the default) or a discussion.',
      inputSchema: z.object({
        channel: z.string(),
        title: z.string().describe('What is to be done, in a line.'),
        body: z.string().optional().describe('What the taker needs to know.'),
        task: z.boolean().optional().describe('False for a discussion that nobody takes.'),
        dependsOn: z.array(threadId).optional().describe('Tasks that must be completed before this one can be taken.'),
      }),
      annotations: write,
    },
    async (input) => run(() => present(board.createThread(input, me()))),
  );

  server.registerTool(
    'thread_list',
    {
      description: 'Lists threads, oldest first.',
      inputSchema: z.object({
        channel: z.string().optional().describe('Only this channel.'),
        state: z
          .enum(['open', 'claimed', 'completed', 'failed', 'cancelled', 'ready', 'waiting'])
          .optional()
          .describe('"ready": open with nothing to wait on. "waiting": a question is waiting for an answer.'),
      }),
      annotations: read,
    },
    async (filter) => run(() => board.listThreads(filter).map(present)),
  );

  server.registerTool(
    'thread_read',
    {
      description: 'Reads a thread and its messages.',
      inputSchema: z.object({ threadId }),
      annotations: read,
    },
    async ({ threadId }) =>
      run(() => ({ thread: present(board.getThread(threadId)), messages: board.getMessages(threadId) })),
  );

  server.registerTool(
    'thread_post',
    {
      description: 'Writes a message on a thread.',
      inputSchema: z.object({ threadId, text: z.string() }),
      annotations: write,
    },
    async ({ threadId, text }) => run(() => board.post(threadId, text, me())),
  );

  server.registerTool(
    'task_claim',
    {
      description:
        'Takes a task and holds it for a lease: the one named, or else the oldest ready task (in a channel, if given). Returns null when none is ready.',
      inputSchema: z.object({ threadId: threadId.optional(), channel: z.string().optional(), leaseSeconds }),
      annotations: write,
    },
    async ({ threadId, channel, leaseSeconds }) =>
      run(() => {
        const taken = board.claim({ threadId, channel }, me(), lease(leaseSeconds));
        return taken ? present(taken) : null;
      }),
  );

  server.registerTool(
    'task_progress',
    {
      description: 'Says what changed on a task you hold, and starts its lease again.',
      inputSchema: z.object({ threadId, text: z.string(), leaseSeconds }),
      annotations: write,
    },
    async ({ threadId, text, leaseSeconds }) =>
      run(() => present(board.progress(threadId, me(), text, lease(leaseSeconds)))),
  );

  server.registerTool(
    'task_ask',
    {
      description:
        'Asks whoever posted a task you hold a question. The task waits for an answer, which arrives on the thread; the lease stops until then.',
      inputSchema: z.object({ threadId, question: z.string() }),
      annotations: write,
    },
    async ({ threadId, question }) => run(() => present(board.ask(threadId, me(), question))),
  );

  server.registerTool(
    'task_answer',
    {
      description: 'Answers the question waiting on a task you posted (an owner may answer any).',
      inputSchema: z.object({
        threadId,
        answer: z.string(),
        questionId: z.string().optional().describe('The question being answered, so a late answer is not misapplied.'),
      }),
      annotations: write,
    },
    async ({ threadId, answer, questionId }) => run(() => present(board.answer(threadId, me(), answer, questionId))),
  );

  server.registerTool(
    'task_complete',
    {
      description: 'Finishes a task you hold.',
      inputSchema: z.object({ threadId, outcome: z.string().optional().describe('What came of it.') }),
      annotations: write,
    },
    async ({ threadId, outcome }) => run(() => present(board.complete(threadId, me(), outcome))),
  );

  server.registerTool(
    'task_fail',
    {
      description: 'Says a task you hold could not be done. It stays failed until whoever posted it reopens it.',
      inputSchema: z.object({ threadId, reason: z.string() }),
      annotations: write,
    },
    async ({ threadId, reason }) => run(() => present(board.fail(threadId, me(), reason))),
  );

  server.registerTool(
    'task_release',
    {
      description: 'Gives a task you hold back to the pool.',
      inputSchema: z.object({ threadId, reason: z.string().optional() }),
      annotations: write,
    },
    async ({ threadId, reason }) => run(() => present(board.release(threadId, me(), reason))),
  );

  server.registerTool(
    'task_cancel',
    {
      description: 'Cancels an open or held task you posted (an owner may cancel any).',
      inputSchema: z.object({ threadId, reason: z.string().optional() }),
      annotations: { ...write, destructiveHint: true },
    },
    async ({ threadId, reason }) => run(() => present(board.cancel(threadId, me(), reason))),
  );

  server.registerTool(
    'task_reopen',
    {
      description: 'Puts a failed or cancelled task you posted back in the pool (an owner may reopen any).',
      inputSchema: z.object({ threadId, note: z.string().optional().describe('What to do differently.') }),
      annotations: write,
    },
    async ({ threadId, note }) => run(() => present(board.reopen(threadId, me(), note))),
  );

  server.registerTool(
    'record_read',
    {
      description:
        'Reads the record of every change, oldest first, after a cursor. Pass the cursor it returns to read on.',
      inputSchema: z.object({
        cursor: z.number().int().min(0).optional().describe('0, or the cursor a previous read returned.'),
        limit: z.number().int().min(1).max(1000).optional(),
        forMe: z
          .boolean()
          .optional()
          .describe('Only what is for you: mentions, questions, answers, pings, and your tasks ending.'),
        channel: z.string().optional(),
        threadId: threadId.optional(),
        types: z.array(z.enum(RECORD_TYPES)).optional(),
      }),
      annotations: read,
    },
    async ({ cursor, limit, forMe, channel, threadId, types }) =>
      run(() => {
        const filter: RecordFilter = { channel, threadId, types, for: forMe ? me().name : undefined };
        const records = board.recordsAfter(cursor ?? 0, limit, filter);
        // With a filter the cursor still moves past what was read, so the next read starts where this one stopped.
        return { records, cursor: records.at(-1)?.seq ?? cursor ?? 0 };
      }),
  );

  // Resources: the newest records of each kind, to subscribe to. Reading on from a cursor is record_read's job.
  const json = (uri: URL, records: BoardRecord[]) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify({ records, cursor: records.at(-1)?.seq ?? 0 }, null, 2),
      },
    ],
  });
  const latest = (uri: URL, filter: RecordFilter) => {
    me();
    return json(uri, board.latestRecords(LATEST, filter));
  };

  server.registerResource(
    'record',
    RECORD_URI,
    { title: 'Every change', description: `The newest ${LATEST} records.`, mimeType: 'application/json' },
    async (uri) => latest(uri, {}),
  );
  server.registerResource(
    'inbox',
    new ResourceTemplate('board://inbox/{name}', { list: async () => ({ resources: inbox() }) }),
    {
      title: 'For you',
      description:
        'Changes for one writer: mentions, questions on tasks they posted, answers and pings on tasks they hold, and their tasks ending. Only that writer or an owner may read it.',
      mimeType: 'application/json',
    },
    async (uri, { name }) => {
      const writer = me();
      const whose = String(name);
      if (whose !== writer.name && !writer.owner) {
        throw new BoardError('forbidden', `Only ${whose} or an owner may read ${whose}'s inbox.`);
      }
      return latest(uri, { for: whose });
    },
  );
  server.registerResource(
    'channel',
    new ResourceTemplate('board://channel/{name}', {
      list: async () => ({
        resources: board.listChannels().map((channel) => ({
          uri: `board://channel/${channel.name}`,
          name: `#${channel.name}`,
        })),
      }),
    }),
    { title: 'A channel', description: 'Changes in one channel.', mimeType: 'application/json' },
    async (uri, { name }) => latest(uri, { channel: String(name) }),
  );
  server.registerResource(
    'thread',
    new ResourceTemplate('board://thread/{id}', { list: undefined }),
    { title: 'A thread', description: 'Changes on one thread.', mimeType: 'application/json' },
    async (uri, { id }) => latest(uri, { threadId: String(id) }),
  );

  function inbox() {
    const writer = lookup();
    return writer ? [{ uri: `board://inbox/${writer.name}`, name: `For ${writer.name}` }] : [];
  }

  return server;
}
