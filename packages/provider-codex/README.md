# Codex provider

`codexLayerBun` provides `ModelProvider` through the ChatGPT Responses endpoint. Compose it with `claudeLayer()` using `modelRouterLayer([claudeLayer(), codexLayerBun])`. Supply `BunServices.layer` for Claude. The router selects a provider by model ID and rejects unsupported thinking levels before sending a request. The catalog is static. Access to individual models still depends on the signed-in account.

Codex sends the system prompt as the first `developer` input item and replays the committed history with `store: false` and a stable `prompt_cache_key` per thread. It sends a reasoning signature only to the model that produced it. It replays other reasoning as text and preserves tool call IDs.

A tool call is available when its SSE output item closes. Unknown item and content part types are skipped. If the terminal event has no usage, the provider returns zero usage counters. The request fails if response headers take more than 30 seconds or the stream sends no events for two minutes. An interrupt aborts the request.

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

Run the probe with a stored sign-in. It makes two two-turn cache and tool checks each on GPT-6.2 Sol and GPT-6 Luna, the lowest-priced model in the pinned catalog. It also checks interrupt and cross-provider replay on GPT-6 Luna. It does not run in CI.

```sh
bun packages/provider-codex/scripts/probe.ts
```

Each cache check used a fresh thread and a unique system prompt. The first turn sent 3,134 to 3,141 input tokens, above the 1,024-token cache minimum. The second turn kept the prompt and key and appended the tool exchange. Each pair below lists cached input tokens on turn 1 and turn 2.

| Prompt placement | GPT-6.2 Sol | GPT-6 Luna |
| --- | --- | --- |
| Top-level `instructions`, `originator: pi` | 0 / 0, 0 / 0 | 0 / 2,944, 0 / 2,944 |
| Leading `developer` item, first probe | 0 / 2,816, 0 / 0 | 0 / 0, 0 / 2,944 |
| Leading `developer` item, repeat probe | 0 / 0, 0 / 2,816 | 0 / 2,944, 0 / 2,944 |

GPT-6.2 and later place top-level `instructions` after the growing input, as documented by pi. The leading `developer` item keeps the system prompt in the shared prefix. Both models reused the prefix over SSE without WebSocket continuation. The backend did not report cache writes or explain the warm misses. A prior GPT-6 Luna run with `instructions` also missed on both turns despite a byte-identical prefix and the same key. Cache hits are not guaranteed.

A separate two-turn check replayed a real assistant message with and without the backend's `id` and `phase: final_answer`, with three fresh threads per variant on each model. Without those fields, both models read 2,944 cached tokens on every second turn. With the fields, both models read 2,944, 2,944, and 0. All first turns read 0. Preserving those fields did not improve cache reuse in this check, so the provider does not store them.

The backend accepted `originator: harness` on all ten requests in each probe using the leading `developer` item. The repeat probe also returned the tool result from a Claude-shaped history after interrupt, with the original `toolu_` ID and reasoning replayed as text.

The account's credit balance stayed unchanged across the probe's requests. That suggests the probe did not draw on usage credits, but the backend did not report per-response charges. The provider does not apply the Claude usage-credits guard to Codex. The probe prints header names and balance changes, not the balance, credentials, or turn state.

## Source

The credential store and OAuth flows follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth). The SSE protocol and model data follow the same pin: [Codex transport](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-codex-responses.ts), [Responses item and usage mapping](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-responses-shared.ts), [cache key limit](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-prompt-cache.ts), and [Codex catalog](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/catalog/providers/openai-codex.ts). See the [MIT license](LICENSE.pi). Harness does not depend on pi at runtime.
