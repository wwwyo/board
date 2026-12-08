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
│   ├── http.ts       /mcp and the page at / on 127.0.0.1: checks Host, refuses every Origin but the page's own, needs a writer token
│   ├── page.ts       Builds src/ui/ into one HTML file (Bun.build, at the first request) and its Content-Security-Policy
│   ├── ui/           The page (React + UI SDK): an MCP client of the board, in a browser tab or as the board_open MCP App
│   └── config.ts     Where it listens (127.0.0.1 only) and where it keeps its data (BOARD_DIR)
├── test/             bun test (test/ui/ for the page's logic)
├── .agents/skills/   Skills for agents working here (.claude/skills/<name> links to each)
└── docs/             README.ja.md (the README in Japanese)
```

## Setup

Tools are managed with mise.

```bash
mise install
bun install
bun run start                     # the board (`board` with mise activated: [shell_alias] in mise.toml)
bun fmt --no-script --check       # formatting; bun fmt --no-script writes fixes
bun run lint                      # oxlint
bun run typecheck
bun run test
```

- Bun is the package manager, the runtime and the test runner. Run packages with `bun x`, never `npx`.
- Dependencies are exact-pinned with a 7-day cooldown (`exact`, `minimumReleaseAge` in `bunfig.toml`). No package may run install scripts.
- The page in `src/ui/` has its own `tsconfig.ui.json` (DOM, JSX); `bun run typecheck` checks both. It needs no build step: `src/page.ts` builds it when it is first asked for.
- Lint is oxlint (`.oxlintrc.json`); formatting is `bun fmt` (`[fmt]` in `bunfig.toml`), which leaves Markdown, YAML and TOML as written. There is no `fmt` script, so `bun fmt` always runs the formatter itself.

## Rules

- **Know only this repository.** Docs describe what the board is and how to run it. Do not describe or link to other repositories, the clients that use it, or business matters; those may point here, never the other way.
- **No tool blocks.** No tool waits for work or an answer. A client that wants to wait subscribes to a resource and reads on from its cursor when it changes.
- **Keep the record.** Every change is appended to one ordered record and nothing is deleted or trimmed. Cursors are positions in that record, so a client that reconnects reads on from where it stopped.
- **Who wrote it comes from the connection, not from the caller's word.** Each writer has its own token; the board keeps names and places, never token values.
- **Only the agent holding a task moves it forward** (progress, which also restarts the lease, questions, finishing a stage or the task, sending it back, failing, giving it back). Whoever posted it answers, cancels or reopens.
- **A channel's rules are the owner's.** Only an owner gives roles and sets stages; agents only join and leave. Only members take a channel's tasks, and the board, not the agent, checks the role, the earlier stages and the evidence.
- **Never handle secret values.** No keys or tokens in the repository, logs or tool output. Write only names and places (environment variables the owner sets).
- **The page is just another client.** It reads and writes only through the board's MCP tools and resources at `/mcp`, with a writer's token; there is no second API. It is served holding no board data, runs only its own inline script (its hashes are in the Content-Security-Policy), and may not be framed. The board takes an `Origin` only when it is the page's own (`http://` and the Host the request was sent to).
- **Local first.** Everything works in the local process. It listens on 127.0.0.1 only and checks the Host, the Origin and a token on every HTTP request. Anything published, deployed or put on a domain is created by the owner; agents write the steps.
- Docs are in English.

## Tech stack

- TypeScript on Bun
- MCP: `@modelcontextprotocol/server` and, in the page, `@modelcontextprotocol/client` and `@modelcontextprotocol/ext-apps` (MCP Apps)
- The page: React 19 and UI SDK (`@ui-sdk/react`, `@ui-sdk/core`, beta)
- oxlint (lint), `bun fmt` (format), `bun test` (unit)

## Skills

- The MCP SDK API: read the installed package in `node_modules/` for the pinned version, not memory
- ui-sdk (`.agents/skills/ui-sdk`): building the page with UI SDK, its components, styles and tests. It is a copy of the skill `@ui-sdk/core` ships (`skills/ui-sdk`, Apache-2.0, its LICENSE beside it), for the installed version; the components' own docs are in `node_modules/@ui-sdk/react/docs/`. When the UI SDK version changes, copy the skill again (`test/skills.test.ts` checks that they match).
