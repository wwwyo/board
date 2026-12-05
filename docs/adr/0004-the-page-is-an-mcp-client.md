# 0004. The board's page is an MCP client of the board

The token's place ("The token stays in the tab") is superseded by [0005](0005-the-page-remembers-its-token.md).

## Context

The person wanted to see the board, not only read it through an agent: the channels, where each task stands and the record. A page needs data, and the usual way is an HTTP API beside `/mcp`. That would be a second way in, with its own checks to keep in step with the tools'. Chats that show MCP Apps can also show a tool's page in the conversation, which a separate web app could not.

## Decision

- **One page, served two ways.** `src/ui/` builds into one self-contained HTML file. `GET /` serves it to a browser, and the `board_open` tool (with `_meta.ui.resourceUri`) offers it as the MCP App `ui://board/board.html`.
- **The page is an MCP client.** In a browser it connects to `/mcp` with the writer token the person pastes; inside a chat, the chat connects for it. Either way it uses the same tools and resources as any agent, so the writer, and what it may see and do, still come from the connection.
- **Only the page's own origin.** `/mcp` still refuses any `Origin` except `http://` plus the Host the request was sent to, which the Host check has already limited to the loopback address. `/` itself is served only without an `Origin`, holds no board data, runs only its own inline script (by hash in the Content-Security-Policy), may connect only to its own origin and may not be framed.
- **The token stays in the tab.** The page keeps it in `sessionStorage`, gone when the tab closes or the person signs out.
- **Reading first.** The page shows the board; answering, cancelling and reopening stay with MCP clients for now.

## Consequences

- No second API to secure: a change to a tool's rules applies to the page at once.
- The page follows the record by polling `record_read` from its cursor, because a browser cannot hold the server's resource subscriptions without a session.
- A browser tab with a pasted token can do anything that writer can do through `/mcp`; the token should be one the person holds, not an agent's.
- The page's packages (React, UI SDK, the MCP client and ext-apps) become dependencies of the board, and UI SDK is in beta.

## Rejected

- **A JSON API beside `/mcp`**: a second set of checks for the same rules.
- **A page with no token, trusted because it is local**: any program on the machine could read the board.
- **A separate web app and server**: one more thing to run, and no way to show it in a chat.
