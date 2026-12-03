import { describe, expect, test } from 'bun:test';

import { Board, BoardError, mcpStatus, type Writer } from '../src/board.ts';

const jarvis: Writer = { name: 'jarvis', owner: true };
const codex: Writer = { name: 'codex', owner: false };
const claude: Writer = { name: 'claude', owner: false };

function setup() {
  let now = new Date('2026-12-03T00:00:00.000Z');
  const board = new Board({ file: ':memory:', now: () => now });
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return { board, advance };
}

function code(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof BoardError) return error.code;
    throw error;
  }
  return undefined;
}

describe('channels and threads', () => {
  test('posting a thread opens its channel', () => {
    const { board } = setup();
    board.createThread({ channel: 'jarvish', title: 'Fix the notch' }, jarvis);
    expect(board.listChannels().map((channel) => channel.name)).toEqual(['jarvish']);
    expect(board.listThreads({ channel: 'jarvish' })).toHaveLength(1);
  });

  test('a channel can be opened on its own, once', () => {
    const { board } = setup();
    expect(board.createChannel('ideas', 'Things to try', jarvis).created).toBe(true);
    expect(board.createChannel('ideas', undefined, codex).created).toBe(false);
    expect(board.listChannels()[0]?.description).toBe('Things to try');
  });

  test('refuses channel names that are not one lowercase word', () => {
    const { board } = setup();
    expect(code(() => board.createThread({ channel: 'Jarvish', title: 'x' }, jarvis))).toBe('invalid');
    expect(code(() => board.createThread({ channel: 'jarvish/ui', title: 'x' }, jarvis))).toBe('invalid');
  });

  test('a discussion has no task and cannot be claimed', () => {
    const { board } = setup();
    const thread = board.createThread({ channel: 'ideas', title: 'Talk it over', task: false }, jarvis);
    expect(thread.task).toBeNull();
    expect(board.claim({}, codex)).toBeUndefined();
    expect(code(() => board.claim({ threadId: thread.id }, codex))).toBe('invalid');
  });
});

describe('the task life', () => {
  test('claim, progress, ask, answer and complete', () => {
    const { board } = setup();
    const posted = board.createThread({ channel: 'jarvish', title: 'Add a mute button' }, jarvis);
    expect(posted.ready).toBe(true);

    const taken = board.claim({ channel: 'jarvish' }, codex);
    expect(taken?.id).toBe(posted.id);
    expect(taken && mcpStatus(taken)).toBe('working');

    board.progress(posted.id, codex, 'Button drawn');
    const asking = board.ask(posted.id, codex, 'Left or right?');
    expect(mcpStatus(asking)).toBe('input_required');
    expect(board.listThreads({ state: 'waiting' }).map((thread) => thread.id)).toEqual([posted.id]);

    const questionId = asking.task?.question?.id;
    board.answer(posted.id, jarvis, 'Right', questionId);
    const done = board.complete(posted.id, codex, 'Merged');
    expect(done.task?.state).toBe('completed');
    expect(done.task?.outcome).toBe('Merged');
    expect(board.getMessages(posted.id).map((message) => message.kind)).toEqual([
      'progress',
      'question',
      'answer',
      'outcome',
    ]);
  });

  test('only the holder moves a task forward', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    expect(code(() => board.progress(id, codex, 'hi'))).toBe('forbidden');
    board.claim({ threadId: id }, codex);
    expect(code(() => board.complete(id, claude, undefined))).toBe('forbidden');
    expect(code(() => board.claim({ threadId: id }, claude))).toBe('conflict');
  });

  test('only the poster or an owner answers, cancels and reopens', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, claude);
    board.claim({ threadId: id }, codex);
    board.ask(id, codex, 'Which?');
    expect(code(() => board.answer(id, codex, 'Mine'))).toBe('forbidden');
    board.answer(id, claude, 'This one');
    board.ask(id, codex, 'And now?');
    board.answer(id, jarvis, 'That one');
    expect(code(() => board.cancel(id, codex))).toBe('forbidden');
    expect(board.cancel(id, claude).task?.state).toBe('cancelled');
    expect(board.reopen(id, jarvis).task?.state).toBe('open');
  });

  test('an answer to an older question is refused', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    const first = board.ask(id, codex, 'First?').task?.question?.id;
    board.answer(id, jarvis, 'Yes', first);
    board.ask(id, codex, 'Second?');
    expect(code(() => board.answer(id, jarvis, 'Yes', first))).toBe('conflict');
  });

  test('a failed task stays failed until someone reopens it', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    expect(code(() => board.fail(id, codex, '  '))).toBe('invalid');
    expect(board.fail(id, codex, 'Tests do not pass').task?.state).toBe('failed');
    expect(board.claim({}, claude)).toBeUndefined();
    board.reopen(id, jarvis, 'Try again with the new fixture');
    expect(board.claim({}, claude)?.id).toBe(id);
  });

  test('a task waits on the tasks it depends on', () => {
    const { board } = setup();
    const first = board.createThread({ channel: 'jarvish', title: 'First' }, jarvis);
    const second = board.createThread({ channel: 'jarvish', title: 'Second', dependsOn: [first.id] }, jarvis);
    expect(board.getThread(second.id).blockedBy).toEqual([first.id]);
    expect(code(() => board.claim({ threadId: second.id }, codex))).toBe('conflict');
    board.claim({ threadId: first.id }, codex);
    expect(board.claim({}, claude)).toBeUndefined();
    board.complete(first.id, codex, undefined);
    expect(board.claim({}, claude)?.id).toBe(second.id);
  });

  test('claiming again keeps the task with its holder', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    expect(board.claim({ threadId: id }, codex)?.task?.claimedBy).toBe('codex');
  });
});

