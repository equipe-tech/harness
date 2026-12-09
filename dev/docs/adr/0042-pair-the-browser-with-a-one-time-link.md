# ADR-0042: Pair the browser with a one-time link

**Date:** 2026-12-09

**Status:** Accepted

## Context

The local server accepts requests that can run commands, change files, and spend provider quota. Until this decision, the browser opened an "Unlock Harness" form. The user copied a per-process access token from a private file into the form, the tab kept the token in session storage, and every request sent it as a bearer token. Each server restart minted a new token, so every restart locked every tab and asked for the token again.

Agents run with the user's permissions and without a sandbox ([ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md)). Any local process, including an agent command, can send a request to the loopback port with any `Origin` and `Host` header. A web page on another `localhost` port can send requests too, and only the `Origin` check tells such a page apart from the Harness page.

Browsers scope cookies by host and ignore the port. A cookie that the Harness server sets on `127.0.0.1:9411` also goes to a dev server on `127.0.0.1:3000`. That dev server, its request logs, or its error tracker can record the cookie. An agent that debugs the dev server can then copy the cookie into a transcript.

## Decision

The server keeps authentication and replaces the token form with a one-time pairing link. The link yields a signed browser session that the page keeps in `localStorage`. Storage is scoped to the origin, and the origin includes the port, so no other port receives the session.

1. The server keeps a session key of 32 random bytes in `threads.sqlite.session-key`, next to the database. The server creates it once and reuses it on every start, and it never deletes it on stop. Deleting the file revokes every browser session.
2. The server reads the key with the private-file rules that the CLI applies to the server files. It refuses a link, a file that another user owns, and a file that another user can read or change. When the directory of the file is private, the server replaces an untrusted file with a new key, which signs out every browser. Otherwise the server does not start and names the file.
3. A pairing code is 32 random bytes that only the running server mints and keeps in memory. It expires five minutes after it is minted, by the monotonic clock. The server removes a code when it redeems it. A restart forgets every open code, so a link never outlives its server, and a wall clock change cannot revive a spent link.
4. `harness server` prints the server URL and a pairing link, `<url>/pair#token=<code>`. `harness open` asks the running server for a link with `POST /pairing` through the private socket and the CLI access token. It opens the link in the default browser and prints the link when no browser opens. Only the server reads the session key.
5. The token sits in the URL fragment, so it never reaches a request line, a server log, or a `Referer` header. The `/pair` page removes the fragment from the address bar and posts the token to `POST /session`.
6. `POST /session` checks the `Origin` header, redeems the token, and returns a session `<expiresAt>.<tag>` in the response body. The tag covers `session` and the expiry, and the session lasts 30 days. The response sets no cookie. The page stores the session in `localStorage` and replaces the location with `/`.
7. The browser sends the session as `Authorization: Bearer` on every HTTP request and on every RPC over the live WebSocket, as it sent the access token before. The request guard checks `Host` on every request and `Origin` on every `POST` and WebSocket upgrade. It requires a bearer on every `POST` except `POST /session`, including `POST /pairing`. The `WorkspaceAccess` RPC middleware checks the bearer of each call and fails with the `Unauthorized` workspace error. Both accept the CLI access token or a valid session.
8. `GET /` serves the app to every browser, because the server cannot tell signed-in browsers apart. `/locked` is a static page that tells the user to run `harness open`.
9. The browser shows the locked page when the session is gone. A missing session sends no bearer, so the first RPC fails. An HTTP `401` or an `Unauthorized` error on the socket removes the stored session and replaces the location with `/locked`. A socket error without `Unauthorized` only retries the stream.
10. The CLI keeps the access token in `threads.sqlite.access-token` and sends it through the private socket as a bearer on HTTP requests and on each RPC over the WebSocket. The user never handles it.

Preview mode has no key, no pairing, and no authentication. The app never locks there, because no request fails with `401` or `Unauthorized`.

## Invariants

- A pairing code signs in at most one browser, and only on the server process that minted it.
- A request from another origin fails with `403`, even with a valid session.
- The browser never sends the session to another port of the host.
- A server restart on the same port keeps every browser session that has not expired.

## Alternatives considered

- **Return the session as an HttpOnly cookie.** A script on the page cannot read the cookie, but browsers send it to every port of the host. A dev server on another port would receive it, and its logs, an error tracker, or an agent transcript could keep it. Storage scoped to the origin keeps the session on the Harness port.
- **Remove authentication from the loopback server.** Agents run without a sandbox, and any local process can forge `Origin` and `Host`. Any process or page on the machine could then start runs with the user's accounts.
- **Keep the token form and persist the token across restarts.** The user would still copy a secret by hand.
- **Sign pairing codes with the session key so the CLI can mint them.** A signed code survives a restart unless the server also compares its mint time with the start time, and a wall clock that moves backward defeats that comparison. The CLI would also mint with the key file on disk, which can differ from the key of the running server.
- **Store server-side session records.** A record per browser would allow a list of sessions and revocation of one browser. A signed session needs no storage, and one local user has no need to tell browsers apart yet.

## Consequences

The user starts the server or runs `harness open` and lands in the app. A reload or a server restart on the same port keeps the session for 30 days.

A pairing link in terminal scrollback stays valid for five minutes, until its first use, or until the server stops. Revocation is all or nothing. Delete the session key file and restart the server. Each open tab returns to the locked page on its next request.

Accepted risks:

- `harness open` passes the pairing link to `open` or `xdg-open` as an argument, as T3 Code does. Another process of the same user can read the argument list while the opener runs. The link works once and for five minutes, so a copy is useful only before the browser redeems it.
- A script that runs on the Harness origin can read the session from `localStorage`. The Content Security Policy allows only scripts that the server serves.
- An open WebSocket stream outlives the expiry of its session. The server checks the session when the stream starts, and the next stream needs a valid session.
- The origin includes the port. After a port change, the browser has no session for the new origin and must pair again.
- A process that runs as the same user can still read the CLI access token and the session key, as before. The private files and the socket directory keep both from other users.

## References

- [Browser sessions](../../../apps/server/src/browser-session.ts), [private files](../../../apps/server/src/private-file.ts), [request guard](../../../apps/server/src/server.ts), [startup link and session key](../../../apps/server/src/local-server.ts), [`harness open`](../../../apps/cli/src/open-command.ts), [stored session](../../../apps/web/src/Access.ts), and [pairing page script](../../../apps/web/src/Pairing.ts).
- [Browser session tests](../../../apps/server/src/browser-session.test.ts).
- [ADR-0003](0003-run-agents-through-one-local-server.md) and [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md).
- T3 Code at [`0353e27`](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd): `apps/server/src/auth/EnvironmentAuth.ts` (`issueStartupPairingUrl`) and `apps/server/src/startupAccess.ts` issue a startup pairing URL with the token in the fragment. Harness follows the design and uses none of its code.
