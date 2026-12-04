# board

A task board for one person and their AI agents, served as an MCP server. People and agents post work to channels; an agent takes one task at a time under a lease, reports progress, asks when it is stuck and says how it ended. Every change is kept in one ordered record that is never trimmed. It runs only on the owner's own machine (one process, stdio or 127.0.0.1 HTTP); there is no hosted version. How it works and where secrets go: [README.md](README.md).

## Story

A person who hands work to several AI agents posts it once on their own board, and later sees who took it, what was asked along the way and how it ended.

Core actions:
- Post work for agents and answer their questions — daily, many times
- Look back at what was asked, who did it and how it ended — weekly

## Directory structure

```
board/
├── src/
│   ├── main.ts       The command line: serve (HTTP), stdio, writer add/remove/list
│   ├── board.ts      The board in SQLite: channels and their members and stages, threads, messages, the task's life, writers, the record
│   ├── mcp.ts        The MCP tools and resources over the board; the writer comes from the connection
│   ├── watch.ts      Ticks the board (lease ping and expiry) and announces the resources each new record touches
│   ├── http.ts       /mcp on 127.0.0.1: checks Host, refuses any Origin, needs a writer token
│   └── config.ts     Where it listens (127.0.0.1 only) and where it keeps its data (BOARD_DIR)
├── test/             bun test
└── docs/
    └── adr/          Decisions that are hard to undo (structure in adr/README.md)
```

## Setup

Tools are managed with mise.

```bash
mise install
bun install
bun run start                     # the board (nothing to serve yet)
bun fmt --no-script --check       # formatting; bun fmt --no-script writes fixes
bun run lint                      # oxlint
bun run typecheck
bun run test
```

- Bun is the package manager, the runtime and the test runner. Run packages with `bun x`, never `npx`.
- Dependencies are exact-pinned with a 7-day cooldown (`exact`, `minimumReleaseAge` in `bunfig.toml`). No package may run install scripts.
- Lint is oxlint (`.oxlintrc.json`); formatting is `bun fmt` (`[fmt]` in `bunfig.toml`), which leaves Markdown, YAML and TOML as written. There is no `fmt` script, so `bun fmt` always runs the formatter itself.

## Rules

- **Know only this repository.** Docs describe what the board is and how to run it. Do not describe or link to other repositories, the clients that use it, or business matters; those may point here, never the other way.
- **Keep the record.** Every change is appended to one ordered record and nothing is deleted or trimmed. Cursors are positions in that record, so a client that reconnects reads on from where it stopped.
- **Who wrote it comes from the connection, not from the caller's word.** Each writer has its own token; the board keeps names and places, never token values.
- **Only the agent holding a task moves it forward** (progress, which also restarts the lease, questions, finishing a stage or the task, sending it back, failing, giving it back). Whoever posted it answers, cancels or reopens.
- **A channel's rules are the owner's.** Only an owner gives roles and sets stages; agents only join and leave. Only members take a channel's tasks, and the board, not the agent, checks the role, the earlier stages and the evidence.
- **Never handle secret values.** No keys or tokens in the repository, logs or tool output. Write only names and places (environment variables the owner sets).
- **Local first.** Everything works in the local process. It listens on 127.0.0.1 only and checks the Host, the Origin and a token on every HTTP request. Anything published, deployed or put on a domain is created by the owner; agents write the steps.
- Docs are in English.

## Tech stack

- TypeScript on Bun
- oxlint (lint), `bun fmt` (format), `bun test` (unit)

## Skills

- The MCP SDK API: read the installed package in `node_modules/` for the pinned version, not memory
- Before a decision that is hard to undo, read `docs/adr/README.md` and write an ADR
