# Claude provider

Run `const claude = yield* makeClaudeLayers()` with `BunServices.layer` from `@effect/platform-bun`. The returned factory builds a `ModelProvider` layer for the Claude Code CLI with `claude(cwd)`. It requires Claude Code 2.1.265 or later and a CLI sign-in. Harness does not access the sign-in credentials. The layer removes subscription overrides when it launches the CLI.

The application provides `ModelSettings` to `AgentLoop`. The static model catalog was checked against Claude Code 2.1.332 and uses the [`pi-claude-cli` thinking configuration](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/thinking-config.ts). The CLI resolves aliases, and the account and CLI version determine model availability. The minimum supported CLI, 2.1.265, may lack some models in the catalog. The Claude provider declares only `standard` speed.

Pass `cwd` to `makeClaudeLayers` to set the CLI working directory. It defaults to the current directory. Usage credits are not allowed by default. Pass `{ allowUsageCredits: true }` only when the user has opted in. The CLI reports an overage after the call, so the guard cannot prevent the first charge. If the report arrives after the provider sends a tool reply, the CLI can start one more charged call before the run stops.

The provider keeps at most one parked process per thread. Each provider keeps up to four idle processes, and the shared server pool keeps up to eight across working directories. A process awaiting tool results stays with its thread outside those idle limits. The provider evicts the least recently parked idle process when the pool fills and retires an unused process after an hour. When a parked process can continue, the provider checks for reported billing restrictions before sending tool results over the MCP control channel. When a process cannot continue, its replacement imports the committed history. Structured import requires CLI 2.1.292 or later. Signed thinking is replayed only to the concrete model that signed it. If structured import can preserve the history, the provider asks the CLI which model an alias selects for signed thinking. If the reply does not confirm a match, the provider replays thinking from retained assistant frames as text. If the CLI refuses structured import, the provider starts a new process and sends one labeled text message for a history without tool results. A refusal with tool results fails as `ProviderUnavailable`. The provider also uses labeled text when structured import would change the recorded tool arguments.

Structured import omits assistant frames that contain only thinking or blank text, regardless of the replay model. A retry without new input sends the original prompt live after such a cut. If new input follows the cut, the provider holds the original prompt and sends only the new input live. If the remaining history ends with assistant text, the provider sends `Continue.` as the live user message. On a later import, that continuation separates consecutive retained assistant frames so the API does not merge them. The provider does not store the continuation in the thread.

The provider sets a one-hour prompt cache TTL for the CLI and the imported history. If the environment selects five minutes through `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`, or `CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL=5m`, the provider uses five minutes for both. The layer reads these variables once from its `env` option and the `ConfigProvider`.

The CLI has 30 seconds to resolve the alias and 30 seconds to confirm each held history frame. If either wait expires without the expected reply, the provider retires the process and reports `InactivityTimeout`. The agent loop can retry with a fresh process and the same structured history. If the CLI exits while the provider waits for a reply, the provider reports `TransportFailed` instead.

## Accounts

The provider uses one CLI configuration directory per Claude account. The default directory of the CLI is the first account. Each added account has a directory under `~/.harness/claude-accounts/`. Pass `accountsDirectory` to `makeClaudeLayers` to use another parent directory.

`accounts` runs `claude auth status --json` in each configuration directory. `makeClaudeLayers({ cwd })` returns a factory that shares an idle session pool and a cache of up to 128 working directories. Management uses the factory's original directory. A project uses its own working directory. Concurrent listings in the same working directory share one scan. Title and branch suggestions use a separate session pool so a short naming request cannot evict a parked conversation.

Complete results stay cached for 30 seconds, including a verified empty list. An incomplete scan retries on the next listing. Each listing reads the current default. Adding or removing an account invalidates all lists. If a list lacks the selected account or a changed default, the provider refreshes that directory before the loop chooses another account. An explicit `--account` lookup refreshes the list in the thread directory. An incomplete lookup cannot override the selection.

