import { Button } from '@ui-sdk/react/button';
import { Listbox, ListboxItem } from '@ui-sdk/react/listbox';
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from '@ui-sdk/react/segmented-control';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs';
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from '@ui-sdk/react/timeline';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { BoardRecord, Channel, Member, Message, Writer } from '../board.ts';
import type { Connection } from './connection.ts';
import {
  ago,
  badge,
  type Filter,
  FILTER_LABELS,
  FILTERS,
  matches,
  mergeRecords,
  MESSAGE_LABELS,
  newestFirst,
  readable,
  type ShownThread,
  stageSteps,
  until,
} from './view.ts';

const ALL = '*';

interface Detail {
  thread: ShownThread;
  messages: Message[];
}

interface Roster {
  channel: Channel | undefined;
  members: Member[];
}

export function Board({ connection, onSignOut }: { connection: Connection; onSignOut?: () => void }) {
  const [me, setMe] = useState<Writer | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [threads, setThreads] = useState<ShownThread[]>([]);
  const [records, setRecords] = useState<BoardRecord[]>([]);
  const [channel, setChannel] = useState<string>(ALL);
  const [filter, setFilter] = useState<Filter>('all');
  const [threadId, setThreadId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [roster, setRoster] = useState<Roster | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const cursor = useRef<number | null>(null);

  const load = useCallback(async () => {
    const [writer, channelList, threadList] = await Promise.all([
      connection.call<Writer>('whoami'),
      connection.call<Channel[]>('channel_list'),
      connection.call<ShownThread[]>('thread_list'),
    ]);
    setMe(writer);
    setChannels(channelList);
    setThreads(threadList);
  }, [connection]);

  useEffect(() => {
    if (channel === ALL) return setRoster(null);
    let live = true;
    connection
      .call<Roster>('channel_members', { channel })
      .then((answer) => live && setRoster(answer))
      .catch((error: Error) => live && setProblem(error.message));
    return () => {
      live = false;
    };
  }, [connection, channel, threads]);

  useEffect(() => {
    if (!threadId) return setDetail(null);
    let live = true;
    connection
      .call<Detail>('thread_read', { threadId })
      .then((answer) => live && setDetail(answer))
      .catch((error: Error) => live && setProblem(error.message));
    return () => {
      live = false;
    };
  }, [connection, threadId, threads]);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        if (cursor.current === null) {
          const latest = await connection.read<{ records: BoardRecord[]; cursor: number }>('board://record');
          cursor.current = latest.cursor;
          if (live) setRecords((shown) => mergeRecords(shown, latest.records));
          await load();
        } else {
          const next = await connection.call<{ records: BoardRecord[]; cursor: number }>('record_read', {
            cursor: cursor.current,
            limit: 200,
          });
          cursor.current = next.cursor;
          if (next.records.length > 0) {
            if (live) setRecords((shown) => mergeRecords(shown, next.records));
            await load();
          }
        }
        if (live) {
          setProblem(null);
          setNow(new Date());
        }
      } catch (error) {
        if (live) setProblem((error as Error).message);
      }
      if (live) timer = setTimeout(tick, connection.pollMs);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [connection, load]);

  const inChannel = useMemo(
    () => threads.filter((thread) => channel === ALL || thread.channel === channel),
    [threads, channel],
  );
  const shown = useMemo(() => newestFirst(inChannel.filter((thread) => matches(thread, filter))), [inChannel, filter]);
  const titles = useMemo(() => new Map(threads.map((thread) => [thread.id, thread.title])), [threads]);
  const feed = channel === ALL ? records : records.filter((record) => record.channel === channel);

  return (
    <div className="board">
      <header className="bar">
        <h1>board</h1>
        <p className="who">
          {me ? (
            <>
              Signed in as <strong>{me.name}</strong>
              {me.owner ? ' (owner)' : ''}
            </>
          ) : (
            'Connecting…'
          )}
        </p>
        {problem ? (
          <p className="problem" role="alert">
            {problem}
          </p>
        ) : null}
        {onSignOut ? (
          <Button className="quiet" onClick={onSignOut}>
            Sign out
          </Button>
        ) : null}
      </header>

      <nav className="channels" aria-labelledby="channels-heading">
        <h2 id="channels-heading">Channels</h2>
        <Listbox
          aria-labelledby="channels-heading"
          value={channel}
          onValueChange={(value) => {
            if (typeof value !== 'string') return;
            setChannel(value);
            setThreadId(null);
          }}
        >
          <ListboxItem value={ALL}>
            <span className="name">All channels</span>
            <span className="count">{active(threads)}</span>
          </ListboxItem>
          {channels.map((known) => (
            <ListboxItem key={known.name} value={known.name}>
              <span className="name">#{known.name}</span>
              <span className="count">{active(threads.filter((thread) => thread.channel === known.name))}</span>
            </ListboxItem>
          ))}
        </Listbox>
        {roster?.channel ? <ChannelFacts roster={roster} /> : null}
      </nav>

      <main className="work">
        <Tabs defaultValue="threads">
          <TabsList aria-label="View">
            <TabsTab value="threads">Threads</TabsTab>
            <TabsTab value="record">Record</TabsTab>
          </TabsList>
          <TabsPanel value="threads" className="threads">
            <SegmentedControl
              aria-label="Show"
              value={filter}
              onValueChange={(value) => typeof value === 'string' && setFilter(value as Filter)}
            >
              <SegmentedControlIndicator />
              {FILTERS.map((key) => (
                <SegmentedControlItem key={key} value={key}>
                  {FILTER_LABELS[key]} <span className="count">{inChannel.filter((t) => matches(t, key)).length}</span>
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
            {shown.length === 0 ? (
              <p className="empty">Nothing here yet.</p>
            ) : (
              <Listbox
                aria-label="Threads"
                className="thread-list"
                value={threadId}
                onValueChange={(value) => setThreadId(typeof value === 'string' ? value : null)}
              >
                {shown.map((thread) => (
                  <ListboxItem key={thread.id} value={thread.id} label={thread.title}>
                    <ThreadRow thread={thread} threads={threads} now={now} showChannel={channel === ALL} />
                  </ListboxItem>
                ))}
              </Listbox>
            )}
          </TabsPanel>
          <TabsPanel value="record" className="record">
            {feed.length === 0 ? (
              <p className="empty">No changes yet.</p>
            ) : (
              <Timeline aria-label="Record" className="feed">
                {feed.map((record) => (
                  <TimelineItem key={record.seq} value={String(record.seq)}>
                    <TimelineMarker data-type={record.type.split('.')[0]} />
                    <TimelineConnector />
                    <TimelineTitle>{record.summary}</TimelineTitle>
                    <TimelineTime dateTime={record.at} title={record.at}>
                      {ago(record.at, now)}
                    </TimelineTime>
                    <TimelineDescription>
                      <code>{record.type}</code>
                      {record.channel ? ` · #${record.channel}` : ''}
                      {record.threadId ? ` · ${titles.get(record.threadId) ?? record.threadId}` : ''}
                    </TimelineDescription>
                  </TimelineItem>
                ))}
              </Timeline>
            )}
          </TabsPanel>
        </Tabs>
      </main>

      <aside className="detail" aria-label="Thread">
        {detail ? (
          <ThreadDetail detail={detail} threads={threads} now={now} />
        ) : (
          <p className="empty">Choose a thread to see its task and messages.</p>
        )}
      </aside>
    </div>
  );
}

/** Tasks still to do or being done: what a channel's count shows. */
function active(threads: ShownThread[]): number {
  return threads.filter((thread) => thread.task && ['open', 'claimed'].includes(thread.task.state)).length;
}

function Badge({ thread }: { thread: ShownThread }) {
  const { label, tone } = badge(thread);
  return (
    <span className="badge" data-tone={tone}>
      {label}
    </span>
  );
}

function ThreadRow({
  thread,
  threads,
  now,
  showChannel,
}: {
  thread: ShownThread;
  threads: ShownThread[];
  now: Date;
  showChannel: boolean;
}) {
  const task = thread.task;
  return (
    <span className="row">
      <span className="title">{thread.title}</span>
      <Badge thread={thread} />
      <span className="meta">
        {showChannel ? `#${thread.channel} · ` : ''}
        {readable(thread.standing, threads)}
        {task?.stage && task.stages.length > 1 ? ` · stage ${task.stage.name}` : ''} · {ago(thread.updatedAt, now)}
      </span>
    </span>
  );
}

function ChannelFacts({ roster }: { roster: Roster }) {
  const known = roster.channel;
  if (!known) return null;
  return (
    <section className="facts" aria-label={`About #${known.name}`}>
      {known.description ? <p>{known.description}</p> : null}
      <h3>Members</h3>
      {roster.members.length === 0 ? (
        <p className="empty">No one has joined.</p>
      ) : (
        <ul>
          {roster.members.map((member) => (
            <li key={member.writer}>
              {member.writer}
              {member.roles.length > 0 ? <span className="roles"> {member.roles.join(', ')}</span> : null}
            </li>
          ))}
        </ul>
      )}
      {known.stages.length > 0 ? (
        <>
          <h3>Stages</h3>
          <ol>
            {known.stages.map((stage) => (
              <li key={stage.name}>
                {stage.name}
                <span className="roles">
                  {stage.role ? ` by a ${stage.role}` : ''}
                  {stage.evidence ? `, needs ${stage.evidence.join(', ')}` : ''}
                </span>
              </li>
            ))}
          </ol>
          <p className="note">Sent back at most {known.maxSendBacks} times.</p>
        </>
      ) : null}
    </section>
  );
}

function ThreadDetail({ detail, threads, now }: { detail: Detail; threads: ShownThread[]; now: Date }) {
  const { thread, messages } = detail;
  const task = thread.task;
  const steps = stageSteps(thread);
  return (
    <article className="thread">
      <header>
        <p className="where">
          #{thread.channel} · {thread.id}
        </p>
        <h2>{thread.title}</h2>
        <p className="standing">
          <Badge thread={thread} /> {readable(thread.standing, threads)}
        </p>
      </header>

      {task?.question ? (
        <section className="question" aria-label="Question waiting">
          <h3>{task.claimedBy} asks</h3>
          <p>{task.question.text}</p>
          <p className="note">Whoever posted this task answers with task_answer.</p>
        </section>
      ) : null}

      {task ? (
        <dl className="task">
          <dt>Posted by</dt>
          <dd>{thread.createdBy}</dd>
          {task.claimedBy ? (
            <>
              <dt>Held by</dt>
              <dd>{task.claimedBy}</dd>
            </>
          ) : null}
          {task.leaseExpiresAt && task.state === 'claimed' ? (
            <>
              <dt>Lease</dt>
              <dd title={task.leaseExpiresAt}>
                {task.question ? 'waiting for the answer' : until(task.leaseExpiresAt, now)}
              </dd>
            </>
          ) : null}
          {task.assignee ? (
            <>
              <dt>Assigned to</dt>
              <dd>{task.assignee}</dd>
            </>
          ) : null}
          {thread.blockedBy.length > 0 ? (
            <>
              <dt>Waits on</dt>
              <dd>{thread.blockedBy.join(', ')}</dd>
            </>
          ) : null}
          {task.sendBacks > 0 ? (
            <>
              <dt>Sent back</dt>
              <dd>
                {task.sendBacks} of {task.maxSendBacks}
              </dd>
            </>
          ) : null}
          {task.outcome ? (
            <>
              <dt>Outcome</dt>
              <dd>{task.outcome}</dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {steps.length > 1 ? (
        <section aria-label="Stages">
          <h3>Stages</h3>
          <Timeline aria-label="Stages" orientation="horizontal" className="stages">
            {steps.map(({ stage, status, by }) => (
              <TimelineItem key={stage.name} value={stage.name} status={status}>
                <TimelineMarker />
                <TimelineConnector />
                <TimelineTitle>{stage.name}</TimelineTitle>
                <TimelineDescription>
                  {by.length > 0 ? by.join(', ') : status === 'current' ? 'now' : '—'}
                  {Object.entries(task?.evidence[stage.name] ?? {}).map(([key, value]) => (
                    <span key={key} className="evidence">
                      {' '}
                      · {key}: {value}
                    </span>
                  ))}
                </TimelineDescription>
              </TimelineItem>
            ))}
          </Timeline>
        </section>
      ) : null}

      {thread.body ? <p className="body">{thread.body}</p> : null}

      <section aria-label="Messages">
        <h3>Messages</h3>
        {messages.length === 0 ? (
          <p className="empty">No messages.</p>
        ) : (
          <Timeline aria-label="Messages" className="messages">
            {messages.map((message) => (
              <TimelineItem key={message.id} value={message.id}>
                <TimelineMarker data-kind={message.kind} />
                <TimelineConnector />
                <TimelineTitle>
                  <span className="actor">{message.author}</span> {MESSAGE_LABELS[message.kind].toLowerCase()}
                </TimelineTitle>
                <TimelineTime dateTime={message.createdAt} title={message.createdAt}>
                  {ago(message.createdAt, now)}
                </TimelineTime>
                <TimelineDescription>{message.text}</TimelineDescription>
              </TimelineItem>
            ))}
          </Timeline>
        )}
      </section>
    </article>
  );
}
