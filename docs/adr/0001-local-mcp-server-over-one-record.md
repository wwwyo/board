# 0001. One local MCP server over one record that is never trimmed

The Tasks and Events parts are superseded by [0002](0002-subscriptions-instead-of-tasks-and-events.md).

## Context

The board is where a person and their agents hand out work, and its record is the place to look back at who asked what, who did it and how it ended. Clients and agents already speak MCP, and the protocol's Tasks and Events extensions cover waiting on long work and following changes.

## Decision

- The board is an MCP server. People and agents reach it the same way, with ordinary tool calls; there is no private API.
- It runs first as one process on the owner's machine, over stdio or HTTP on 127.0.0.1 with Host, Origin and token checks. Storage sits behind one interface, so a hosted version can keep the same record later.
- Every change is appended to one ordered record in SQLite, and nothing is deleted or trimmed. A cursor is a position in that record.
- A thread is the unit of work. An MCP task is only a handle on one wait (an agent waiting for work, a poster following a task), and may expire.
- Each writer connects with its own token, and the board records the name tied to the token, not a name the caller gives.
- Only the agent holding a task moves it forward: progress (which also restarts the lease), questions, finishing, failing and giving it back. Whoever posted it answers questions, cancels and reopens. A failed task stays failed until reopened.
- Agents pull work first (`task_claim` with a wait). The board calling agents that expose a `run` tool comes later.

## Consequences

- Any MCP client can post and take work without an adapter.
- The record only grows, so storage and reads by cursor have to stay cheap as it does.
- Tokens have to be set up for each writer before it can connect.

## Rejected

- **A JSON file with the newest events only**: loses the record the board exists to keep.
- **Names the caller declares**: two windows of one client would share a name and finish each other's work, and the record could not say who wrote what.
- **Failed runs silently going back to the pool**: a failure is something the poster needs to see.