describe('leases', () => {
  test('a lease that runs out puts the task back, on the record', () => {
    const { board, advance } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    advance(59_000);
    expect(board.getThread(id).task?.state).toBe('claimed');
    advance(2_000);
    expect(board.getThread(id).task?.state).toBe('open');
    expect(code(() => board.progress(id, codex, 'late'))).toBe('forbidden');
    const last = board.recordsAfter(0).at(-1);
    expect(last?.type).toBe('task.released');
    expect(last?.actor).toBe('board');
  });

  test('progress starts the lease again, at the length it was taken with', () => {
    const { board, advance } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    advance(50_000);
    board.progress(id, codex, 'Still on it');
    advance(50_000);
    expect(board.getThread(id).task?.claimedBy).toBe('codex');
    advance(20_000);
    expect(board.getThread(id).task?.state).toBe('open');
  });

  test('the lease stops while a question waits, and starts again with the answer', () => {
    const { board, advance } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    board.ask(id, codex, 'Which one?');
    advance(60 * 60_000);
    expect(board.getThread(id).task?.claimedBy).toBe('codex');
    board.progress(id, codex, 'Waiting on the answer');
    expect(board.getThread(id).task?.leaseExpiresAt).toBeNull();
    board.answer(id, jarvis, 'The blue one');
    advance(50_000);
    expect(board.getThread(id).task?.claimedBy).toBe('codex');
    advance(20_000);
    expect(board.getThread(id).task?.state).toBe('open');
  });

  test('only the holder gives it back', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, claude);
    board.claim({ threadId: id }, codex);
    expect(code(() => board.release(id, claude, 'Taking it back'))).toBe('forbidden');
    expect(code(() => board.release(id, jarvis, 'Taking it back'))).toBe('forbidden');
    expect(board.release(id, codex, 'Not mine to do').task?.state).toBe('open');
  });
});

describe('the record', () => {
  test('every change is on it, in order, and it reads on from a cursor', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    const cursor = board.cursor;
    board.claim({ threadId: id }, codex);
    board.complete(id, codex, 'Done');
    expect(board.recordsAfter(0).map((record) => record.type)).toEqual([
      'channel.created',
      'thread.created',
      'task.claimed',
      'task.completed',
    ]);
    expect(board.recordsAfter(cursor).map((record) => record.type)).toEqual(['task.claimed', 'task.completed']);
  });

  test('a change that fails leaves nothing on the record', () => {
    const { board } = setup();
    const before = board.cursor;
    expect(code(() => board.createThread({ channel: 'jarvish', title: 'x', dependsOn: ['t_missing'] }, jarvis))).toBe(
      'not_found',
    );
    expect(board.cursor).toBe(before);
    expect(board.listChannels()).toEqual([]);
  });
});