When only the default CLI configuration exists and the input and settings leave the choice open, the loop can skip the list. The provider checks the sign-in at launch and emits `AccountBound` for the signed-in account. The loop commits the binding before model work starts. That check can fill a missing list for the same working directory. See [ADR-0078](../../dev/docs/adr/0078-bind-a-lone-claude-account-at-launch.md).

The account key is a hash of the organization ID and the email. The label is the email. The provider runs `claude auth status` for the first request of a run and before each new model process, including a fallback after a refused history import. Only a continuation on the same live process in the same run can skip the check, and only if `.claude.json` still names the bound account. The provider resolves a relative `CLAUDE_CONFIG_DIR` from the CLI working directory for the check, the metadata read and the model launch. See [ADR-0100](../../dev/docs/adr/0100-recheck-the-claude-account-when-it-changes.md).

Up to four launch checks run per provider and 16 across providers from the same factory. Requests in the same provider can share a pending check for the same configuration until the check starts. A missing entry or changed identity triggers a scan in that working directory. If the account is missing, a complete scan yields `AccountChanged`. An incomplete scan yields `AccountCheckFailed` if any sign-in check timed out or returned an unverifiable status. The loop retries that failure. Otherwise the incomplete scan yields `ProviderUnavailable`, for example when a directory cannot be inspected or the CLI cannot start. None of these failures starts a model process. For an added account, the provider sets `CLAUDE_CONFIG_DIR` to the verified directory. Changing accounts retires the parked process, and the replacement imports the committed history.

Manage the accounts from the repository root:

```sh
bun packages/provider-claude/scripts/accounts.ts list
bun packages/provider-claude/scripts/accounts.ts add
bun packages/provider-claude/scripts/accounts.ts remove <email or key>
```

`add` creates a configuration directory and runs `claude auth login --claudeai` in it. Sign in with another account than the existing ones. `remove` signs the CLI out of the directory of that account and deletes the directory. The default account follows the CLI sign-in. Run `claude auth logout` to remove it.

## Subscription usage

A usage refresh carries a probe for each verified configuration from its own listing. A failed configuration cannot force another scan during the same refresh. A direct `probeUsage(account)` call finds the configuration from the working directory list. Both reuse a compatible CLI version for ten minutes. Each probe starts a separate stream-json process with hooks, tools, MCP servers, and session persistence disabled. It sends only `initialize` and `get_usage`, with `skip_behaviors` to avoid scanning transcripts. Before `get_usage`, the `initialize` reply must name the selected email, and a reply with another organization name is rejected. Only an organization ID proves the account, so without one the probe also waits for the sign-in read that starts alongside the CLI process. After a report with account data, the probe reads the sign-in once more and discards the report if the account changed. It never sends a prompt or uses a parked session. Plan windows prefer `utilization_precise`, so they round like live observations. The entire check has a 15-second deadline, and the `ClaudeUsage.probe` span records the failing stage.

The probe reports plan windows, including model-specific weekly limits, and the intersection of CLI effort levels with the active model catalog. If the sign-in changes, the provider discards the report. Failed probes return a health status without CLI error text. During a model request, the provider still reads `unifiedWindows` and fills a missing window from the top-level rate limit without replacing a valid unified observation.

## Tool exchange

The agent loop starts a tool when its block closes. The CLI asks for each result through an in-band MCP `tools/call`, one request at a time.

- The provider sends a result only in reply to the matching `tools/call`. The CLI ignores a result that arrives before its request.
- The provider does not wait for every `tools/call` before it replies to the first one.
- A tool response ends when both `message_stop` and the first matching `tools/call` arrive, in either order. A response without a tool handoff ends at a successful `result`.
- The provider never waits for a `rate_limit_event`, because the CLI does not send one for every response.

## Failure reasons

On a failed result, the provider checks the CLI's terminal reason and API error code before the HTTP status. A subscription usage limit is `UsageLimitReached`, not `RateLimited`, even when the API returns HTTP 429. A connection failure is `TransportFailed`. A prompt that is too long is `ContextOverflow` and keeps the existing compaction path.

