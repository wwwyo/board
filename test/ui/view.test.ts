import { describe, expect, test } from 'bun:test';

import { Board } from '../../src/board.ts';
import {
  ago,
  badge,
  matches,
  mergeRecords,
  newestFirst,
  readable,
  type ShownThread,
  stageSteps,
  until,
} from '../../src/ui/view.ts';

const owner = { name: 'jarvis', owner: true };
const agent = { name: 'codex', owner: false };

function shown(board: Board, id: string): ShownThread {
  return { ...board.getThread(id), standing: '' } as ShownThread;
}

describe('what the page shows', () => {
  test('names where a thread stands', () => {
    const board = new Board({ file: ':memory:' });
    board.addWriter('codex');
    const talk = board.createThread({ channel: 'ops', title: 'Talk', task: false }, owner);
    const first = board.createThread({ channel: 'ops', title: 'First' }, owner);
    const later = board.createThread({ channel: 'ops', title: 'Later', dependsOn: [first.id] }, owner);
    expect(badge(shown(board, talk.id))).toEqual({ label: 'Discussion', tone: 'discussion' });
    expect(badge(shown(board, first.id))).toEqual({ label: 'Open', tone: 'open' });
    expect(badge(shown(board, later.id))).toEqual({ label: 'Blocked', tone: 'blocked' });
    expect(matches(shown(board, talk.id), 'active')).toBe(true);
    expect(matches(shown(board, talk.id), 'ended')).toBe(false);
    expect(matches(shown(board, first.id), 'waiting')).toBe(false);
  });

  test('shows a question first, and where each stage stands', () => {
    const board = new Board({ file: ':memory:' });
    board.addWriter('codex');
    board.setStages('ops', [{ name: 'build' }, { name: 'review' }], undefined, owner);
    board.join('ops', agent);
    const task = board.createThread({ channel: 'ops', title: 'Ship it' }, owner);
    board.claim({ threadId: task.id }, agent);
    expect(badge(shown(board, task.id))).toEqual({ label: 'Held', tone: 'held' });
    expect(stageSteps(shown(board, task.id)).map((step) => step.status)).toEqual(['current', 'upcoming']);
    board.ask(task.id, agent, 'Which branch?');
    expect(badge(shown(board, task.id))).toEqual({ label: 'Question', tone: 'waiting' });
    expect(matches(shown(board, task.id), 'waiting')).toBe(true);
    board.answer(task.id, owner, 'main');
    board.complete(task.id, agent, undefined);
    const steps = stageSteps(shown(board, task.id));
    expect(steps.map((step) => step.status)).toEqual(['complete', 'current']);
    expect(steps[0]?.by).toEqual(['codex']);
  });

  test('puts what moved last first, and shows a record once', () => {
    const a = { updatedAt: '2026-12-01T00:00:00Z' };
    const b = { updatedAt: '2026-12-02T00:00:00Z' };
    expect(newestFirst([a, b])).toEqual([b, a]);
    const record = (seq: number) => ({ seq }) as never;
    expect(mergeRecords([record(2), record(1)], [record(3), record(2)]).map((r: { seq: number }) => r.seq)).toEqual([
      3, 2, 1,
    ]);
    expect(mergeRecords([record(2), record(1)], [record(3)], 2).map((r: { seq: number }) => r.seq)).toEqual([3, 2]);
  });

  test('says how long ago and how long left in a few words', () => {
    const now = new Date('2026-12-04T12:00:00Z');
    expect(ago('2026-12-04T11:59:30Z', now)).toBe('just now');
    expect(ago('2026-12-04T11:56:00Z', now)).toBe('4 min ago');
    expect(ago('2026-12-04T09:00:00Z', now)).toBe('3 h ago');
    expect(ago('2026-12-01T12:00:00Z', now)).toBe('3 d ago');
    expect(until('2026-12-04T11:00:00Z', now)).toBe('running out');
    expect(until('2026-12-04T12:10:00Z', now)).toBe('10 min left');
    expect(until('2026-12-04T13:59:30Z', now)).toBe('2 h 0 min left');
  });

  test('names a thread it waits on by its title', () => {
    const threads = [{ id: 't_8ecddd51e0', title: 'Rename the plugin' }];
    expect(readable('waiting on t_8ecddd51e0, t_0000000000', threads)).toBe(
      'waiting on \u201cRename the plugin\u201d, t_0000000000',
    );
  });

  test('a task without stages has no steps', () => {
    const board = new Board({ file: ':memory:' });
    const task = board.createThread({ channel: 'ops', title: 'Plain' }, owner);
    expect(stageSteps(shown(board, task.id))).toEqual([]);
  });
});
