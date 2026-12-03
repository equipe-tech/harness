# Codex provider

`codexLayerBun` provides `ModelProvider` through the ChatGPT Responses endpoint. Compose it with `claudeLayer()` using `modelRouterLayer([claudeLayer(), codexLayerBun])`. Supply `BunServices.layer` for Claude. The router selects a provider by model ID and rejects unsupported thinking levels before sending a request. The catalog is static. Access to individual models still depends on the signed-in account.

Codex sends the committed history on every request with `store: false` and a stable `prompt_cache_key` per thread. It sends a reasoning signature only to the model that produced it. It replays other reasoning as text and preserves tool call IDs. A tool call is available when its SSE output item closes. An interrupt aborts the request. HTTP 401 forces one credential refresh and one retry on the same ChatGPT account. HTTP 429 and plan-limit errors return `RateLimited`.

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

Run the probe with a stored sign-in. It makes four live requests to GPT-6 Luna, the lowest-priced model in the pinned catalog. It does not run in CI.

```sh
bun packages/provider-codex/scripts/probe.ts
```

Two runs each sent 3,150 input tokens on the first turn and 3,176 on the second. The first turn read 0 cached tokens on both runs. Each run used a fresh thread and a unique prefix. The second turn read 2,944 cached tokens on one run and 0 on the other. The prefix was above the 1,024-token cache minimum, and both turns carried the same cache key. The backend did not explain the warm miss or report any cache writes. SSE can reuse the prefix, so the provider does not need a WebSocket continuation to get a cache hit.

Tool item close preceded response end by 5.82 ms and 10.65 ms. The first text delta on the next request after an interrupt took 717.82 ms and 886.81 ms. These are single samples per run, not estimates of typical latency. Both next requests returned the tool result from a Claude-shaped history with the original `toolu_` ID and reasoning replayed as text.

The backend exposed `x-codex-credits-*` and quota headers. It reported the account balance, not a charge for a response. The balance did not change and no stream event reported a charge. The provider does not infer a charge from an account-level balance or apply the Claude usage-credits guard to Codex. The probe reports header names and balance changes without printing the balance, credentials, or turn state.

## Source

The credential store and OAuth flows follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth). The SSE protocol and model data follow the same pin: [Codex transport](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-codex-responses.ts), [Responses item and usage mapping](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-responses-shared.ts), [cache key limit](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/api/openai-prompt-cache.ts), and [Codex catalog](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/catalog/providers/openai-codex.ts). See the [MIT license](LICENSE.pi). Harness does not depend on pi at runtime.
