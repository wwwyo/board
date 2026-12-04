/**
 * What the page shows, worked out from what the board's tools return. Plain functions, so they are tested without a page.
 */
import type { BoardRecord, Message, Stage, ThreadView } from '../board.ts';

/** A thread as thread_list and thread_read return it. */
export type ShownThread = ThreadView & { standing: string };

export type Tone = 'waiting' | 'held' | 'open' | 'blocked' | 'done' | 'failed' | 'cancelled' | 'discussion';

/** A word or two for where a thread stands, and the tone the page colours it with. */
export function badge(thread: ShownThread): { label: string; tone: Tone } {
  const task = thread.task;
  if (!task) return { label: 'Discussion', tone: 'discussion' };
  if (task.question) return { label: 'Question', tone: 'waiting' };
  switch (task.state) {
    case 'claimed':
      return { label: 'Held', tone: 'held' };
    case 'open':
      return thread.ready ? { label: 'Open', tone: 'open' } : { label: 'Blocked', tone: 'blocked' };
    case 'completed':
      return { label: 'Done', tone: 'done' };
    case 'failed':
      return { label: 'Failed', tone: 'failed' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'cancelled' };
  }
}

export const FILTERS = ['all', 'waiting', 'active', 'ended'] as const;
export type Filter = (typeof FILTERS)[number];

export const FILTER_LABELS: Record<Filter, string> = {
  all: 'All',
  waiting: 'Needs attention',
  active: 'In progress',
  ended: 'Ended',
};

/** Whether a thread belongs under a filter. A discussion counts as in progress: it has no end. */
export function matches(thread: ShownThread, filter: Filter): boolean {
  const task = thread.task;
  if (filter === 'all') return true;
  if (filter === 'waiting') return Boolean(task?.question) || task?.state === 'failed';
  const ended = task !== null && ['completed', 'failed', 'cancelled'].includes(task.state);
  return filter === 'ended' ? ended : !ended;
}

/** Newest change first: what moved last is what the owner looks for. */
export function newestFirst<T extends { updatedAt: string }>(threads: T[]): T[] {
  return [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export type StageStatus = 'complete' | 'current' | 'upcoming';

/** Each stage of a task with where it stands, and who did the ones that are done. */
export function stageSteps(thread: ShownThread): { stage: Stage; status: StageStatus; by: string[] }[] {
  const task = thread.task;
  if (!task) return [];
  const current = task.stage ? task.stages.findIndex((stage) => stage.name === task.stage?.name) : -1;
  return task.stages.map((stage, index) => {
    const by = task.doneBy[stage.name] ?? [];
    let status: StageStatus;
    if (task.state === 'completed' || (current >= 0 && index < current)) status = 'complete';
    else if (index === current) status = 'current';
    else status = 'upcoming';
    return { stage, status, by };
  });
}

/** Records keep the newest in view: a new read is put on top, and a record already shown is not shown twice. */
export function mergeRecords(shown: BoardRecord[], fresh: BoardRecord[], keep = 200): BoardRecord[] {
  const seen = new Set(shown.map((record) => record.seq));
  const added = fresh.filter((record) => !seen.has(record.seq));
  return [...added, ...shown].sort((a, b) => b.seq - a.seq).slice(0, keep);
}

/** Where a thread stands, with the threads it names by id named by their titles, which the owner knows them by. */
export function readable(standing: string, threads: { id: string; title: string }[]): string {
  const titles = new Map(threads.map((thread) => [thread.id, thread.title]));
  return standing.replace(/\bt_[0-9a-z]+\b/g, (id) => {
    const title = titles.get(id);
    return title ? `“${title}”` : id;
  });
}

export const MESSAGE_LABELS: Record<Message['kind'], string> = {
  post: 'Posted',
  progress: 'Progress',
  question: 'Asked',
  answer: 'Answered',
  outcome: 'Outcome',
  sent_back: 'Sent back',
  note: 'Note',
};

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/** How long ago, in a few words, such as "4 min ago". */
export function ago(iso: string, now: Date): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (ms < minute) return 'just now';
  if (ms < hour) return `${Math.floor(ms / minute)} min ago`;
  if (ms < day) return `${Math.floor(ms / hour)} h ago`;
  return `${Math.floor(ms / day)} d ago`;
}

/** How long until, in a few words, or that it has passed. */
export function until(iso: string, now: Date): string {
  const ms = new Date(iso).getTime() - now.getTime();
  if (ms <= 0) return 'running out';
  const minutes = Math.ceil(ms / minute);
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}
