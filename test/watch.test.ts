import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Board, type Writer } from '../src/board.ts';
import { watchBoard } from '../src/watch.ts';

const jarvis: Writer = { name: 'jarvis', owner: true };
const codex: Writer = { name: 'codex', owner: false };

describe('the watcher', () => {
  test('announces each resource a change touches, once per step', () => {
    let now = new Date('2026-12-03T00:00:00.000Z');
    const board = new Board({ file: ':memory:', now: () => now });
    const heard: string[] = [];
    const watch = watchBoard(board, (uri) => heard.push(uri), 60_000);
    try {
      const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
      board.join('jarvish', codex);
      board.claim({ threadId: id }, codex, 60_000);
      board.ask(id, codex, 'Which?');
      watch.step();
      expect(heard.toSorted()).toEqual(
        ['board://channel/jarvish', 'board://inbox/jarvis', 'board://record', `board://thread/${id}`].toSorted(),
      );
      heard.length = 0;
      watch.step();
      expect(heard).toEqual([]);

      board.answer(id, jarvis, 'This');
      now = new Date(now.getTime() + 50_000);
      watch.step();
      expect(heard).toContain('board://inbox/codex');
    } finally {
      watch.stop();
    }
  });

  test('hears changes another process made to the same board', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-'));
    try {
      const file = join(dir, 'board.db');
      const mine = new Board({ file });
      const theirs = new Board({ file });
      const heard: string[] = [];
      const watch = watchBoard(mine, (uri) => heard.push(uri), 60_000);
      theirs.createThread({ channel: 'seahorse', title: 'From elsewhere' }, jarvis);
      watch.step();
      watch.stop();
      expect(heard).toContain('board://channel/seahorse');
      mine.close();
      theirs.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('an older board', () => {
  test('gains the new columns and keeps what it had', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-'));
    try {
      const file = join(dir, 'board.db');
      const old = new Database(file);
      old.run(`CREATE TABLE records (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, at TEXT NOT NULL,
        actor TEXT NOT NULL, channel TEXT, thread_id TEXT, summary TEXT NOT NULL)`);
      old.run(`INSERT INTO records (type, at, actor, channel, thread_id, summary)
        VALUES ('channel.created', '2026-12-01T00:00:00.000Z', 'jarvis', 'jarvish', NULL, 'jarvis opened #jarvish')`);
      old.run(`CREATE TABLE channels (name TEXT PRIMARY KEY, description TEXT, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL)`);
      old.run(`INSERT INTO channels VALUES ('jarvish', NULL, 'jarvis', '2026-12-01T00:00:00.000Z')`);
      old.run(`CREATE TABLE threads (id TEXT PRIMARY KEY, channel TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, is_task INTEGER NOT NULL,
        state TEXT, depends_on TEXT NOT NULL DEFAULT '[]', claimed_by TEXT, lease_ms INTEGER, lease_expires_at TEXT,
        question_id TEXT, question_text TEXT, outcome TEXT)`);
      old.close();
      const board = new Board({ file });
      expect(board.recordsAfter(0)[0]?.for).toEqual([]);
      expect(board.listChannels()[0]?.stages).toEqual([]);
      const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
      board.join('jarvish', codex);
      board.claim({ threadId: id }, codex);
      expect(board.getThread(id).task?.claimedBy).toBe('codex');
      expect(board.getThread(id).task?.stage).toBeNull();
      board.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
