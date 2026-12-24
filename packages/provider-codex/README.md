# Codex provider

`codexLayerBun` provides `ModelProvider` through the ChatGPT Responses endpoint. Run `const claude = yield* makeClaudeLayers()` with `BunServices.layer`, then compose the providers with `modelRouterLayer([claude(cwd), codexLayerBun])`. The router selects a provider by model ID and rejects unsupported thinking levels and speeds before sending a request. Provider requests currently carry text, not images.

`ModelSettings.speed` is `standard`, `fast`, or `ultrafast`. Standard omits `service_tier`. Every model in the static Codex catalog declares Fast, which sends `service_tier: "priority"`. Only `gpt-6.2-sol` declares Ultrafast, which sends `service_tier: "ultrafast"`. The Ultrafast list reflects the tested account's catalog and the [2026-12-03 probe](https://github.com/equipe-tech/harness/pull/12#live-codex-speed-probe). Sol accelerated, but Astra showed no measurable acceleration.

Model and tier access depend on the signed-in account. Harness sends the requested speed, but the backend may silently serve another tier. It reported `service_tier: "default"` even for accelerated responses, so you cannot tell from a response whether the backend downgraded it.

Codex sends the system prompt as the first `developer` input item and replays the committed history with `store: false` and a stable `prompt_cache_key` per thread. It sends a reasoning signature only to the model that produced it. It replays other reasoning as text and preserves tool call IDs.

Each provider layer keeps the JSON of the messages it sent and joins it into the next request body. It reuses the JSON only for the same message objects in the same order, thread, account and model. Once 32 later messages follow, it joins the older ones into one string and drops their separate copies. It never keeps messages with attachments or memory notes. Weak keys release the JSON with its messages. The JSON of each tool definition is kept for as long as the definition object. The body bytes match a serialization of the whole request.

A tool call is available when its SSE output item closes. At the output limit, the provider keeps closed text but discards unfinished tool calls. Unknown item and content part types are skipped. If a successful terminal event has no usage, the provider returns zero usage counters. An unfinished turn with no replayable items fails instead of repeating the same request. The request fails if response headers take more than 30 seconds or the stream sends no events for two minutes. An interrupt aborts the request.

`accounts` lists the signed-in ChatGPT accounts in order. The first account is the default. Each entry has the ChatGPT account ID as its key and the email claim of the ID token as its label. A request that carries an account uses the credential of that account. A request without an account uses the default account, and its first request emits `AccountBound` with that account. If the account of a request is no longer signed in, the provider fails with `AccountChanged` before it sends a request. 401 recovery that finds another account fails the same way. Submit new input to start a run under a connected account. Input queued before the change waits for that new input.

HTTP 401 forces one credential refresh and at most one retry on the same ChatGPT account. HTTP 429 and `rate_limit_exceeded` return `RateLimited`. A reached usage limit or an exhausted quota returns `UsageLimitReached`. HTTP 5xx returns `ProviderFailed`. If the plan does not include Codex, the provider returns `ProviderUnavailable`. A rejected request that carries a `Retry-After` header in seconds reports that wait in `retryAfter`, except after HTTP 401. The provider never retries these failures. The agent loop decides, as [ADR-0021](../../dev/docs/adr/0021-retry-transient-model-request-failures.md) states.

`ChatGptAuth.layerBun` provides ChatGPT sign-in and access token refresh through the OS credential store. It saves one credential per ChatGPT account under `harness/chatgpt:<account ID>` and keeps the account order under `harness/chatgpt-accounts`. A credential that an earlier version saved under `harness/chatgpt` counts as the first account until a sign-in, sign-out, or default change writes the order. A sign-in adds an account or replaces the credential of the same account.

`credential` returns a redacted access token and an account ID for the default account. `accountCredential` does the same for a given account and fails with `SignedOut` when that account is not signed in. Keep one auth layer per running provider so concurrent requests share refreshes. `accounts` and `status` read the saved accounts and expiry without refreshing. `setDefault` moves an account to the first position. `signOut` removes the local credential of one account, or of every account without an argument. It does not end the ChatGPT browser session.

`CredentialLock.layerBun` serializes sign-in, refresh, and sign-out across Harness processes through `~/.harness/chatgpt.lock`. If another process holds the lock for more than one minute, the operation fails with `StoreUnavailable` and the reason `LockTimeout`. If the lock file cannot be opened or used, the reason is `LockFailed`.

Tests compose `ChatGptAuth.layerWithCallbackPort(0)` with `CredentialStore.layerMemory()`, `CredentialLock.layerMemory`, and a local OAuth HTTP fake. Cross-process tests use `CredentialLock.layerFile` on a temporary lock file. Port `0` lets the OS assign a free loopback port. The production layer uses port 1455.

