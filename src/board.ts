/**
 * The board: channels, threads, messages and the life of a task, kept in SQLite.
 *
 * Every change is appended to one ordered record (`records`) in the same transaction that changes the current
 * state, and nothing in the record is ever deleted. A cursor is a record's `seq`.
 */
import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';

export type TaskState = 'open' | 'claimed' | 'completed' | 'failed' | 'cancelled';
export type MessageKind = 'post' | 'progress' | 'question' | 'answer' | 'outcome' | 'sent_back' | 'note';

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
  'task.advanced',
  'task.sent_back',
  'channel.updated',
  'member.joined',
  'member.changed',
  'member.left',
  'writer.added',
  'writer.removed',
] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export interface Writer {
  name: string;
  /** Owners (the person and whoever posts for them) may answer, cancel and reopen any task, not only their own. */
  owner: boolean;
}

/**
 * One step a task in a channel goes through, such as "implement" then "review". The channel's owner sets them; a task
 * keeps the stages its channel had when it was posted.
 */
export interface Stage {
  name: string;
  /** Only members the owner gave this role in the channel may take the task at this stage. */
  role?: string;
  /** Whoever finished any of these earlier stages may not take this one, so nobody reviews their own work. */
  distinctFrom?: string[];
  /** What the holder must hand in to finish this stage, by name, such as "pr". */
  evidence?: string[];
  /** The earlier stage task_send_back returns the task to, such as review returning it to "implement". */
  sendBackTo?: string;
}

export interface Channel {
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: string;
  /** The stages a task posted here goes through; none means one step. */
  stages: Stage[];
  /** How many times a task may be sent back before it fails and waits on whoever posted it. */
  maxSendBacks: number;
}

/** A writer that joined a channel. Only members take its tasks; the roles, set by an owner, open stages to them. */
export interface Member {
  channel: string;
  writer: string;
  roles: string[];
  joinedAt: string;
}

export interface Task {
  state: TaskState;
  dependsOn: string[];
  claimedBy: string | null;
  /** When the holder's lease runs out. Null while nobody holds it, and while a question waits for an answer. */
  leaseExpiresAt: string | null;
  question: { id: string; text: string } | null;
  outcome: string | null;
  /** The only writer who may take it (at its first stage, when it has stages). */
  assignee: string | null;
  /** Where it stands among its stages; null when it has none. */
  stage: Stage | null;
  stages: Stage[];
  /** How many times it has been sent back, and how many it may be before it fails. */
  sendBacks: number;
  maxSendBacks: number;
  /** Who finished each stage, every time it was finished. */
  doneBy: Record<string, string[]>;
  /** What was handed in at each stage, the last time it was finished. */
  evidence: Record<string, Record<string, string>>;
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
export const DEFAULT_MAX_SEND_BACKS = 3;
const MAX_STAGES = 10;
export const MIN_LEASE_MS = 30_000;
export const MAX_LEASE_MS = 24 * 60 * 60_000;
const CHANNEL_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function clampLease(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_LEASE_MS;
  return Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, Math.round(ms)));
}

const WRITER_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** Stage, role and evidence names: one lowercase word, like channel names. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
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
  created_at TEXT NOT NULL,
  stages TEXT NOT NULL DEFAULT '[]',
  max_send_backs INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_SEND_BACKS}
);
CREATE TABLE IF NOT EXISTS members (
  channel TEXT NOT NULL REFERENCES channels(name),
  writer TEXT NOT NULL,
  roles TEXT NOT NULL DEFAULT '[]',
  joined_at TEXT NOT NULL,
  PRIMARY KEY (channel, writer)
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
  pinged_at TEXT,
  assignee TEXT,
  stage TEXT,
  stages TEXT NOT NULL DEFAULT '[]',
  send_backs INTEGER NOT NULL DEFAULT 0,
  max_send_backs INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_SEND_BACKS},
  done_by TEXT NOT NULL DEFAULT '{}',
  evidence TEXT NOT NULL DEFAULT '{}'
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
  assignee: string | null;
  stage: string | null;
  stages: string;
  send_backs: number;
  max_send_backs: number;
  done_by: string;
  evidence: string;
}