Without a matching code, HTTP 408 is `TransportFailed`, HTTP 429 is `RateLimited`, and HTTP 409 or a status of 500 or above is `ProviderFailed`. The Anthropic API client treats HTTP 409 as a retryable lock timeout. HTTP 401, 403, and 404 are `ProviderUnavailable`. Other 4xx statuses are `InvalidRequest`. An unclassified failure, including a result without any of these signals, remains `StreamFailed`. The existing usage-credits guard takes precedence.

The provider shows the first line of the CLI's result text, up to 300 characters, after the failure summary. For a subscription limit, that line can include the reset time. The CLI does not report `Retry-After` in its result.

When the API stream is cut, the CLI closes the cut message with `message_stop` but without a stop reason, then asks the model to continue on its own. The provider fails that response with `TransportFailed` and retires the process. It reports a content block as closed only after a later block starts or the `message_delta` carries the stop reason, so a cut block never reaches the history.

## Check the CLI protocol

Run the probe from the repository root with the signed-in `claude` CLI on `PATH`:

```sh
bun packages/provider-claude/scripts/probe.ts
```

The probe makes live requests to Claude Haiku. It prints JSON lines for tool timing, rate-limit reports, outstanding MCP requests, and interrupt recovery. Reuse time starts at the next user input. Fresh time includes process launch and history import. Both end at the first text delta. The probe is not part of CI or `bun run test`.

Use the failure probe to check which fields a CLI version reports:

```sh
claude --version
bun packages/provider-claude/scripts/failure-probe.ts
```

By default the probe runs the real CLI against a loopback server with fake credentials. It prints one JSON line per case with the CLI exit code, the server's model request count, and the result fields used to inspect the failure. Pass a case name such as `usage-limit` to run it alone. Pass `dead-proxy` to check connection failure, or `unknown-model` to send a live request for an invalid model with the CLI's sign-in. The probe marks loopback cases with no model requests as invalid and exits nonzero if any case is invalid. The failure probe is not part of CI or `bun run test`.

Use the import cache probe to check the cache markers a CLI version sends after a history import:

```sh
bun packages/provider-claude/scripts/import-cache-probe.ts
```

The probe launches the real CLI against a loopback server with a fake API key. The server returns HTTP 400 on requests with more than four markers. Each case must complete and send a marker on the held assistant answer in the accepted request. The probe reports the HTTP status and time since the first request for each attempt. It reports marker paths only for requests that pass authentication. It does not measure cache hits.

- `default` checks the one-hour TTL.
- `five-minutes` checks the TTL selected by `FORCE_PROMPT_CACHING_5M`.
- `second-message-marker` seeds the `tengu_basalt_spur` flag in a temporary CLI config. On Claude Code 2.1.337, the CLI sends five markers and gets two HTTP 400 responses. The CLI then drops its extra marker on the held user question and completes with four markers. It keeps the provider's marker on the held assistant answer.

Pass a case name to run it alone. The probe exits nonzero if a case fails. It is not part of CI or `bun run test`.

Use the import parity probe to check that a new process repeats the requests of the process it replaces:

```sh
bun packages/provider-claude/scripts/import-parity-probe.ts
```

The probe runs the provider and the real CLI against a loopback server with a fake sign-in. It replaces the process after a live turn, during a tool call, and again after a live turn. It ignores cache markers and the billing header, and exits nonzero if a request does not start with the messages, system prompt and tools of the previous one. Run it after a CLI update. A failure means that imports rewrite the prompt cache, and the reminder text in [`account-reminder.ts`](src/account-reminder.ts) is the first thing to compare. It is not part of CI or `bun run test`.

## Source

The launch settings, stream-json frames, in-band MCP, and replay behavior are adapted from [`pi-claude-cli` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/tree/b4102609d865b688cb2885e0c7dd73a3206f9b67) by Rebecca Chernoff. See the [MIT license](LICENSE.pi-claude-cli). Harness does not depend on pi at runtime.
