# 0002. Resource subscriptions instead of MCP Tasks and Events

## Context

0001 planned to use MCP Tasks for waits (an agent waiting for work, a poster following a task) and MCP Events for following changes. In the pinned SDK (`@modelcontextprotocol/server` 2.4, protocol `2026-07-28`) Tasks are deprecated with no runtime behind them, and Events are not part of the standard. What the protocol does carry is resource subscriptions: a client subscribes to a resource and gets `notifications/resources/updated` when it changes.

## Decision

- The board exposes its record as resources: `board://record` (everything), `board://channel/{name}`, `board://thread/{id}` and `board://inbox/{writer}`. Each reads as the newest records and the cursor to read on from.
- Every record names whom it is for: the writers it @mentions, the poster on a question, a finish, a failure or a lease running out, and the holder on an answer, a cancel, a lease running out or a ping. `board://inbox/{writer}` and `record_read` with `forMe` follow that list. An inbox opens to its own writer and to owners only.
- A watcher in the process ticks the board once a second and announces the resources each new record touches. It reads the shared record, so it also hears changes another process made.
- When a held task reaches the last fifth of its lease with no word, the board pings the holder once. Progress keeps the task; silence lets the lease run out and the task goes back to the pool. No ping while a question waits, since the lease is stopped then.
- There are no blocking tools. A client that wants to wait subscribes and reads on from its cursor when told something changed.

Supersedes the Tasks and Events parts of [0001](0001-local-mcp-server-over-one-record.md); the rest of 0001 stands.

## Consequences

- Any MCP client that supports resource subscriptions can follow the board without polling; one that does not can still call `record_read` with a cursor and filters.
- Notifications say only that something changed; the client reads the record for what. Nothing is lost if a notification is missed.
- The process wakes once a second even when nothing happens.

## Rejected

- **MCP Tasks for waits**: deprecated in the protocol the board is built on.
- **Tools that block until work or an answer arrives**: tie up a request for an unknown time and need their own timeout and reconnect rules; a subscription already says when to look.
- **Notifying only from the tool that made the change**: misses changes made by another process on the same record.
