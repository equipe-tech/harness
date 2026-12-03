# Codex provider

`codexLayerBun` provides `ModelProvider` through the ChatGPT Responses endpoint. Compose it with `claudeLayer()` using `modelRouterLayer([claudeLayer(), codexLayerBun])`. Supply `BunServices.layer` for Claude. The router selects a provider by model ID and rejects unsupported thinking levels and speeds before sending a request. Provider requests currently carry text, not images.

`ModelSettings.speed` is `standard`, `fast`, or `ultrafast`. Standard omits `service_tier`. Every model in the static Codex catalog declares Fast, which sends `service_tier: "priority"`. Only `gpt-6.2-sol` declares Ultrafast, which sends `service_tier: "ultrafast"`. Harness does not substitute a different speed. Model and tier access depend on the signed-in account. The backend can report `default` for an accepted Fast request and can serve another tier to an account without Ultrafast access.

Codex sends the system prompt as the first `developer` input item and replays the committed history with `store: false` and a stable `prompt_cache_key` per thread. It sends a reasoning signature only to the model that produced it. It replays other reasoning as text and preserves tool call IDs.

A tool call is available when its SSE output item closes. At the output limit, the provider keeps closed text but discards unfinished tool calls. Unknown item and content part types are skipped. If a successful terminal event has no usage, the provider returns zero usage counters. An unfinished turn with no replayable items fails instead of repeating the same request. The request fails if response headers take more than 30 seconds or the stream sends no events for two minutes. An interrupt aborts the request.

HTTP 401 forces one credential refresh and at most one retry on the same ChatGPT account. HTTP 429 and usage limits return `RateLimited`. If the plan does not include Codex, the provider returns `ProviderUnavailable`.

`ChatGptAuth.layerBun` provides ChatGPT sign-in and access token refresh through the OS credential store. `credential` returns a redacted access token and an account ID for the Codex provider. Keep one auth layer per running provider so concurrent requests share refreshes. `status` reads the saved account and expiry without refreshing. `signOut` removes the local credential without ending the ChatGPT browser session.

Tests compose `ChatGptAuth.layerWithCallbackPort(0)` with `CredentialStore.layerMemory()` and a local OAuth HTTP fake. Port `0` lets the OS assign a free loopback port. The production layer uses port 1455.

## Sign in for development

Run this command at the repository root, then open the printed URL in your browser:

```sh
bun packages/provider-codex/scripts/sign-in.ts sign-in
```

If the browser cannot reach port 1455 on the machine running Harness, use `device` instead. Enable device code authorization in your ChatGPT security settings first. Both commands need an available OS credential store on the machine running Harness.

Use `status` to show the saved account ID and access token expiry. Use `sign-out` to remove the credential. The script does not make model requests and does not run in CI.

## Probe the ChatGPT backend

Run the probe with a stored sign-in. It makes two two-turn cache and tool checks each on GPT-6.2 Sol and GPT-6 Luna, the lowest-priced model in the pinned catalog. On GPT-6 Luna, it checks the first request's Fetch abort signal before replaying a Claude-shaped history. It does not run in CI.

```sh
bun packages/provider-codex/scripts/probe.ts
```

GPT-6.2 and later place top-level `instructions` after the growing input, as documented by pi. The leading `developer` item keeps the system prompt in the shared prefix. With a prefix above the 1,024-token cache minimum, both tested models reused it over SSE without WebSocket continuation. Warm misses still occurred with an unchanged prefix and cache key. The backend did not report cache writes or explain the misses.

Replaying the backend's assistant message `id` and `phase: final_answer` did not improve cache reuse in a separate test on either model. The provider does not store those fields. The backend accepted `originator: harness`, and the probe recovered the tool result from a Claude-shaped history after interrupt. See [PR #8](https://github.com/equipe-tech/harness/pull/8#evidence) for the individual runs.

The probe reports how many responses included a credit balance. It reports the change as `unknown` unless it can compare at least two samples. The backend does not report per-response charges. The provider does not apply the Claude usage-credits guard to Codex. The probe does not print balances, credentials, or turn state.

To check speed tiers, run `bun packages/provider-codex/scripts/probe.ts speed`. It sends the same prompt to GPT-6.2 Sol at standard, fast, and ultrafast, then requests ultrafast on GPT-6.2 Astra directly without the router. Each row reports the backend tier, HTTP status, timing, usage, and names of changed billing or rate-limit headers. Output tokens per second divides reported output usage by total request time. Standard and fast share the same prefix and cache key. One run does not establish a speedup or a cache hit rate.

## Source

The credential store and OAuth flows follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth). The SSE protocol and model data follow the same pin: [Codex transport](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-codex-responses.ts), [Responses item and usage mapping](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-responses-shared.ts), [cache key limit](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-prompt-cache.ts), and [Codex catalog](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/catalog/providers/openai-codex.ts). See the [MIT license](LICENSE.pi). Harness does not depend on pi at runtime.