## Subscription usage

`probeUsage(account)` uses the selected account's existing access token for one `GET https://chatgpt.com/backend-api/wham/usage`. The read-only credential lookup does not refresh or write tokens, even near expiry. The probe sends no model request, follows no redirects, disables HTTP tracing, and never retries a rejected request. The 15-second deadline includes reading the response body.

The probe rejects a credential or response for another account. After reading the response body, it rechecks the selected credential before returning the plan or quota windows. It reports `SignedOut` if the credential is missing and `Unavailable` if the access token changed.

HTTP 401 reports `Unavailable`. An expired access token does not confirm sign-out, so a scheduled continuation can wait for a fresh token. HTTP 429 reports `RateLimited` with a retry time when `Retry-After` is valid.

The probe reports the plan and valid primary and secondary windows in minutes, with the same percentage rounding as Responses headers. It ignores credit balances. Only an explicit `secondary_window: null` with a valid, unexpired primary window confirms a single-window plan. An omitted or malformed secondary window is not confirmation.

## Sign in for development

Run this command at the repository root, then open the printed URL in your browser:

```sh
bun packages/provider-codex/scripts/sign-in.ts sign-in
```

If the browser cannot reach port 1455 on the machine running Harness, use `device` instead. Enable device code authorization in your ChatGPT security settings first. Both commands need an available OS credential store on the machine running Harness.

Run `sign-in` again while signed in to add another ChatGPT account. Sign out of chatgpt.com first, or use a private browser window, so that the browser does not reuse the current account.

- Use `status` to list the saved accounts with their IDs and access token expiry. The first account is the default.
- Use `default <account ID>` to make an account the default.
- Use `sign-out <account ID>` to remove one credential. Use `sign-out` without an ID to remove every credential.

The script does not make model requests and does not run in CI.

## Probe the ChatGPT backend

Run the probe with a stored sign-in. It makes two two-turn cache and tool checks each on GPT-6.2 Sol and GPT-6 Luna, the lowest-priced model in the pinned catalog. On GPT-6 Luna, it checks the first request's Fetch abort signal before replaying a Claude-shaped history. It does not run in CI.

```sh
bun packages/provider-codex/scripts/probe.ts
```

GPT-6.2 and later place top-level `instructions` after the growing input, as documented by pi. The leading `developer` item keeps the system prompt in the shared prefix. With a prefix above the 1,024-token cache minimum, both tested models reused it over SSE without WebSocket continuation. Warm misses still occurred with an unchanged prefix and cache key. The backend did not report cache writes or explain the misses.

Replaying the backend's assistant message `id` and `phase: final_answer` did not improve cache reuse in a separate test on either model. The provider does not store those fields. The backend accepted `originator: harness`, and the probe recovered the tool result from a Claude-shaped history after interrupt. See [PR #8](https://github.com/equipe-tech/harness/pull/8#evidence) for the individual runs.

The probe reports how many responses included a credit balance. It reports the change as `unknown` unless it can compare at least two samples. The backend does not report per-response charges. The provider does not apply the Claude usage-credits guard to Codex. The probe does not print balances, credentials, or turn state.

To compare speeds, run `bun packages/provider-codex/scripts/probe.ts speed`. Every probe request goes directly to the Codex provider, bypassing the router. Speed mode interleaves up to 12 calls. It asks Sol at standard, fast, and ultrafast and Astra at standard and ultrafast to copy the same 40 lines with low thinking. All speed rows share one `prompt_cache_key`. Request order can affect cache reuse even with a shared key.

Each row reports HTTP status, output verification, timing, token usage, and the names of changed billing or rate-limit headers. Treat the reported tier as informational, not proof of the served tier. The summary gives the median and range for first-text latency, generation time, and output tokens per second. First-text latency starts when Fetch sends the Responses request, after credential checks. Generation time runs between the arrivals of the chunks carrying the first nonempty text delta and the terminal event. The summary excludes inexact copies, samples without a measurable generation interval, and responses without a confirmed zero reasoning token count. Rate-limit headers do not establish the quota cost per tier.

## Source

The credential store and OAuth flows follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth). The SSE protocol and model data follow the same pin: [Codex transport](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-codex-responses.ts), [Responses item and usage mapping](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-responses-shared.ts), [cache key limit](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-prompt-cache.ts), and [Codex catalog](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/catalog/providers/openai-codex.ts). See the [MIT license](LICENSE.pi). Harness does not depend on pi at runtime.
