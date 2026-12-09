# ADR-0042: Pair the browser with a one-time link

**Date:** 2026-12-09

**Status:** Accepted

## Context

The local server accepts requests that can run commands, change files, and spend provider quota. Until this decision, the browser opened an "Unlock Harness" form. The user copied a per-process access token from a private file into the form, the tab kept the token in session storage, and every request sent it as a bearer token. Each server restart minted a new token, so every restart locked every tab and asked for the token again.

Agents run with the user's permissions and without a sandbox ([ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md)). Any local process, including an agent command, can send a request to the loopback port with any `Origin` and `Host` header. A web page on another `localhost` port can send requests too. Browsers send its cookies to every port of the host, because cookies ignore ports, and `SameSite` treats every port of a host as the same site. Only the `Origin` check tells such a page apart from the Harness page.

## Decision

The server keeps authentication and replaces the token form with a one-time pairing link that it exchanges for an HttpOnly session cookie. The browser never sees a credential that a script can read.

1. The server keeps a session key of 32 random bytes in `threads.sqlite.session-key`, next to the database. Only the user can read it. The server creates it once and reuses it on every start, and it never deletes it on stop. Deleting the file revokes every browser session.
2. A pairing token is `<expiresAt>.<nonce>.<tag>`, where the tag is HMAC-SHA256 under the session key over `pair`, the expiry, and the nonce. It expires five minutes after it is minted. The server accepts each nonce once and remembers spent nonces in memory until they expire. It refuses a token minted before the server started, so a restart cannot replay a spent link.
3. `harness server` prints the server URL and a pairing link, `<url>/pair#token=<token>`. `harness open` mints a link with the session key of the running server and opens it in the default browser. It prints the link when no browser opens.
4. The token sits in the URL fragment, so it never reaches a request line, a server log, or a `Referer` header. The `/pair` page removes the fragment from the address bar and posts the token to `POST /session`.
5. `POST /session` checks the `Origin` header, redeems the token, and sets a session cookie `harness-session-<port>`. Its value is `<expiresAt>.<tag>`, with the tag over `session` and the expiry. The cookie lasts 30 days and is `HttpOnly`, `SameSite=Strict`, and `Path=/`. The port in its name keeps two servers on one host apart, because each database has its own key.
6. The request guard checks `Host` on every request and `Origin` on every `POST` and WebSocket upgrade. Every other `POST` and every upgrade needs the CLI bearer token or a valid session cookie. The guard authenticates once per request or upgrade, so the per-call `WorkspaceAccess` RPC middleware and the `Unauthorized` workspace error are gone.
7. `GET /` serves the app to a request with a valid session and a static locked page otherwise. The locked page tells the user to run `harness open`. A `401` response, or a live socket that the server refuses, sends the browser to `/`.
8. The CLI keeps the bearer token in `threads.sqlite.access-token` and sends it through the private socket, on HTTP requests and on the WebSocket upgrade. The user never handles it.

Preview mode has no key, no pairing, and no authentication.

## Invariants

- A pairing token signs in at most one browser.
- A request from another origin fails with `403`, even with a valid session cookie.
- The session cookie is never readable from a script.
- A server restart keeps every browser session that has not expired.

## Alternatives considered

- **Remove authentication from the loopback server.** Agents run without a sandbox, and any local process can forge `Origin` and `Host`. Any process or page on the machine could then start runs with the user's accounts.
- **Keep the token form and persist the token across restarts.** The user would still copy a secret by hand, and a script on the page could still read it from storage.
- **Store server-side session records.** A record per browser would allow a list of sessions and revocation of one browser. A signed cookie needs no storage, and one local user has no need to tell browsers apart yet.

## Consequences

The user starts the server or runs `harness open` and lands in the app. A reload or a server restart keeps the session for 30 days.

A pairing link in terminal scrollback stays valid for five minutes, until its first use, or until the server restarts. Revocation is all or nothing: delete the session key file and restart the server. Every open tab then returns to the locked page.

A process that runs as the same user can still read the CLI bearer token and the session key, as before. The private files and the socket directory keep both from other users.

## References

- [Browser sessions](../../../apps/server/src/browser-session.ts), [request guard](../../../apps/server/src/server.ts), [startup link](../../../apps/server/src/local-server.ts), [`harness open`](../../../apps/cli/src/open-command.ts), and [pairing page script](../../../apps/web/src/Pairing.ts).
- [Browser session tests](../../../apps/server/src/browser-session.test.ts).
- [ADR-0003](0003-run-agents-through-one-local-server.md) and [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md).
- T3 Code at [`0353e27`](https://github.com/pingdotgg/t3code/tree/0353e276be35d8ab1a84d0d009db8c5bb7388cdd): `apps/server/src/auth/EnvironmentAuth.ts` (`issueStartupPairingUrl`) and `apps/server/src/startupAccess.ts` issue a startup pairing URL with the token in the fragment. Harness follows the design and uses none of its code.
