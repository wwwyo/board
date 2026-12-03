/**
 * The board: channels, threads, messages and the life of a task, kept in SQLite.
 *
 * Every change is appended to one ordered record (`records`) in the same transaction that changes the current
 * state, and nothing in the record is ever deleted. A cursor is a record's `seq`.
 */
import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';

export type TaskState = 'open' | 'claimed' | 'completed' | 'failed' | 'cancelled';
export type MessageKind = 'post' | 'progress' | 'question' | 'answer' | 'outcome' | 'note';

export const RECORD_TYPES = [
  'channel.created',
  'thread.created',
  'message.posted',
  'task.claimed',
  'task.progress',
  'task.question',
  'task.answered',
  'task.completed',
  'task.failed',
  'task.released',
  'task.cancelled',
  'task.reopened',
  'task.ping',
  'writer.added',
  'writer.removed',
] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export interface Writer {
  name: string;
  /** Owners (the person and whoever posts for them) may answer, cancel and reopen any task, not only their own. */
  owner: boolean;
}

export interface Channel {
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: string;
}

export interface Task {
  state: TaskState;
  dependsOn: string[];
  claimedBy: string | null;
  /** When the holder's lease runs out. Null while nobody holds it, and while a question waits for an answer. */
  leaseExpiresAt: string | null;
  question: { id: string; text: string } | null;
  outcome: string | null;
}

export interface Thread {
  id: string;
  channel: string;
  title: string;
  body: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  task: Task | null;
}

export interface ThreadView extends Thread {
  /** An open task whose dependencies are all completed. */
  ready: boolean;
  /** Dependencies that are not completed yet. */
  blockedBy: string[];
}

export interface Message {
  id: string;
  threadId: string;
  author: string;
  kind: MessageKind;
  text: string;
  createdAt: string;
}

export interface BoardRecord {
  seq: number;
  type: RecordType;
  at: string;
  actor: string;
  /** Null for a change to the board itself, such as a writer added. */
  channel: string | null;
  threadId: string | null;
  summary: string;
  /** The writers this change is for: whoever is mentioned, asked, answered, pinged or told their task ended. */
  for: string[];
}

/** What to read from the record: a channel, a thread, some types, or only what is for one writer. */
export interface RecordFilter {
  for?: string;
  channel?: string;
  threadId?: string;
  types?: RecordType[];
}

export type BoardErrorCode = 'not_found' | 'conflict' | 'forbidden' | 'invalid';

export class BoardError extends Error {
  readonly code: BoardErrorCode;
  constructor(code: BoardErrorCode, message: string) {
    super(message);
    this.name = 'BoardError';
    this.code = code;
  }
}

export const DEFAULT_LEASE_MS = 10 * 60_000;
export const MIN_LEASE_MS = 30_000;
export const MAX_LEASE_MS = 24 * 60 * 60_000;
const CHANNEL_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function clampLease(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_LEASE_MS;
  return Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, Math.round(ms)));
}

const WRITER_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** The name the board writes under when it changes something itself, such as a lease running out. */
export const BOARD_ACTOR = 'board';
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** "@name" at the start or after anything that is not part of a name. */
const MENTION = /(?:^|[^a-z0-9._-])@([a-z0-9][a-z0-9._-]{0,39})/g;

/** When a holder gets pinged: once the last fifth of the lease is left. */
function pingAt(row: { lease_expires_at: string | null; lease_ms: number | null }): number {
  const end = Date.parse(row.lease_expires_at ?? '');
  return end - (row.lease_ms ?? DEFAULT_LEASE_MS) / 5;
}

interface RecordRow {
  seq: number;
  type: RecordType;
  at: string;
  actor: string;
  channel: string | null;
  thread_id: string | null;
  summary: string;
  for_writers: string;
}

function toRecord(row: RecordRow): BoardRecord {
  return {
    seq: row.seq,
    type: row.type,
    at: row.at,
    actor: row.actor,
    channel: row.channel,
    threadId: row.thread_id,
    summary: row.summary,
    for: row.for_writers.trim() ? row.for_writers.trim().split(' ') : [],
  };
}