interface ChannelRow {
  name: string;
  description: string | null;
  created_by: string;
  created_at: string;
  stages: string;
  max_send_backs: number;
}

interface MemberRow {
  channel: string;
  writer: string;
  roles: string;
  joined_at: string;
}

function toChannel(row: ChannelRow): Channel {
  return {
    name: row.name,
    description: row.description,
    createdBy: row.created_by,
    createdAt: row.created_at,
    stages: JSON.parse(row.stages) as Stage[],
    maxSendBacks: row.max_send_backs,
  };
}

function toMember(row: MemberRow): Member {
  return {
    channel: row.channel,
    writer: row.writer,
    roles: JSON.parse(row.roles) as string[],
    joinedAt: row.joined_at,
  };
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
    const columns: [string, string, string][] = [
      ['threads', 'pinged_at', 'TEXT'],
      ['threads', 'assignee', 'TEXT'],
      ['threads', 'stage', 'TEXT'],
      ['threads', 'stages', "TEXT NOT NULL DEFAULT '[]'"],
      ['threads', 'send_backs', 'INTEGER NOT NULL DEFAULT 0'],
      ['threads', 'max_send_backs', `INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_SEND_BACKS}`],
      ['threads', 'done_by', "TEXT NOT NULL DEFAULT '{}'"],
      ['threads', 'evidence', "TEXT NOT NULL DEFAULT '{}'"],
      ['channels', 'stages', "TEXT NOT NULL DEFAULT '[]'"],
      ['channels', 'max_send_backs', `INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_SEND_BACKS}`],
      ['records', 'for_writers', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [table, column, type] of columns) {
      if (!has(table, column)) this.#db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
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
      if (removed) {
        // A writer that is gone belongs to no channel; what it wrote and did stays on the record.
        this.#db.query('DELETE FROM members WHERE writer = ?').run(name);
        this.#record('writer.removed', BOARD_ACTOR, null, null, `${name} can no longer write`);
      }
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
    return this.#db.query<ChannelRow, []>('SELECT * FROM channels ORDER BY name').all().map(toChannel);
  }

  listMembers(channel: string): Member[] {
    this.#channel(channel);
    return this.#db
      .query<MemberRow, [string]>('SELECT * FROM members WHERE channel = ? ORDER BY writer')
      .all(channel)
      .map(toMember);
  }

  /** The channels a writer belongs to. */
  channelsOf(writer: string): Member[] {
    return this.#db
      .query<MemberRow, [string]>('SELECT * FROM members WHERE writer = ? ORDER BY channel')
      .all(writer)
      .map(toMember);
  }

  /**
   * Threads, oldest first. `takeableBy` keeps only the tasks that writer may take now: ready, in a channel it belongs
   * to, at a stage its roles open, and not assigned to someone else.
   */
  listThreads(
    filter: { channel?: string; state?: TaskState | 'ready' | 'waiting'; takeableBy?: Writer } = {},
  ): ThreadView[] {
    this.#sweep();
    return this.#db
      .query<ThreadRow, []>('SELECT * FROM threads ORDER BY created_at, rowid')
      .all()
      .map((row) => this.#view(row))
      .filter((thread) => {
        if (filter.channel && thread.channel !== filter.channel) return false;
        if (filter.takeableBy && !(thread.ready && this.#whyNot(thread, filter.takeableBy) === undefined)) return false;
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

  /**
   * Sets the stages a task posted in a channel goes through, and how often it may be sent back. Only an owner may: a
   * channel's rules are the person's, not an agent's. Tasks already posted keep the stages they were posted with.
   */
  setStages(channel: string, stages: Stage[], maxSendBacks: number | undefined, actor: Writer): Channel {
    this.#ownerOnly(actor, "set a channel's stages");
    const clean = checkStages(stages);
    const max = maxSendBacks ?? DEFAULT_MAX_SEND_BACKS;
    if (!Number.isInteger(max) || max < 0 || max > 100) {
      throw new BoardError('invalid', 'maxSendBacks is a whole number from 0 to 100.');
    }
    return this.#tx(() => {
      this.#ensureChannel(channel, undefined, actor.name);
      this.#db
        .query('UPDATE channels SET stages = ?, max_send_backs = ? WHERE name = ?')
        .run(JSON.stringify(clean), max, channel);
      const steps = clean.length > 0 ? clean.map((stage) => stage.name).join(' → ') : 'one step';
      this.#record('channel.updated', actor.name, channel, null, `${actor.name} set #${channel}'s stages: ${steps}`);
      return this.#channel(channel);
    });
  }

  /** Joins a channel, so its tasks can be taken and what happens in it is worth hearing. Joining gives no roles. */
  join(channel: string, actor: Writer): { member: Member; joined: boolean } {
    return this.#tx(() => {
      this.#channel(channel);
      const existing = this.#member(channel, actor.name);
      if (existing) return { member: existing, joined: false };
      this.#db
        .query('INSERT INTO members (channel, writer, roles, joined_at) VALUES (?, ?, ?, ?)')
        .run(channel, actor.name, '[]', this.#stamp());
      this.#record('member.joined', actor.name, channel, null, `${actor.name} joined #${channel}`);
      return { member: this.#member(channel, actor.name) as Member, joined: true };
    });
  }

  /** An owner makes a writer a member of a channel with these roles (replacing the ones it had). */
  setMember(channel: string, writer: string, roles: string[], actor: Writer): Member {
    this.#ownerOnly(actor, 'give roles');
    const clean = [...new Set(roles.map((role) => role.trim()))];
    for (const role of clean) {
      if (!NAME.test(role)) throw new BoardError('invalid', `"${role}" is not a role name: one lowercase word.`);
    }
    return this.#tx(() => {
      this.#channel(channel);
      if (!this.listWriters().some((known) => known.name === writer)) {
        throw new BoardError('not_found', `There is no writer named ${writer}.`);
      }
      const existing = this.#member(channel, writer);
      if (existing) {
        this.#db
          .query('UPDATE members SET roles = ? WHERE channel = ? AND writer = ?')
          .run(JSON.stringify(clean), channel, writer);
      } else {
        this.#db
          .query('INSERT INTO members (channel, writer, roles, joined_at) VALUES (?, ?, ?, ?)')
          .run(channel, writer, JSON.stringify(clean), this.#stamp());
      }
      const as = clean.length > 0 ? `as ${clean.join(', ')}` : 'with no roles';
      this.#record(
        'member.changed',
        actor.name,
        channel,
        null,
        `${actor.name} made ${writer} a member of #${channel} ${as}`,
        [writer],
      );
      return this.#member(channel, writer) as Member;
    });
  }

  /** Leaves a channel; an owner may also remove another member. Tasks already held stay with their holder. */
  leave(channel: string, writer: string, actor: Writer): boolean {
    if (writer !== actor.name) this.#ownerOnly(actor, 'remove another member');
    return this.#tx(() => {
      this.#channel(channel);
      const removed =
        this.#db.query('DELETE FROM members WHERE channel = ? AND writer = ?').run(channel, writer).changes > 0;
      if (removed) {
        const summary =
          writer === actor.name ? `${writer} left #${channel}` : `${actor.name} removed ${writer} from #${channel}`;
        this.#record('member.left', actor.name, channel, null, summary, [writer]);
      }
      return removed;
    });
  }

  createThread(
    input: { channel: string; title: string; body?: string; task?: boolean; dependsOn?: string[]; assignee?: string },
    actor: Writer,
  ): ThreadView {
    const title = input.title.trim();
    if (!title) throw new BoardError('invalid', 'A thread needs a title.');
    const isTask = input.task ?? true;
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    if (!isTask && dependsOn.length > 0) throw new BoardError('invalid', 'Only a task can depend on other tasks.');
    const assignee = input.assignee?.trim() || null;
    if (!isTask && assignee) throw new BoardError('invalid', 'Only a task can be assigned.');
    return this.#tx(() => {
      this.#ensureChannel(input.channel, undefined, actor.name);
      for (const dependency of dependsOn) {
        if (!this.#row(dependency).is_task) throw new BoardError('invalid', `${dependency} is not a task.`);
      }
      if (assignee && !this.listWriters().some((known) => known.name === assignee)) {
        throw new BoardError('not_found', `There is no writer named ${assignee}.`);
      }
      const channel = this.#channel(input.channel);
      const stages = isTask ? channel.stages : [];
      const at = this.#stamp();
      const threadId = id('t');
      this.#db
        .query(
          `INSERT INTO threads (id, channel, title, body, created_by, created_at, updated_at, is_task, state, depends_on,
             assignee, stage, stages, max_send_backs)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          assignee,
          stages[0]?.name ?? null,
          JSON.stringify(stages),
          channel.maxSendBacks,
        );
      const row = this.#row(threadId);
      this.#record('thread.created', actor.name, input.channel, threadId, `${actor.name} posted ${quote(title)}`, [
        ...this.#takers(row),
        ...this.#mentions(`${title} ${input.body ?? ''}`),
      ]);
      return this.#view(row);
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

  /**
   * Takes the oldest ready task the writer may take (in a channel, if given), or the one named. Undefined when there is
   * none. A writer takes only tasks in channels it joined, at a stage its roles open, and not assigned to someone else.
   */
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
        const why = this.#whyNot(view, actor);
        if (why) throw new BoardError('forbidden', `${actor.name} may not take ${row.id}: ${why}.`);
      } else {
        row = this.#db
          .query<ThreadRow, []>("SELECT * FROM threads WHERE is_task = 1 AND state = 'open' ORDER BY created_at, rowid")
          .all()
          .find((candidate) => {
            if (filter.channel && candidate.channel !== filter.channel) return false;
            const view = this.#view(candidate);
            return view.ready && this.#whyNot(view, actor) === undefined;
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

  /**
   * Finishes the task, or its stage. A stage that asks for evidence is not finished without it. When another stage
   * follows, the task goes back to the pool at that stage, for whoever its role opens it to.
   */
  complete(
    threadId: string,
    actor: Writer,
    outcome: string | undefined,
    evidence: Record<string, string> = {},
  ): ThreadView {
    return this.#holding(threadId, actor, (row) => {
      const stages = stagesOf(row);
      const stage = stages.find((candidate) => candidate.name === row.stage);
      const handed = Object.fromEntries(
        Object.entries(evidence)
          .map(([key, value]) => [key.trim(), value.trim()] as const)
          .filter(([key, value]) => key && value),
      );
      const missing = (stage?.evidence ?? []).filter((key) => !handed[key]);
      if (missing.length > 0) {
        throw new BoardError('invalid', `Finishing the ${stage?.name} stage needs evidence: ${missing.join(', ')}.`);
      }
      const said = [outcome?.trim(), ...Object.entries(handed).map(([key, value]) => `${key}: ${value}`)]
        .filter(Boolean)
        .join('\n');
      const text = said || null;
      if (!stage) {
        this.#finish(row, 'completed', text, actor.name);
        this.#record('task.completed', actor.name, row.channel, row.id, `${actor.name} finished ${quote(row.title)}`, [
          row.created_by,
          ...this.#mentions(said),
        ]);
        return;
      }
      const doneBy = JSON.parse(row.done_by) as Record<string, string[]>;
      doneBy[stage.name] = [...new Set([...(doneBy[stage.name] ?? []), actor.name])];
      const kept = { ...(JSON.parse(row.evidence) as Record<string, Record<string, string>>), [stage.name]: handed };
      this.#update(row.id, { done_by: JSON.stringify(doneBy), evidence: JSON.stringify(kept) });
      const next = stages[stages.indexOf(stage) + 1];
      if (!next) {
        this.#finish(row, 'completed', text, actor.name);
        this.#record('task.completed', actor.name, row.channel, row.id, `${actor.name} finished ${quote(row.title)}`, [
          row.created_by,
          ...this.#mentions(said),
        ]);
        return;
      }
      if (text) this.#append(row, actor.name, 'outcome', text);
      this.#reopen(row, actor.name, `${stage.name} is done; ${next.name} is next`, next.name);
      this.#record(
        'task.advanced',
        actor.name,
        row.channel,
        row.id,
        `${actor.name} finished the ${stage.name} stage of ${quote(row.title)}; ${next.name} is next`,
        [row.created_by, ...this.#takers(this.#row(row.id)), ...this.#mentions(said)],
      );
    });
  }

  /**
   * Sends the task back to an earlier stage, such as a review that asks for changes. Past the channel's limit it fails
   * instead, and waits on whoever posted it to decide.
   */
  sendBack(threadId: string, actor: Writer, reason: string): ThreadView {
    const body = required(reason, 'Say what needs to change.');
    return this.#holding(threadId, actor, (row) => {
      const stage = stagesOf(row).find((candidate) => candidate.name === row.stage);
      if (!stage?.sendBackTo) {
        throw new BoardError(
          'invalid',
          `${row.id} ${stage ? `is at ${stage.name}, which` : 'has no stages and'} sends nothing back; use task_fail.`,
        );
      }
      const sendBacks = row.send_backs + 1;
      if (sendBacks > row.max_send_backs) {
        const why = `sent back ${sendBacks} times, more than #${row.channel} allows: ${body}`;
        this.#update(row.id, { send_backs: sendBacks });
        this.#finish(row, 'failed', why, actor.name);
        this.#record(
          'task.failed',
          actor.name,
          row.channel,
          row.id,
          `${quote(row.title)} needs a decision: ${clip(why)}`,
          [row.created_by, ...this.#mentions(body)],
        );
        return;
      }
      const target = stage.sendBackTo;
      this.#update(row.id, { send_backs: sendBacks });
      this.#append(row, actor.name, 'sent_back', body);
      this.#reopen(row, actor.name, `${actor.name} sent it back to ${target}`, target);
      const doneBy = (JSON.parse(row.done_by) as Record<string, string[]>)[target] ?? [];
      this.#record(
        'task.sent_back',
        actor.name,
        row.channel,
        row.id,
        `${actor.name} sent ${quote(row.title)} back to ${target}: ${clip(body)}`,
        [row.created_by, ...doneBy, ...this.#mentions(body)],
      );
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
  reopen(threadId: string, actor: Writer, note?: string, stage?: string): ThreadView {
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
      if (stage !== undefined && !task.stages.some((candidate) => candidate.name === stage)) {
        throw new BoardError('invalid', `${row.id} has no stage named ${stage}.`);
      }
      // Whoever reopens it has decided, so the send-backs count again from none.
      this.#update(row.id, { send_backs: 0 });
      this.#reopen(row, actor.name, note?.trim() || `${actor.name} reopened it`, stage);
      const at = stage ? ` at ${stage}` : '';
      this.#record(
        'task.reopened',
        actor.name,
        row.channel,
        row.id,
        `${actor.name} reopened ${quote(row.title)}${at}`,
        [...this.#takers(this.#row(row.id)), ...this.#mentions(note ?? '')],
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
    const row = this.#db.query<ChannelRow, [string]>('SELECT * FROM channels WHERE name = ?').get(name);
    if (!row) throw new BoardError('not_found', `There is no channel #${name}.`);
    return toChannel(row);
  }

  #member(channel: string, writer: string): Member | undefined {
    const row = this.#db
      .query<MemberRow, [string, string]>('SELECT * FROM members WHERE channel = ? AND writer = ?')
      .get(channel, writer);
    return row ? toMember(row) : undefined;
  }

  #ownerOnly(actor: Writer, what: string): void {
    if (!actor.owner) throw new BoardError('forbidden', `Only an owner may ${what}.`);
  }

  /** Why a writer may not take a task at its current stage, or undefined when it may. */
  #whyNot(thread: ThreadView, actor: Writer): string | undefined {
    const task = thread.task;
    if (!task) return 'it is a discussion';
    const member = this.#member(thread.channel, actor.name);
    if (!member) return `join #${thread.channel} first`;
    const first = task.stages.length === 0 || task.stage?.name === task.stages[0]?.name;
    if (task.assignee && first && task.assignee !== actor.name) return `it is assigned to ${task.assignee}`;
    const stage = task.stage;
    if (!stage) return undefined;
    if (stage.role && !member.roles.includes(stage.role)) {
      return `the ${stage.name} stage is for the ${stage.role} role in #${thread.channel}`;
    }
    const did = (stage.distinctFrom ?? []).find((earlier) => task.doneBy[earlier]?.includes(actor.name));
    if (did) return `${actor.name} did the ${did} stage, and ${stage.name} needs someone else`;
    return undefined;
  }

  /** Who is told a task is theirs to take: its assignee, or the members its stage's role opens it to. */
  #takers(row: ThreadRow): string[] {
    const view = this.#view(row);
    const task = view.task;
    if (!task || task.state !== 'open') return [];
    const first = task.stages.length === 0 || task.stage?.name === task.stages[0]?.name;
    if (task.assignee && first) return [task.assignee];
    const role = task.stage?.role;
    if (!role) return [];
    return this.listMembers(view.channel)
      .filter((member) => member.roles.includes(role))
      .filter((member) => this.#whyNot(view, { name: member.writer, owner: false }) === undefined)
      .map((member) => member.writer);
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
    const stages = stagesOf(row);
    const task: Task | null = row.is_task
      ? {
          state: row.state ?? 'open',
          dependsOn,
          claimedBy: row.claimed_by,
          leaseExpiresAt: row.lease_expires_at,
          question: row.question_id ? { id: row.question_id, text: row.question_text ?? '' } : null,
          outcome: row.outcome,
          assignee: row.assignee,
          stage: stages.find((stage) => stage.name === row.stage) ?? null,
          stages,
          sendBacks: row.send_backs,
          maxSendBacks: row.max_send_backs,
          doneBy: JSON.parse(row.done_by) as Record<string, string[]>,
          evidence: JSON.parse(row.evidence) as Record<string, Record<string, string>>,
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

  /** Back in the pool, at the same stage or the one named. */
  #reopen(row: ThreadRow, actor: string, note: string, stage?: string): void {
    this.#update(row.id, {
      ...(stage === undefined ? {} : { stage }),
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

/** One phrase for where a thread stands, e.g. "held by codex" or "ready for review". */
export function describe(thread: ThreadView): string {
  const task = thread.task;
  if (!task) return 'a discussion';
  const at = task.stage ? ` (${task.stage.name})` : '';
  if (task.state === 'claimed') {
    return task.question ? `held by ${task.claimedBy}${at}, waiting for an answer` : `held by ${task.claimedBy}${at}`;
  }
  if (task.state === 'open') return thread.ready ? `ready${at}` : `waiting on ${thread.blockedBy.join(', ')}`;
  return task.state;
}

function stagesOf(row: ThreadRow): Stage[] {
  return JSON.parse(row.stages) as Stage[];
}

/** Checks a channel's stages and returns them without empty parts. */
function checkStages(stages: Stage[]): Stage[] {
  if (stages.length > MAX_STAGES) throw new BoardError('invalid', `A channel has at most ${MAX_STAGES} stages.`);
  const seen: string[] = [];
  return stages.map((stage) => {
    const name = stage.name.trim();
    if (!NAME.test(name)) throw new BoardError('invalid', `"${name}" is not a stage name: one lowercase word.`);
    if (seen.includes(name)) throw new BoardError('invalid', `There are two stages named ${name}.`);
    const role = stage.role?.trim() || undefined;
    if (role && !NAME.test(role)) throw new BoardError('invalid', `"${role}" is not a role name: one lowercase word.`);
    const evidence = [...new Set((stage.evidence ?? []).map((key) => key.trim()))];
    for (const key of evidence) {
      if (!NAME.test(key)) throw new BoardError('invalid', `"${key}" is not an evidence name: one lowercase word.`);
    }
    const distinctFrom = [...new Set(stage.distinctFrom ?? [])];
    for (const earlier of distinctFrom) {
      if (!seen.includes(earlier))
        throw new BoardError('invalid', `${name} can only differ from an earlier stage, not ${earlier}.`);
    }
    const sendBackTo = stage.sendBackTo?.trim() || undefined;
    if (sendBackTo && !seen.includes(sendBackTo)) {
      throw new BoardError('invalid', `${name} can only send back to an earlier stage, not ${sendBackTo}.`);
    }
    seen.push(name);
    return {
      name,
      ...(role ? { role } : {}),
      ...(distinctFrom.length > 0 ? { distinctFrom } : {}),
      ...(evidence.length > 0 ? { evidence } : {}),
      ...(sendBackTo ? { sendBackTo } : {}),
    };
  });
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
