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

/** Posts a thread and has codex and claude join its channel, as agents do before they take work. */
function post(board: Board, input: Parameters<Board['createThread']>[0], actor: Writer) {
  const thread = board.createThread(input, actor);
  board.join(input.channel, codex);
  board.join(input.channel, claude);
  return thread;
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
    post(board, { channel: 'jarvish', title: 'Fix the notch' }, jarvis);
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
    const posted = post(board, { channel: 'jarvish', title: 'Add a mute button' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
    expect(code(() => board.progress(id, codex, 'hi'))).toBe('forbidden');
    board.claim({ threadId: id }, codex);
    expect(code(() => board.complete(id, claude, undefined))).toBe('forbidden');
    expect(code(() => board.claim({ threadId: id }, claude))).toBe('conflict');
  });

  test('only the poster or an owner answers, cancels and reopens', () => {
    const { board } = setup();
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, claude);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    const first = board.ask(id, codex, 'First?').task?.question?.id;
    board.answer(id, jarvis, 'Yes', first);
    board.ask(id, codex, 'Second?');
    expect(code(() => board.answer(id, jarvis, 'Yes', first))).toBe('conflict');
  });

  test('a failed task stays failed until someone reopens it', () => {
    const { board } = setup();
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    expect(code(() => board.fail(id, codex, '  '))).toBe('invalid');
    expect(board.fail(id, codex, 'Tests do not pass').task?.state).toBe('failed');
    expect(board.claim({}, claude)).toBeUndefined();
    board.reopen(id, jarvis, 'Try again with the new fixture');
    expect(board.claim({}, claude)?.id).toBe(id);
  });

  test('a task waits on the tasks it depends on', () => {
    const { board } = setup();
    const first = post(board, { channel: 'jarvish', title: 'First' }, jarvis);
    const second = post(board, { channel: 'jarvish', title: 'Second', dependsOn: [first.id] }, jarvis);
    expect(board.getThread(second.id).blockedBy).toEqual([first.id]);
    expect(code(() => board.claim({ threadId: second.id }, codex))).toBe('conflict');
    board.claim({ threadId: first.id }, codex);
    expect(board.claim({}, claude)).toBeUndefined();
    board.complete(first.id, codex, undefined);
    expect(board.claim({}, claude)?.id).toBe(second.id);
  });

  test('claiming again keeps the task with its holder', () => {
    const { board } = setup();
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    expect(board.claim({ threadId: id }, codex)?.task?.claimedBy).toBe('codex');
  });
});

describe('leases', () => {
  test('a lease that runs out puts the task back, on the record', () => {
    const { board, advance } = setup();
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, claude);
    board.claim({ threadId: id }, codex);
    expect(code(() => board.release(id, claude, 'Taking it back'))).toBe('forbidden');
    expect(code(() => board.release(id, jarvis, 'Taking it back'))).toBe('forbidden');
    expect(board.release(id, codex, 'Not mine to do').task?.state).toBe('open');
  });
});