const id = (prefix: string) => `${prefix}_${randomBytes(5).toString('hex')}`;
const quote = (title: string) => `“${title}”`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS writers (
  name TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  owner INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  name TEXT PRIMARY KEY,
  description TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES channels(name),
  title TEXT NOT NULL,
  body TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  is_task INTEGER NOT NULL,
  state TEXT,
  depends_on TEXT NOT NULL DEFAULT '[]',
  claimed_by TEXT,
  lease_ms INTEGER,
  lease_expires_at TEXT,
  question_id TEXT,
  question_text TEXT,
  outcome TEXT,
  pinged_at TEXT
);
CREATE INDEX IF NOT EXISTS threads_by_channel ON threads(channel, created_at);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  author TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_thread ON messages(thread_id, created_at);
CREATE TABLE IF NOT EXISTS records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  channel TEXT,
  thread_id TEXT,
  summary TEXT NOT NULL,
  for_writers TEXT NOT NULL DEFAULT ''
);
CREATE TRIGGER IF NOT EXISTS records_append_only_update BEFORE UPDATE ON records
  BEGIN SELECT RAISE(ABORT, 'the record is append-only'); END;
CREATE TRIGGER IF NOT EXISTS records_append_only_delete BEFORE DELETE ON records
  BEGIN SELECT RAISE(ABORT, 'the record is append-only'); END;
