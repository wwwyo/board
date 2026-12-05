# 0005. The page remembers its token in the browser

Supersedes the token's place in [0004](0004-the-page-is-an-mcp-client.md).

## Context

The page kept the writer token in `sessionStorage`, so every time the person closed the browser they had to find the token and paste it again. The person asked for the page to remember it when the browser opens again.

## Decision

- **localStorage of the page's own origin.** The page keeps the token under `board.token` in the localStorage of `http://` plus the host and port it was served from. It is read only there, and sent only to that origin's `/mcp` as `Authorization`.
- **Gone on sign-out, on refusal, or in every tab.** Signing out removes it, and other open tabs of the page go back to the token field. When the board answers 401 (the token is wrong or its writer was removed) the page removes it and asks for a token. When the board does not answer at all, the page keeps it and tries again, since the token may still be good.
- **The tab when the browser refuses.** If the browser will not keep localStorage (blocked site data), the page falls back to `sessionStorage` as before. A token an earlier page left in `sessionStorage` moves to localStorage once.

## Consequences

- Closing and opening the browser no longer asks for the token.
- The token sits in the browser's profile on disk until sign-out, readable by anyone with that profile, as a saved password would be.
- Origins share nothing across ports, so other local apps on other ports cannot read it. Anything that later serves pages on the board's own host and port can; the README says to sign out before giving the port to another program. `http://127.0.0.1:8792` and `http://localhost:8792` are two origins, each with its own remembered token.
- The page's scripts are still limited to its own (by hash), so no injected script runs there to read the token.

## Rejected

- **An HttpOnly cookie set by the board**: scripts could not read it, but the board would need a sign-in endpoint beside `/mcp` (a second way in) and cross-site request checks for a cookie that browsers send on their own.
- **Keeping only a hash in the browser**: the board needs the token itself on every request.
- **Asking the board to remember the browser**: a second credential with its own expiry and revocation, for one person on one machine.