describe('the record', () => {
  test('every change is on it, in order, and it reads on from a cursor', () => {
    const { board } = setup();
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
    const cursor = board.cursor;
    board.claim({ threadId: id }, codex);
    board.complete(id, codex, 'Done');
    expect(board.recordsAfter(0).map((record) => record.type)).toEqual([
      'channel.created',
      'thread.created',
      'member.joined',
      'member.joined',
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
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
    const { id } = post(board, { channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex, 60_000);
    advance(61_000);
    board.tick();
    const released = board.recordsAfter(0, 100, { types: ['task.released'] })[0];
    expect(released?.for.toSorted()).toEqual(['codex', 'jarvis']);
  });

  test('the record reads by channel and thread, and the newest few come oldest first', () => {
    const { board } = setup();
    const first = post(board, { channel: 'jarvish', title: 'One' }, jarvis);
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

describe('channel members', () => {
  test('only members take a channel’s tasks', () => {
    const { board } = setup();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    expect(board.claim({}, codex)).toBeUndefined();
    expect(code(() => board.claim({ threadId: id }, codex))).toBe('forbidden');
    expect(board.join('jarvish', codex).joined).toBe(true);
    expect(board.join('jarvish', codex).joined).toBe(false);
    expect(board.claim({}, codex)?.id).toBe(id);
  });

  test('a task is taken only from the channels a writer joined', () => {
    const { board } = setup();
    board.createThread({ channel: 'seahorse', title: 'Elsewhere' }, jarvis);
    const mine = board.createThread({ channel: 'jarvish', title: 'Here' }, jarvis);
    board.join('jarvish', codex);
    expect(board.claim({}, codex)?.id).toBe(mine.id);
  });

  test('joining needs a channel that exists, and gives no roles', () => {
    const { board } = setup();
    expect(code(() => board.join('nowhere', codex))).toBe('not_found');
    board.createChannel('jarvish', undefined, jarvis);
    expect(board.join('jarvish', codex).member.roles).toEqual([]);
  });

  test('only an owner gives roles or removes someone else', () => {
    const { board } = setup();
    board.addWriter('codex');
    board.createChannel('jarvish', undefined, jarvis);
    expect(code(() => board.setMember('jarvish', 'codex', ['reviewer'], codex))).toBe('forbidden');
    expect(code(() => board.setMember('jarvish', 'nobody', ['reviewer'], jarvis))).toBe('not_found');
    expect(code(() => board.setMember('jarvish', 'codex', ['Reviewer'], jarvis))).toBe('invalid');
    expect(board.setMember('jarvish', 'codex', ['reviewer'], jarvis).roles).toEqual(['reviewer']);
    expect(code(() => board.leave('jarvish', 'codex', claude))).toBe('forbidden');
    expect(board.leave('jarvish', 'codex', codex)).toBe(true);
    expect(board.listMembers('jarvish')).toEqual([]);
    const changed = board.recordsAfter(0, 100, { types: ['member.changed'] })[0];
    expect(changed?.for).toEqual(['codex']);
  });

  test('a removed writer belongs to no channel', () => {
    const { board } = setup();
    board.addWriter('codex');
    board.createChannel('jarvish', undefined, jarvis);
    board.join('jarvish', codex);
    board.removeWriter('codex');
    expect(board.listMembers('jarvish')).toEqual([]);
  });
});

describe('assignees', () => {
  test('an assigned task is taken only by its assignee, who hears of it', () => {
    const { board } = setup();
    board.addWriter('codex');
    const { id } = post(board, { channel: 'jarvish', title: 'For codex', assignee: 'codex' }, jarvis);
    expect(board.claim({}, claude)).toBeUndefined();
    expect(code(() => board.claim({ threadId: id }, claude))).toBe('forbidden');
    expect(board.listThreads({ takeableBy: claude })).toEqual([]);
    expect(board.listThreads({ takeableBy: codex }).map((thread) => thread.id)).toEqual([id]);
    expect(board.claim({}, codex)?.id).toBe(id);
    expect(board.recordsAfter(0, 100, { types: ['thread.created'] })[0]?.for).toEqual(['codex']);
  });

  test('an assignee must be a writer the board knows', () => {
    const { board } = setup();
    expect(code(() => board.createThread({ channel: 'jarvish', title: 'x', assignee: 'nobody' }, jarvis))).toBe(
      'not_found',
    );
  });
});

describe('stages', () => {
  /** #jarvish: implement (needs a PR), then review by a reviewer who did not implement, which can send it back. */
  function staged(maxSendBacks?: number) {
    const context = setup();
    const { board } = context;
    for (const name of ['codex', 'claude', 'gemini']) board.addWriter(name);
    board.setStages(
      'jarvish',
      [
        { name: 'implement', evidence: ['pr'] },
        { name: 'review', role: 'reviewer', distinctFrom: ['implement'], sendBackTo: 'implement' },
      ],
      maxSendBacks,
      jarvis,
    );
    board.join('jarvish', codex);
    board.setMember('jarvish', 'claude', ['reviewer'], jarvis);
    board.setMember('jarvish', 'gemini', ['reviewer'], jarvis);
    const gemini: Writer = { name: 'gemini', owner: false };
    return { ...context, gemini };
  }

  test('a task goes through its channel’s stages, each finished with what it asks for', () => {
    const { board } = staged();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Add a mute button' }, jarvis);
    expect(board.getThread(id).task?.stage?.name).toBe('implement');
    board.claim({ threadId: id }, codex);
    expect(code(() => board.complete(id, codex, 'Done'))).toBe('invalid');
    const reviewing = board.complete(id, codex, 'Done', { pr: 'https://example.test/pr/1' });
    expect(reviewing.task?.state).toBe('open');
    expect(reviewing.task?.stage?.name).toBe('review');
    expect(reviewing.task?.doneBy).toEqual({ implement: ['codex'] });
    expect(reviewing.task?.evidence).toEqual({ implement: { pr: 'https://example.test/pr/1' } });

    const advanced = board.recordsAfter(0, 100, { types: ['task.advanced'] })[0];
    expect(advanced?.for.toSorted()).toEqual(['claude', 'gemini', 'jarvis']);

    board.claim({ threadId: id }, claude);
    const done = board.complete(id, claude, 'Looks right');
    expect(done.task?.state).toBe('completed');
    expect(board.recordsAfter(0, 100, { types: ['task.completed'] })[0]?.for).toEqual(['jarvis']);
  });

  test('a stage opens only to its role, and not to whoever did an earlier one', () => {
    const { board } = staged();
    board.setMember('jarvish', 'codex', ['reviewer'], jarvis);
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    board.complete(id, codex, undefined, { pr: '#1' });
    expect(code(() => board.claim({ threadId: id }, codex))).toBe('forbidden');
    board.leave('jarvish', 'claude', jarvis);
    board.join('jarvish', claude);
    expect(board.claim({}, claude)).toBeUndefined();
    expect(board.claim({}, codex)).toBeUndefined();
    expect(board.listThreads({ takeableBy: codex })).toEqual([]);
  });

  test('a review sends it back with the reason, to whoever implemented it', () => {
    const { board } = staged();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    expect(code(() => board.sendBack(id, codex, 'nothing to send back to'))).toBe('invalid');
    board.complete(id, codex, undefined, { pr: '#1' });
    board.claim({ threadId: id }, claude);
    const back = board.sendBack(id, claude, 'Name the button');
    expect(back.task?.stage?.name).toBe('implement');
    expect(back.task?.state).toBe('open');
    expect(back.task?.sendBacks).toBe(1);
    expect(board.recordsAfter(0, 100, { types: ['task.sent_back'] })[0]?.for.toSorted()).toEqual(['codex', 'jarvis']);
    expect(board.getMessages(id).map((message) => message.kind)).toContain('sent_back');
  });

  test('past the limit, a send-back fails the task for its poster to decide', () => {
    const { board, gemini } = staged(1);
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    const round = (reviewer: Writer) => {
      board.claim({ threadId: id }, codex);
      board.complete(id, codex, undefined, { pr: '#1' });
      board.claim({ threadId: id }, reviewer);
      return board.sendBack(id, reviewer, 'Still not right');
    };
    expect(round(claude).task?.state).toBe('open');
    const failed = round(gemini);
    expect(failed.task?.state).toBe('failed');
    expect(failed.task?.outcome).toContain('sent back 2 times');
    expect(board.recordsAfter(0, 100, { types: ['task.failed'] })[0]?.for).toEqual(['jarvis']);

    expect(code(() => board.reopen(id, jarvis, undefined, 'nowhere'))).toBe('invalid');
    const again = board.reopen(id, jarvis, 'Split it in two', 'implement');
    expect(again.task?.stage?.name).toBe('implement');
    expect(again.task?.sendBacks).toBe(0);
  });

  test('a task keeps the stages it was posted with', () => {
    const { board } = staged();
    const before = board.createThread({ channel: 'jarvish', title: 'Before' }, jarvis);
    board.setStages('jarvish', [], undefined, jarvis);
    const after = board.createThread({ channel: 'jarvish', title: 'After' }, jarvis);
    expect(board.getThread(before.id).task?.stages.map((stage) => stage.name)).toEqual(['implement', 'review']);
    expect(board.getThread(after.id).task?.stage).toBeNull();
  });

  test('only an owner sets stages, and they must make sense', () => {
    const { board } = setup();
    expect(code(() => board.setStages('jarvish', [{ name: 'do' }], undefined, codex))).toBe('forbidden');
    const bad = (stages: Parameters<Board['setStages']>[1]) =>
      code(() => board.setStages('jarvish', stages, undefined, jarvis));
    expect(bad([{ name: 'Do' }])).toBe('invalid');
    expect(bad([{ name: 'do' }, { name: 'do' }])).toBe('invalid');
    expect(bad([{ name: 'review', sendBackTo: 'implement' }, { name: 'implement' }])).toBe('invalid');
    expect(bad([{ name: 'review', distinctFrom: ['review'] }])).toBe('invalid');
    expect(code(() => board.setStages('jarvish', [{ name: 'do' }], -1, jarvis))).toBe('invalid');
    expect(board.setStages('jarvish', [{ name: 'do', role: ' ', evidence: [] }], 2, jarvis).stages).toEqual([
      { name: 'do' },
    ]);
  });

  test('a lease that runs out keeps the stage', () => {
    const { board, advance } = staged();
    const { id } = board.createThread({ channel: 'jarvish', title: 'Task' }, jarvis);
    board.claim({ threadId: id }, codex);
    board.complete(id, codex, undefined, { pr: '#1' });
    board.claim({ threadId: id }, claude, 60_000);
    advance(61_000);
    expect(board.getThread(id).task?.stage?.name).toBe('review');
    expect(board.getThread(id).task?.state).toBe('open');
  });
});