`;

interface ThreadRow {
  id: string;
  channel: string;
  title: string;
  body: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  is_task: number;
  state: TaskState | null;
  depends_on: string;
  claimed_by: string | null;
  lease_ms: number | null;
  lease_expires_at: string | null;
  question_id: string | null;
  question_text: string | null;
  outcome: string | null;
  pinged_at: string | null;
}

export interface BoardOptions {
  /** A file path, or `:memory:` for a board that keeps nothing (tests). */
  file: string;
  /** The clock, for tests. */
  now?: () => Date;
}

export class Board {
  readonly #db: Database;
  readonly #now: () => Date;

  constructor(options: BoardOptions) {
    this.#db = new Database(options.file, { create: true, strict: true });
    this.#now = options.now ?? (() => new Date());
    this.#db.run('PRAGMA journal_mode = WAL');
    this.#db.run('PRAGMA busy_timeout = 5000');
    this.#db.run('PRAGMA foreign_keys = ON');
    this.#db.run(SCHEMA);
    this.#migrate();
  }

  /** Adds the columns a board made by an earlier version lacks. */
  #migrate(): void {
    const has = (table: string, column: string) =>
      this.#db
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .some((row) => row.name === column);
    if (!has('threads', 'pinged_at')) this.#db.run('ALTER TABLE threads ADD COLUMN pinged_at TEXT');
    if (!has('records', 'for_writers')) {
      this.#db.run("ALTER TABLE records ADD COLUMN for_writers TEXT NOT NULL DEFAULT ''");
    }
  }

  /**
   * Does what time alone does: tasks whose holder has gone quiet get a ping before the lease runs out, and tasks whose
   * lease ran out go back to the pool. Reads do this too; a server calls it on a timer so pings go out unasked.
   */
  tick(): void {
    this.#sweep();
  }

  close(): void {
    this.#db.close();
  }

  // ── Writers ──────────────────────────────────────────────────────────
  // Who wrote what comes from the token a connection presents, never from a name it claims. The board keeps only a
  // hash of each token; the token itself is shown once, to whoever adds the writer.

  /** Adds a writer and returns its token. */
  addWriter(name: string, owner = false): { writer: Writer; token: string } {
    if (!WRITER_NAME.test(name)) {
      throw new BoardError('invalid', `"${name}" is not a writer name: lowercase letters, digits, ".", "_" or "-".`);
    }
    if (name === BOARD_ACTOR) throw new BoardError('invalid', `"${BOARD_ACTOR}" is the board's own name.`);
    const token = `bt_${randomBytes(32).toString('base64url')}`;
    this.#tx(() => {
      try {
        this.#db
          .query('INSERT INTO writers (name, token_hash, owner, created_at) VALUES (?, ?, ?, ?)')
          .run(name, hashToken(token), owner ? 1 : 0, this.#stamp());
      } catch (error) {
        if (String(error).includes('UNIQUE'))
          throw new BoardError('conflict', `There is already a writer named ${name}.`);
        throw error;
      }
      // The record keeps the name and whether it is an owner, never the token or its hash.
      this.#record('writer.added', BOARD_ACTOR, null, null, `${name} can write${owner ? ', as an owner' : ''}`);
    });
    return { writer: { name, owner }, token };
  }

  /** Removes a writer, so its token stops working. What it wrote stays on the record. */
  removeWriter(name: string): boolean {
    return this.#tx(() => {
      const removed = this.#db.query('DELETE FROM writers WHERE name = ?').run(name).changes > 0;
      if (removed) this.#record('writer.removed', BOARD_ACTOR, null, null, `${name} can no longer write`);
      return removed;
    });
  }

  listWriters(): Writer[] {
    return this.#db
      .query<{ name: string; owner: number }, []>('SELECT name, owner FROM writers ORDER BY name')
      .all()
      .map((row) => ({ name: row.name, owner: row.owner === 1 }));
  }

  /** The writer a token belongs to, or undefined. */
  writerFor(token: string): Writer | undefined {
    if (!token) return undefined;
    const row = this.#db
      .query<{ name: string; owner: number }, [string]>('SELECT name, owner FROM writers WHERE token_hash = ?')
      .get(hashToken(token));
    return row ? { name: row.name, owner: row.owner === 1 } : undefined;
  }

  // ── Reading ──────────────────────────────────────────────────────────

  listChannels(): Channel[] {
    return this.#db
      .query<{ name: string; description: string | null; created_by: string; created_at: string }, []>(
        'SELECT * FROM channels ORDER BY name',
      )
      .all()
      .map((row) => ({
        name: row.name,
        description: row.description,
        createdBy: row.created_by,
        createdAt: row.created_at,
      }));
  }

  listThreads(filter: { channel?: string; state?: TaskState | 'ready' | 'waiting' } = {}): ThreadView[] {
    this.#sweep();
    return this.#db
      .query<ThreadRow, []>('SELECT * FROM threads ORDER BY created_at, rowid')
      .all()
      .map((row) => this.#view(row))
      .filter((thread) => {
        if (filter.channel && thread.channel !== filter.channel) return false;
        if (filter.state === 'ready') return thread.ready;
        if (filter.state === 'waiting') return thread.task?.question != null;
        if (filter.state) return thread.task?.state === filter.state;
        return true;
      });
  }

  getThread(threadId: string): ThreadView {
    this.#sweep();
    return this.#view(this.#row(threadId));
  }

  getMessages(threadId: string): Message[] {
    this.#row(threadId);
    return this.#db
      .query<
        { id: string; thread_id: string; author: string; kind: MessageKind; text: string; created_at: string },
        [string]
      >('SELECT * FROM messages WHERE thread_id = ? ORDER BY rowid')
      .all(threadId)
      .map((row) => ({
        id: row.id,
        threadId: row.thread_id,
        author: row.author,
        kind: row.kind,
        text: row.text,
        createdAt: row.created_at,
      }));
  }

  /** Records after `cursor` (a `seq`), oldest first, narrowed by `filter`. */
  recordsAfter(cursor: number, limit = 200, filter: RecordFilter = {}): BoardRecord[] {
    this.#sweep();
    const where = ['seq > ?'];
    const values: (string | number)[] = [cursor];
    if (filter.for) {
      where.push("instr(for_writers, ' ' || ? || ' ') > 0");
      values.push(filter.for);
    }
    if (filter.channel) {
      where.push('channel = ?');
      values.push(filter.channel);
    }
    if (filter.threadId) {
      where.push('thread_id = ?');
      values.push(filter.threadId);
    }
    if (filter.types && filter.types.length > 0) {
      where.push(`type IN (${filter.types.map(() => '?').join(', ')})`);
      values.push(...filter.types);
    }
    values.push(Math.min(Math.max(limit, 1), 1000));
    return this.#db
      .query<RecordRow, (string | number)[]>(`SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY seq LIMIT ?`)
      .all(...values)
      .map(toRecord);
  }

  /** The newest records that match, oldest first: what a reader that just arrived wants to see. */
  latestRecords(limit: number, filter: RecordFilter = {}): BoardRecord[] {
    this.#sweep();
    const where = ['1 = 1'];
    const values: (string | number)[] = [];
    if (filter.for) {
      where.push("instr(for_writers, ' ' || ? || ' ') > 0");
      values.push(filter.for);
    }
    if (filter.channel) {
      where.push('channel = ?');
      values.push(filter.channel);
    }
    if (filter.threadId) {
      where.push('thread_id = ?');
      values.push(filter.threadId);
    }
    values.push(Math.min(Math.max(limit, 1), 1000));
    return this.#db
      .query<RecordRow, (string | number)[]>(
        `SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`,
      )
      .all(...values)
      .map(toRecord)
      .reverse();
  }

  /** The position of the newest record, 0 on an empty board. */
  get cursor(): number {
    return this.#db.query<{ seq: number | null }, []>('SELECT MAX(seq) AS seq FROM records').get()?.seq ?? 0;
  }

  // ── Channels and threads ─────────────────────────────────────────────

  createChannel(name: string, description: string | undefined, actor: Writer): { channel: Channel; created: boolean } {
    return this.#tx(() => {
      const created = this.#ensureChannel(name, description, actor.name);
      return { channel: this.#channel(name), created };
    });
  }

  createThread(
    input: { channel: string; title: string; body?: string; task?: boolean; dependsOn?: string[] },
    actor: Writer,
  ): ThreadView {
    const title = input.title.trim();
    if (!title) throw new BoardError('invalid', 'A thread needs a title.');
    const isTask = input.task ?? true;
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    if (!isTask && dependsOn.length > 0) throw new BoardError('invalid', 'Only a task can depend on other tasks.');
    return this.#tx(() => {
      this.#ensureChannel(input.channel, undefined, actor.name);
      for (const dependency of dependsOn) {
        if (!this.#row(dependency).is_task) throw new BoardError('invalid', `${dependency} is not a task.`);
      }
      const at = this.#stamp();
      const threadId = id('t');
      this.#db
        .query(
          `INSERT INTO threads (id, channel, title, body, created_by, created_at, updated_at, is_task, state, depends_on)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          input.channel,
          title,
          input.body?.trim() || null,
          actor.name,
          at,
          at,
          isTask ? 1 : 0,
          isTask ? 'open' : null,
          JSON.stringify(dependsOn),
        );
      this.#record(
        'thread.created',
        actor.name,
        input.channel,
        threadId,
        `${actor.name} posted ${quote(title)}`,
        this.#mentions(`${title} ${input.body ?? ''}`),
      );
      return this.#view(this.#row(threadId));
    });
  }

  post(threadId: string, text: string, actor: Writer): Message {
    const body = text.trim();
    if (!body) throw new BoardError('invalid', 'A message needs some text.');
    return this.#tx(() => {
      const row = this.#row(threadId);
      const message = this.#append(row, actor.name, 'post', body);
      this.#record(
        'message.posted',
        actor.name,
        row.channel,
        threadId,
        `${actor.name} wrote on ${quote(row.title)}`,
        this.#mentions(body),
      );
      return message;
    });
  }

  // ── The task's life ──────────────────────────────────────────────────

  /** Takes the oldest ready task that matches, or the one named. Undefined when none is ready. */
  claim(filter: { threadId?: string; channel?: string }, actor: Writer, leaseMs?: number): ThreadView | undefined {
    this.#sweep();
    return this.#tx(() => {
      let row: ThreadRow | undefined;
      if (filter.threadId) {
        row = this.#row(filter.threadId);
        const view = this.#view(row);
        const task = this.#task(row);
        if (task.state === 'claimed' && task.claimedBy === actor.name) return view;
        if (task.state !== 'open') throw new BoardError('conflict', `${row.id} is ${describe(view)}.`);
        if (!view.ready) throw new BoardError('conflict', `${row.id} waits on ${view.blockedBy.join(', ')}.`);
      } else {
        row = this.#db
          .query<ThreadRow, []>("SELECT * FROM threads WHERE is_task = 1 AND state = 'open' ORDER BY created_at, rowid")
          .all()
          .find((candidate) => {
            if (filter.channel && candidate.channel !== filter.channel) return false;
            return this.#view(candidate).ready;
          });
        if (!row) return undefined;
      }
      const lease = clampLease(leaseMs);
      this.#update(row.id, {
        state: 'claimed',
        claimed_by: actor.name,
        lease_ms: lease,
        lease_expires_at: this.#leaseEnd(lease),
        pinged_at: null,
      });
      this.#record('task.claimed', actor.name, row.channel, row.id, `${actor.name} took ${quote(row.title)}`);
      return this.#view(this.#row(row.id));
    });
  }

  /**
   * Says what changed on a held task. Every update starts the lease again, at the length given here or the one last
   * set, so a holder that keeps reporting keeps the task. While a question waits, the lease stays stopped.
   */
  progress(threadId: string, actor: Writer, text: string, leaseMs?: number): ThreadView {
    const body = required(text, 'A progress update needs some text.');
    return this.#holding(threadId, actor, (row) => {
      const lease = leaseMs === undefined ? (row.lease_ms ?? DEFAULT_LEASE_MS) : clampLease(leaseMs);
      this.#update(row.id, {
        lease_ms: lease,
        lease_expires_at: row.question_id ? null : this.#leaseEnd(lease),
        pinged_at: null,
      });
      this.#append(row, actor.name, 'progress', body);
      this.#record(
        'task.progress',
        actor.name,
        row.channel,
        row.id,
        `${actor.name}: ${clip(body)}`,
        this.#mentions(body),
      );
    });
  }

  /** Asks whoever posted the task. The lease stops until the answer comes: waiting on someone is not going quiet. */
  ask(threadId: string, actor: Writer, text: string): ThreadView {
    const body = required(text, 'A question needs some text.');
    return this.#holding(threadId, actor, (row) => {
      if (row.question_id) throw new BoardError('conflict', `${row.id} already waits on an answer.`);
      const questionId = id('q');
      this.#update(row.id, { question_id: questionId, question_text: body, lease_expires_at: null });
      this.#append(row, actor.name, 'question', body);
      this.#record(
        'task.question',
        actor.name,
        row.channel,
        row.id,
        `${actor.name} asked on ${quote(row.title)}: ${clip(body)}`,
        [row.created_by, ...this.#mentions(body)],
      );
    });
  }

  /** Answers the open question. Pass `questionId` so an answer to an older question is not applied to a newer one. */
  answer(threadId: string, actor: Writer, text: string, questionId?: string): ThreadView {
    const body = required(text, 'An answer needs some text.');
    return this.#tx(() => {
      const row = this.#row(threadId);
      this.#mayDirect(row, actor, 'answer');
      if (!row.question_id) throw new BoardError('conflict', `${row.id} has no open question.`);
      if (questionId && questionId !== row.question_id) {
        throw new BoardError('conflict', `Question ${questionId} is no longer open on ${row.id}.`);
      }
      this.#update(row.id, {
        question_id: null,
        question_text: null,
        lease_expires_at: this.#leaseEnd(row.lease_ms ?? DEFAULT_LEASE_MS),
        pinged_at: null,
      });
      this.#append(row, actor.name, 'answer', body);
      this.#record('task.answered', actor.name, row.channel, row.id, `${actor.name} answered on ${quote(row.title)}`, [
        row.claimed_by ?? '',
        ...this.#mentions(body),
      ]);
      return this.#view(this.#row(row.id));
    });
  }

  complete(threadId: string, actor: Writer, outcome: string | undefined): ThreadView {
    return this.#holding(threadId, actor, (row) => {
      this.#finish(row, 'completed', outcome?.trim() || null, actor.name);
      this.#record('task.completed', actor.name, row.channel, row.id, `${actor.name} finished ${quote(row.title)}`, [
        row.created_by,
        ...this.#mentions(outcome ?? ''),
      ]);
    });
  }

  fail(threadId: string, actor: Writer, reason: string): ThreadView {
    const body = required(reason, 'Say why the task failed.');
    return this.#holding(threadId, actor, (row) => {
      this.#finish(row, 'failed', body, actor.name);
      this.#record(
        'task.failed',
        actor.name,
        row.channel,
        row.id,
        `${actor.name} could not finish ${quote(row.title)}: ${clip(body)}`,
        [row.created_by, ...this.#mentions(body)],
      );
    });
  }

  /** Gives a held task back to the pool. Only its holder may; a holder that goes quiet loses it with the lease. */
  release(threadId: string, actor: Writer, reason?: string): ThreadView {
    return this.#tx(() => {
      const row = this.#row(threadId);
      const task = this.#task(row);
      if (task.state !== 'claimed') throw new BoardError('conflict', `${row.id} is not held by anyone.`);
      if (task.claimedBy !== actor.name) {
        throw new BoardError('forbidden', `Only ${task.claimedBy}, who holds ${row.id}, can give it back.`);
      }
      const why = reason?.trim() || `given back by ${actor.name}`;
      this.#reopen(row, actor.name, `${task.claimedBy} no longer holds it: ${why}`);
      this.#record(
        'task.released',
        actor.name,
        row.channel,
        row.id,
        `${quote(row.title)} is back in the pool (${why})`,
        [row.created_by],
      );
      return this.#view(this.#row(row.id));
    });
  }

  cancel(threadId: string, actor: Writer, reason?: string): ThreadView {
    return this.#tx(() => {
      const row = this.#row(threadId);
      this.#mayDirect(row, actor, 'cancel');
      const task = this.#task(row);
      if (task.state !== 'open' && task.state !== 'claimed') {
        throw new BoardError('conflict', `${row.id} is ${task.state}; only an open or held task can be cancelled.`);
      }
      this.#finish(row, 'cancelled', reason?.trim() || null, actor.name);
      this.#record('task.cancelled', actor.name, row.channel, row.id, `${actor.name} cancelled ${quote(row.title)}`, [
        row.claimed_by ?? '',
        ...this.#mentions(reason ?? ''),
      ]);
      return this.#view(this.#row(row.id));
    });
  }

  /** Puts a failed or cancelled task back in the pool. */
  reopen(threadId: string, actor: Writer, note?: string): ThreadView {
    return this.#tx(() => {
      const row = this.#row(threadId);
      this.#mayDirect(row, actor, 'reopen');
      const task = this.#task(row);
      if (task.state !== 'failed' && task.state !== 'cancelled') {
        throw new BoardError(
          'conflict',
          `${row.id} is ${task.state}; only a failed or cancelled task can be reopened.`,
        );
      }
      this.#reopen(row, actor.name, note?.trim() || `${actor.name} reopened it`);
      this.#record(
        'task.reopened',
        actor.name,
        row.channel,
        row.id,
        `${actor.name} reopened ${quote(row.title)}`,
        this.#mentions(note ?? ''),
      );
      return this.#view(this.#row(row.id));
    });
  }

  // ── Internals ────────────────────────────────────────────────────────

  #tx<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }

  #stamp(): string {
    return this.#now().toISOString();
  }

  #leaseEnd(ms: number): string {
    return new Date(this.#now().getTime() + ms).toISOString();
  }

  /**
   * Time's own changes, on the record: a holder whose lease is nearly out (the last fifth of it) is pinged once, and a
   * lease that ran out puts the task back in the pool.
   */
  #sweep(): void {
    this.#ping();
    const at = this.#stamp();
    const expired = this.#db
      .query<ThreadRow, [string]>("SELECT * FROM threads WHERE state = 'claimed' AND lease_expires_at <= ?")
      .all(at);
    if (expired.length === 0) return;
    this.#tx(() => {
      for (const row of expired) {
        const fresh = this.#row(row.id);
        // A null lease means a question is waiting: an ask may have landed since the tasks were picked.
        if (fresh.state !== 'claimed' || fresh.lease_expires_at === null || fresh.lease_expires_at > at) continue;
        this.#reopen(fresh, BOARD_ACTOR, `${fresh.claimed_by}'s lease ran out`);
        this.#record(
          'task.released',
          BOARD_ACTOR,
          fresh.channel,
          fresh.id,
          `${quote(fresh.title)} is back in the pool (lease ran out)`,
          [fresh.claimed_by ?? '', fresh.created_by],
        );
      }
    });
  }

  #ping(): void {
    const now = this.#now().getTime();
    const due = this.#db
      .query<ThreadRow, []>(
        "SELECT * FROM threads WHERE state = 'claimed' AND lease_expires_at IS NOT NULL AND pinged_at IS NULL",
      )
      .all()
      .filter((row) => now >= pingAt(row));
    if (due.length === 0) return;
    this.#tx(() => {
      for (const row of due) {
        const fresh = this.#row(row.id);
        if (fresh.state !== 'claimed' || fresh.lease_expires_at === null || fresh.pinged_at !== null) continue;
        if (now >= Date.parse(fresh.lease_expires_at) || now < pingAt(fresh)) continue;
        this.#db.query('UPDATE threads SET pinged_at = ? WHERE id = ?').run(this.#stamp(), fresh.id);
        this.#record(
          'task.ping',
          BOARD_ACTOR,
          fresh.channel,
          fresh.id,
          `Still on ${quote(fresh.title)}? Its lease runs out at ${fresh.lease_expires_at}; task_progress keeps it.`,
          [fresh.claimed_by ?? ''],
        );
      }
    });
  }

  /** Writers named with @ in some text, such as "@codex": only names the board knows. */
  #mentions(text: string): string[] {
    const names = [...text.matchAll(MENTION)].map((match) => (match[1] ?? '').replace(/[._-]+$/, ''));
    if (names.length === 0) return [];
    const known = new Set(this.listWriters().map((writer) => writer.name));
    return names.filter((name) => known.has(name));
  }

  #ensureChannel(name: string, description: string | undefined, actor: string): boolean {
    if (!CHANNEL_NAME.test(name)) {
      throw new BoardError(
        'invalid',
        `"${name}" is not a channel name: one word of lowercase letters, digits, ".", "_" or "-".`,
      );
    }
    if (this.#db.query('SELECT 1 FROM channels WHERE name = ?').get(name)) return false;
    this.#db
      .query('INSERT INTO channels (name, description, created_by, created_at) VALUES (?, ?, ?, ?)')
      .run(name, description?.trim() || null, actor, this.#stamp());
    this.#record('channel.created', actor, name, null, `${actor} opened #${name}`);
    return true;
  }

  #channel(name: string): Channel {
    const row = this.#db
      .query<{ name: string; description: string | null; created_by: string; created_at: string }, [string]>(
        'SELECT * FROM channels WHERE name = ?',
      )
      .get(name);
    if (!row) throw new BoardError('not_found', `There is no channel #${name}.`);
    return { name: row.name, description: row.description, createdBy: row.created_by, createdAt: row.created_at };
  }

  #row(threadId: string): ThreadRow {
    const row = this.#db.query<ThreadRow, [string]>('SELECT * FROM threads WHERE id = ?').get(threadId);
    if (!row) throw new BoardError('not_found', `There is no thread ${threadId}.`);
    return row;
  }

  #task(row: ThreadRow): Task {
    const task = this.#view(row).task;
    if (!task) throw new BoardError('invalid', `${row.id} is a discussion, not a task.`);
    return task;
  }

  #view(row: ThreadRow): ThreadView {
    const dependsOn = JSON.parse(row.depends_on) as string[];
    const task: Task | null = row.is_task
      ? {
          state: row.state ?? 'open',
          dependsOn,
          claimedBy: row.claimed_by,
          leaseExpiresAt: row.lease_expires_at,
          question: row.question_id ? { id: row.question_id, text: row.question_text ?? '' } : null,
          outcome: row.outcome,
        }
      : null;
    const blockedBy = dependsOn.filter(
      (dependency) =>
        this.#db.query<{ state: string | null }, [string]>('SELECT state FROM threads WHERE id = ?').get(dependency)
          ?.state !== 'completed',
    );
    return {
      id: row.id,
      channel: row.channel,
      title: row.title,
      body: row.body,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      task,
      ready: task?.state === 'open' && blockedBy.length === 0,
      blockedBy,
    };
  }

  /** Runs a change that only the agent holding the task may make. */
  #holding(threadId: string, actor: Writer, change: (row: ThreadRow) => void): ThreadView {
    this.#sweep();
    return this.#tx(() => {
      const row = this.#row(threadId);
      const task = this.#task(row);
      if (task.state !== 'claimed' || task.claimedBy !== actor.name) {
        throw new BoardError(
          'forbidden',
          task.state === 'claimed'
            ? `${row.id} is held by ${task.claimedBy}, not ${actor.name}.`
            : `${row.id} is ${task.state}; take it with task_claim first.`,
        );
      }
      change(row);
      return this.#view(this.#row(row.id));
    });
  }

  /** Whoever posted the task, or an owner, directs it: answers, cancels, reopens, takes it back. */
  #mayDirect(row: ThreadRow, actor: Writer, what: string): void {
    this.#task(row);
    if (actor.owner || row.created_by === actor.name) return;
    throw new BoardError('forbidden', `Only ${row.created_by}, who posted ${row.id}, or an owner may ${what} it.`);
  }

  #finish(row: ThreadRow, state: 'completed' | 'failed' | 'cancelled', outcome: string | null, actor: string): void {
    this.#update(row.id, {
      state,
      outcome,
      lease_expires_at: null,
      question_id: null,
      question_text: null,
    });
    if (outcome) this.#append(row, actor, 'outcome', outcome);
  }

  #reopen(row: ThreadRow, actor: string, note: string): void {
    this.#update(row.id, {
      state: 'open',
      claimed_by: null,
      lease_ms: null,
      lease_expires_at: null,
      question_id: null,
      question_text: null,
      outcome: null,
      pinged_at: null,
    });
    this.#append(row, actor, 'note', note);
  }

  #update(threadId: string, fields: Partial<Omit<ThreadRow, 'id'>>): void {
    const entries = Object.entries({ ...fields, updated_at: this.#stamp() });
    this.#db
      .query(`UPDATE threads SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`)
      .run(...entries.map(([, value]) => value as string | number | null), threadId);
  }

  #append(row: ThreadRow, author: string, kind: MessageKind, text: string): Message {
    const message: Message = { id: id('m'), threadId: row.id, author, kind, text, createdAt: this.#stamp() };
    this.#db
      .query('INSERT INTO messages (id, thread_id, author, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(message.id, message.threadId, author, kind, text, message.createdAt);
    this.#db.query('UPDATE threads SET updated_at = ? WHERE id = ?').run(message.createdAt, row.id);
    return message;
  }

  #record(
    type: RecordType,
    actor: string,
    channel: string | null,
    threadId: string | null,
    summary: string,
    forWriters: string[] = [],
  ): void {
    // Nobody is told of their own change. Stored as " a b " so a name is found whole.
    const names = [...new Set(forWriters)].filter((name) => name && name !== actor && name !== BOARD_ACTOR);
    this.#db
      .query(
        'INSERT INTO records (type, at, actor, channel, thread_id, summary, for_writers) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(type, this.#stamp(), actor, channel, threadId, summary, names.length > 0 ? ` ${names.join(' ')} ` : '');
  }
}

/** One phrase for where a thread stands, e.g. "held by codex" or "waiting for an answer". */
export function describe(thread: ThreadView): string {
  const task = thread.task;
  if (!task) return 'a discussion';
  if (task.state === 'claimed') {
    return task.question ? `held by ${task.claimedBy}, waiting for an answer` : `held by ${task.claimedBy}`;
  }
  if (task.state === 'open') return thread.ready ? 'ready' : `waiting on ${thread.blockedBy.join(', ')}`;
  return task.state;
}

function required(text: string, message: string): string {
  const body = text.trim();
  if (!body) throw new BoardError('invalid', message);
  return body;
}

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ');
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** The thread's task in MCP Tasks' words. An open task has none: in MCP a task exists only once someone works on it. */
export function mcpStatus(
  thread: ThreadView,
): 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled' | null {
  const task = thread.task;
  if (!task || task.state === 'open') return null;
  if (task.state === 'claimed') return task.question ? 'input_required' : 'working';
  return task.state;
}