describe('writers', () => {
  test('a token names its writer, and only its hash is kept', () => {
    const { board } = setup();
    const { token, writer } = board.addWriter('codex');
    expect(writer).toEqual({ name: 'codex', owner: false });
    expect(board.writerFor(token)).toEqual(writer);
    expect(board.writerFor(`${token}x`)).toBeUndefined();
    expect(board.writerFor('')).toBeUndefined();
    expect(code(() => board.addWriter('codex'))).toBe('conflict');
    expect(code(() => board.addWriter('board'))).toBe('invalid');
    expect(board.removeWriter('codex')).toBe(true);
    expect(board.writerFor(token)).toBeUndefined();
  });

  test('adding and removing a writer is on the record, without its token', () => {
    const { board } = setup();
    const { token } = board.addWriter('codex', true);
    board.removeWriter('codex');
    const records = board.recordsAfter(0);
    expect(records.map((record) => record.type)).toEqual(['writer.added', 'writer.removed']);
    expect(records[0]?.channel).toBeNull();
    expect(JSON.stringify(records)).not.toContain(token);
  });
});

describe('pings', () => {
  test('a quiet holder is pinged once, when the last fifth of the lease is left', () => {
    const { board, advance } = setup();
    board.addWriter('codex');
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    advance(47_000);
    board.tick();
    expect(board.recordsAfter(0, 100, { types: ['task.ping'] })).toHaveLength(0);
    advance(2_000);
    board.tick();
    board.tick();
    const pings = board.recordsAfter(0, 100, { types: ['task.ping'] });
    expect(pings).toHaveLength(1);
    expect(pings[0]?.for).toEqual(['codex']);
    expect(pings[0]?.actor).toBe('board');
  });

  test('progress answers the ping, and the next quiet stretch gets another', () => {
    const { board, advance } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    advance(50_000);
    board.tick();
    board.progress(id, codex, 'Still here');
    advance(50_000);
    board.tick();
    expect(board.recordsAfter(0, 100, { types: ['task.ping'] })).toHaveLength(2);
    expect(board.getThread(id).task?.claimedBy).toBe('codex');
  });

  test('no ping while a question waits', () => {
    const { board, advance } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    board.ask(id, codex, 'Which?');
    advance(10 * 60_000);
    board.tick();
    expect(board.recordsAfter(0, 100, { types: ['task.ping'] })).toHaveLength(0);
  });
});

describe('what is for whom', () => {
  test('questions go to the poster, answers to the holder, the end back to the poster', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    board.ask(id, codex, 'Which?');
    board.answer(id, jarvis, 'This');
    board.complete(id, codex, 'Done');
    const forOf = (type: string) => board.recordsAfter(0).find((record) => record.type === type)?.for;
    expect(forOf('task.question')).toEqual(['jarvis']);
    expect(forOf('task.answered')).toEqual(['codex']);
    expect(forOf('task.completed')).toEqual(['jarvis']);
    expect(forOf('task.claimed')).toEqual([]);
  });

  test('an @mention reaches a known writer, not an unknown name or the writer themself', () => {
    const { board } = setup();
    board.addWriter('codex');
    board.addWriter('claude');
    const { id } = board.createThread({ channel: 'ideas', title: 'Talk', task: false }, jarvis);
    board.post(id, '@codex, what do you think? cc @claude. Not @nobody, and email@codex.dev is not one.', claude);
    const posted = board.recordsAfter(0, 100, { types: ['message.posted'] })[0];
    expect(posted?.for).toEqual(['codex']);
    expect(board.recordsAfter(0, 100, { for: 'codex' }).map((record) => record.type)).toEqual(['message.posted']);
  });

  test('a lease that runs out tells the holder and the poster', () => {
    const { board, advance } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    advance(61_000);
    board.tick();
    const released = board.recordsAfter(0, 100, { types: ['task.released'] })[0];
    expect(released?.for.toSorted()).toEqual(['codex', 'jarvis']);
  });

  test('the record reads by channel and thread, and the newest few come oldest first', () => {
    const { board } = setup();
    const first = board.createThread({ channel: 'jarvish', title: 'One' }, jarvis);
    board.createThread({ channel: 'seahorse', title: 'Two' }, jarvis);
    board.post(first.id, 'note', jarvis);
    expect(board.recordsAfter(0, 100, { channel: 'seahorse' }).map((record) => record.type)).toEqual([
      'channel.created',
      'thread.created',
    ]);
    expect(board.recordsAfter(0, 100, { threadId: first.id })).toHaveLength(2);
    expect(board.latestRecords(2).map((record) => record.type)).toEqual(['thread.created', 'message.posted']);
  });
});
