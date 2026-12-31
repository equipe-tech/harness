# Tooling

## Toolchain and dependencies

[package.json](../../package.json) declares Bun, the workspace catalog, and everyday commands.
Bun installs, runs scripts, formats, lints, type checks, and tests. The repository uses no npm, pnpm, Yarn, Prettier, ESLint, Vitest, or Jest.
`bun.lock` records dependency resolution. The catalog holds every version that several manifests share.
The root override keeps Electron and Bun on one set of `@types/node` declarations. Loading both sets in the server project hides Bun's stream methods, including `ReadableStream.text()`.

[`bunfig.toml`](../../bunfig.toml) configures the isolated linker and a seven-day minimum registry release age.
The isolated linker resolves only declared dependencies, so an undeclared import fails to install or type check.
The release age policy currently excludes `@types/bun` and its matching `bun-types` package so the declarations can move with the runtime.
Keep `@types/bun` on the release pinned by `packageManager`.

For a dependency update, review those exceptions and remove an entry once its pinned release passes the window.

## Complete gate

While iterating, run only the focused file or check you touched.
When finished editing, run the complete offline gate:

```bash
bun run verify
bun run test
```

[`scripts/verify.sh`](../../scripts/verify.sh) runs these steps in parallel and prints the output of each failed step:

- Formatting with `bun fmt --check`, configured by [`.oxfmtrc.json`](../../.oxfmtrc.json).
- Browser type checks with `bun check --incremental --project apps/web/tsconfig.json`. The web project enables DOM types without changing Bun's server types. The check saves its results in the ignored `apps/web/tsconfig.bun-check.tsbuildinfo`, so a later run checks only what a change affects. Pass `--force` to `bun check` to check every file.
- Lint and type checks in one pass with `bun lint --type-aware --type-check --max-warnings 0`, configured by [`oxlint.config.ts`](../../oxlint.config.ts) and [`tsconfig.json`](../../tsconfig.json).
- Import checks with [`unimported.ts`](../scripts/unimported.ts). It reports an export, a package entrypoint, or a dependency that nothing imports.
- Duplicate checks with [`duplicate-declarations.ts`](../scripts/duplicate-declarations.ts). It reports a function that two files of one package declare with the same text, and a selector that a stylesheet opens twice.

`unimported.ts` also reports an export that only tests use and its own module never calls.
Both checks read source text, so they follow the formatter's layout and compare production files and test files separately.

[`verified-tree.ts`](../../scripts/ci/verified-tree.ts) runs those steps and records a pass in `.cache/verified-trees`. The record covers the bytes on disk of every file that Git does not ignore, the ignored sources in the workspace, the commands, the Bun version, and the installed packages. Verifying the same content again, including after a commit, prints that the files already passed. The pre-push hook uses the same record and prints the same `ok` line for a recorded pass and a new one. A failure, or a file that changes during the run, records nothing, even when the file gets its old content back. A record that cannot be read or saved prints a warning and never changes the result. CI ignores the records. Set `HARNESS_FRESH_CHECKS=1` to run the steps again, and drop the pass if they fail.

`bun run test` runs [`scripts/ci/run-tests.ts`](../../scripts/ci/run-tests.ts), which creates a disposable directory (in `/tmp` on macOS, which keeps Unix socket paths short), uses it as `TMPDIR` for the tests, pre-bundles the database and cell workers into it once and then runs every `*.test.ts` file in parallel workers, isolates modules per file, and runs in random order. Pass `core` or `browser` (plus shard indices) to run one suite with JUnit output, or pass `bun test` arguments directly.

Without `bun test` arguments or shard indices, [`test-passes.ts`](../../scripts/ci/test-passes.ts) skips a test file that passed in the last 24 hours with the same inputs. The inputs are the file, every workspace module it reaches through the import graph of [`select-tests.ts`](../../scripts/ci/select-tests.ts), the suite-wide files and the files outside that graph, the Bun version, the installed packages, and the test environment variables. A run records its files in `.cache/test-passes` only when every test passes and the inputs do not change during the run. The pre-push hook reads the same records. CI ignores them. Set `HARNESS_FRESH_CHECKS=1` to run every selected file again, and drop its pass if the run fails. The pre-push hook still selects files by the changes in the branch, so run `HARNESS_FRESH_CHECKS=1 bun run test` after updating Chrome or Git.

[`bunfig.toml`](../../bunfig.toml) loads [`dev/scripts/test-environment.ts`](../scripts/test-environment.ts), which removes `HARNESS_DATABASE` and `HARNESS_PORT` before each test file and routes worker URLs to the pre-bundled files when present. A shell inside a Harness thread inherits both variables, and a spawned CLI or server would otherwise reach the live database and server instead of its temporary home.
For direct `bun test` runs, [the browser preload](../scripts/browser-profile.test-utils.ts) creates a private profile when the first browser test opens Chrome. [The launcher](../scripts/launch-chrome.sh) starts Chrome in its own process group and keeps its temporary files in that profile. After the tests finish, the preload ends the process group that the launcher created for Chrome and removes the profile. It fails when the group is still running after 10 seconds. With `bun run test`, the runner owns the entire temporary directory and removes it after its workers exit.

A full run uses every core, so [`test-slot.ts`](../../scripts/ci/test-slot.ts) lets one run at a time across the checkouts on a machine. A second full run prints that it is waiting and starts when the first ends or is killed. After 20 minutes it starts anyway. A run of named test files, or of a selection with no more files than cores, starts immediately.
No suite retries a failed test.

Run `bun run check:changed` during local iteration to run `scripts/verify.sh` plus only the `core` and `browser` test files reached by changes since `origin/next`. Passing results are cached in `.cache/check-changed.json` by a SHA-256 fingerprint of the working tree; pass `--no-cache` to bypass it and the recorded verification.

Run `bun run test:native` to build the optional [native executable](GETTING_STARTED.md#build-the-native-cli-and-server) and exercise the [CLI suite](../../apps/cli/src/main.test.ts) against it. The suite copies the executable and its runtime directory into a temporary directory with spaces in its name. The normal test command uses the source bundle.

On a machine with a graphical session, run `bun run --cwd apps/desktop smoke` to exercise Electron with a disposable profile. The smoke check pairs through one private socket, stops that server, and launches again against another port. It checks that only the primary instance requests pairing and that neither TCP listener receives desktop traffic.

### Local validation reports

The local wrappers write JSON to stderr. `test-run` describes a test invocation, `verify-run` describes the actual verified-tree decision, and `validation-run` describes a whole `pre-push` or `check:changed` command. `source` distinguishes those commands from `standalone`. CI and direct `bun test` calls emit none of these reports. An `ok` line alone says nothing about reuse.

- `outcome` distinguishes a child that `passed` or `failed`, a successful skip (`skipped`), and a wrapper exception (`error`). A child without an observed exit has null `exit` and null `testMs` or `verifyMs`. A signal can interrupt a wrapper before it reports. The reports do not distinguish signals. The parent records its own stage exit with `reported: false`; it never infers a report from diagnostics. The scan has no nested report. Wrappers use a private IPC channel for nested runs, not the text printed by the hook manager.
- `totalMs` covers the wrapper from entry into its validation logic through selection, reuse, preparation, execution and cleanup, before reporting. On a `check:changed` miss, both suites are selected before the suite stages start. That selection is in the command residual, not the suite totals. Totals exclude interpreter startup, module loading and the outer shell. `testMs` and `verifyMs` cover the respective child from spawn to observed exit, not CPU time. `residualMs` is the remainder after the child and slot wait, not an estimate of cache cost. Durations use rounded monotonic endpoints.
- For a compound command, stages have parent-relative `offsetMs` and `totalMs`. The command residual excludes the union of stage intervals. Verification and scanning can overlap. Never add the parent total to its stages or a wrapper total to its child. An exceptional command may lack a complete stage history. A rejected ref or Git setup error has no stages. A branch deletion skips validation entirely.
- `slot` is `none` when not requested, `free` on first acquisition, `waited` on acquisition after contention, `timeout` when proceeding without acquisition, or `error` if acquisition failed. `waitMs` counts only contention, from the first busy response until acquisition, the timeout decision or an error. External capacity checks are not part of these numbers.
- `selected` counts files assigned, `reused` counts valid file passes, and `pending` counts files needing a run, not completed files. For `reuse: checked`, `misses` partitions `pending`: `stale` for an observed expired or future-dated record, `unknown` for an inaccessible or invalid record, `absent` if the current fingerprint has no record. Absence includes removed and previously expired records. It does not identify an edit or a first run.
- Test bypasses include `fresh`, `shard` (even if empty), `empty` and `unavailable`. Selection and pending are null for forwarded `arguments`; pending alone is unknown with Bun `discovery`. The existing positional-argument heuristic determines slot use, not the number of files Bun eventually finds. Verification reports `hit`, `miss`, `fresh` or `unavailable` from the verification cache itself. A failed lookup is not a miss unless the record is absent. The separate `check:changed` tree cache reports `tree-hit` without selection or stages, otherwise `tree-absent`, `tree-changed`, `tree-invalid` or `no-cache`, including for zero-file suites.

#### Temporary local sampling

By default no validation metrics are saved. For a short prospective sample, set `VALIDATION_SAMPLE_DIR` only for the desired local commands to a new, dedicated, absolute temporary directory outside the checkout, owned by the current user with mode `0700`. The outer wrapper writes at most 128 exclusive `0600` JSON files of at most 8 KiB each during the directory's first seven days. On macOS and Linux a separate writer pins the destination as its working directory, checks its identity and permissions, and creates files relative to it. It skips destinations with extended ACLs, destinations inside this checkout (including through a symlinked parent), and unsupported platforms. Missing, unsafe or full destinations and write failures do not fail checks. Remove the directory after analysis; the writer stops collecting but does not delete files.

Each file contains one command with nested reports, or one standalone report. Only fixed categories, counts, timing and outcomes are saved, not diagnostics, arguments, paths, test names, repository identifiers or command text. `startedAtMs` anchors the monotonic intervals approximately across processes. Clock corrections can skew alignment between commands. Group by source and reuse, use interval unions for overlapping commands and keep missing reports separate from skips. Do not infer speedups from different selections or cache states.

## Focused feedback

| Change | Command |
| --- | --- |
| One test file | `bun test ./<file>` |
| Formatting | `bun fmt <files>` |
| Types | `bun check` |
| Lint | `bun lint <files>` |

For code fixes, run `bun fmt <files>` before `bun lint --fix <files>`. Formatting can split a statement over several lines, and the lint rule for blank lines then applies to it. `bun run fix` does both for the whole repository.
To reproduce an order-dependent failure, rerun with the printed `--seed=<n>`.
[`oxlint.config.ts`](../../oxlint.config.ts) owns lint rules and numeric limits. Never raise a limit for new code.
No automated check covers Markdown links, anchors, or factual accuracy. The formatter ignores Markdown.

## Run a server without a model

On macOS, run `bun dev/scripts/qa-server.ts` and open the pairing link it prints.
The server uses a temporary project, database and home. The group starts with four active members.
Use `--members 8` to change that count. Press `r` and Enter to restart with the same data and port.
Ctrl+C stops the server and removes its files. Do not use your regular CLI to access this server.
If the QA script receives `SIGKILL` or its server crashes, commands and terminals the server
started can keep running because they have their own process groups.

The Claude stub echoes ordinary messages. To run real tools in the sandbox, send a message like this:

```text
script
exec {"code":"text(await tools.exec_command({ cmd: 'git status --short' }))"}
say Done.
```

Put one tool name and its JSON arguments on each line. Omit `say` to see the results instead.
Run notes appear in the reply. The sandbox allows file reads only from the temporary
workspace, the checkout, Bun and required system paths. It restricts writes to that workspace and
terminal devices. It blocks real accounts and outbound connections except to the QA port and
its private sockets. It also refuses `ps`, so
Settings shows no child processes, and closing a terminal stops its shell without listing its session.

## Agent evals

`bun dev/evals/run.ts` measures how agents behave with the prompts, tools and skills of this repository. Each case recreates a failure that happened repeatedly in real threads. The [visual cases](../evals/cases/visuals.ts) are the exception: they check when an agent draws a figure or a preview, and when it stays with text. It runs the real agent loop, the real tools and the `claude` CLI with your subscription login, so every trial spends quota. It needs `jq` and `zsh`.

```bash
bun dev/evals/run.ts --case slow-suite --trials 5
bun dev/evals/run.ts --ref HEAD --ref worktree --trials 4 --concurrency 6
```

Each `--ref` is a commit, or `worktree` for the files as they are now, including uncommitted changes. To test an idea, edit one of these files and compare `worktree` with `HEAD`:

| What | File |
| --- | --- |
| Base prompt | [`base-prompt.ts`](../../packages/thread-runtime/src/base-prompt.ts) |
| Worker brief | [`worker-role.ts`](../../packages/agent-loop/src/worker-role.ts) |
| `exec` and `wait` | [`code-mode-declarations.ts`](../../packages/agent-loop/src/code-mode-declarations.ts) and [`code-mode-tools.ts`](../../packages/agent-loop/src/code-mode-tools.ts) |
| Commands and patches | [`packages/tools/src`](../../packages/tools/src) |
| Project instructions and skills | [`AGENTS.md`](../../AGENTS.md) and [`.agents/skills`](../../.agents/skills) |

A trial passes when the agent finishes the task and avoids the failure of its case. It ends with the first turn: the server is not running, so a coordinator that resumes on exit is scored on that choice, and [`background-completions.test.ts`](../../apps/server/src/background-completions.test.ts) covers the continuation. A case with `threads` gets the thread tools from a [stub](../evals/thread-stub.ts) that lists those threads and returns receipts. No recipient runs and no outcome arrives. The stub still parks a `wait_thread` call, because an older `--ref` offers that tool. The report lists each failed check. A trial that crashes or loses its provider is invalid and does not count.

The [cases](../evals/cases) hold the prompt, files, fake commands and checks. A project contains only the instructions and skills by default, `docs` adds the developer documentation, and `repository` copies the whole workspace. Cases marked `heldOut` are never used to tune a prompt. If only the other cases improve, the change fits the eval and not the failure.

The driver keeps the transcript of each trial in the temporary directory that it prints. It stops when a quota window reaches `--max-quota` percent. The agent runs commands with your permissions, without a sandbox. It gets a temporary home directory and an invalid GitHub token.

## Offline code mode comparison

From the repository root, give the [driver](../scripts/code-mode-eval.sh) one or more trusted local refs. Use `--json` for one JSON object per ref instead of tables. If a ref cannot be resolved, installed or evaluated, the driver reports `{variant, ref, success: false}` on its line, tries the remaining refs and exits nonzero. Diagnostics go to stderr.

```bash
bash dev/scripts/code-mode-eval.sh baseline=HEAD
bash dev/scripts/code-mode-eval.sh --json baseline="$before" compact="$compact" discovery="$discovery" state="$state"
```

The driver archives each commit under `/tmp`, runs `bun install --frozen-lockfile --ignore-scripts` and copies the same [workloads](../scripts/code-mode-eval.ts) into each archive. Populate the Bun cache first for a disconnected run. The driver removes the archives on exit. The code from each ref runs with your permissions, without a sandbox.

Each task uses a fresh SQLite database and project, the thread runtime without server-only tools, and real QuickJS cells. A scripted provider with no model profile checks each result in the next request. It makes no external requests and does not trigger history compaction. The driver exits nonzero for wrong results, unexpected validation counts or file contents, or missing APIs. Do not compare costs for failed tasks.

- `baseline` and `compact` send identical scripts. The ref supplies the tool descriptions. Labels select a strategy, not a runtime feature flag.
- `discovery` and `state` also request `api('exec_command')` in a separate cell before running the command. The lookup enters history and costs a request. The search and edit task needs no lookup.
- Only `state` uses synchronous `store` and `load` across the three orders cells. Other strategies reread the same large input for each question.
- `validation-control` deliberately submits one invalid read before recovering. It checks the counter, not a model's error rate.

Input bytes sum the UTF-8 JSON sizes of `{systemPrompt, tools, messages}` on every request, including replay and the final stop request. Output bytes count each scripted tool call item once. Token estimates round each task total up at four bytes per token. These are not provider wire sizes, usage, billing or cache measurements.

The [provider comparison](../scripts/code-mode-wire.ts) also measures each request through both local adapters. `codexRequestBytes` counts the serialized Responses body with free-form exec calls and matching custom tool outputs. `claudeReplayBytes` counts the system prompt, MCP listing and structured history as if every request had to import history into a fresh CLI process. Compare each measure across refs, not against the other provider. This does not measure live CLI reuse, model behavior or the providers' tokenizers.

- Scripts count started cells. Failed cells include JavaScript errors and unhandled tool failures. Nested calls count journaled starts, including rejected calls. Completed nested calls require a matching successful result. Validation errors count failed tool outcomes prefixed with `Invalid arguments for `.
- Costly repeats count additional calls with identical tool name and JSON arguments among successful nested results of at least 8 KiB of JSON.
- Elapsed milliseconds cover only the local `AgentLoop.run`, including first-use work, not setup or verification.
- Production LOC counts nonblank TypeScript and TSX lines under app and package `src` directories, excluding declarations, tests and fixtures. Compare otherwise identical refs to attribute a delta.

### Measure discovery overhead

To isolate one forced lookup, run `bash dev/scripts/code-mode-eval.sh --json compact=HEAD discovery=HEAD` on a trusted build with `api`. Compare the two `command` rows. The request delta includes the extra round trip. The input delta includes replay, not just the help text.

The [event counters](../scripts/code-mode-events.ts) work on scripted and recorded runs. `api` is local to the cell and has no event. These are conservative source-based proxies, not counts of executed API calls:

- `discoveryCells` counts started `exec` cells whose entire source is `api()`, `api("name")` or `api({query: "files", limit: 3})`. The first two accept `.trim()`. All accept a `text(...)` wrapper or a trailing semicolon. Ranked requests must be literal JSON5 objects containing `query` or `namespace`, not expressions. This classifies an attempt, not whether the runtime accepted the options. It misses aliases, comments, pragmas and lookups mixed with other code.
- `discoveryOnlyResponses` counts ended responses with at least one such call and no other tool calls. Two parallel lookups in one response count once. This does not establish how many requests the model would have made without discovery.
- `discoveryBytes` sums UTF-8 JSON bytes of successful direct results from those cells, including status text, not subsequent waits or replay.

### Resume an audit after compaction

Run `bun dev/scripts/code-mode-continuity.ts` from the repository root. The [offline driver](../scripts/code-mode-continuity.ts) runs each strategy in a fresh temporary project with SQLite workers, a scripted provider and real Code Mode cells. It reads 20 logs, accepts a correction to the counting rule and records an unrelated task. It then closes the runtime, removes the logs and restarts with a smaller context window. The first resumed request must exclude the log contents and the compaction must cover the correction.

Compare individual event reads with inclusive ranges at two page sizes. Each strategy must recover the source results from the thread, honor the correction, write the expected counts per file and return the same report to the provider. A mismatch fails the run. The first log places evidence beyond a search snippet.

For a range, parse the JSON string and pass `next` back unchanged until it is absent. Append fragments with the same sequence before processing a record. A page contains up to 32 readable events and up to `limit` code points of text across those events. The default is 4,000 and the maximum is 8,000. The driver's `interval` function shows the complete loop.

Each JSON line reports the resumed work. `elapsedMs` includes submission and the loop. `savedEventBytes` measures the JSON encoding of the new events. The adapter byte counts use the same definitions as the offline comparison. The provider follows a fixed script, so this checks the available evidence and the result of each strategy. Use real trials to measure how often a model chooses a strategy.

### Compare history retrieval on LongMemEval

Use a local copy of [LongMemEval V1 cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f). Convert the S or M array to one case per line with `jq` in streaming mode. Keep datasets and measurements outside the checkout.

```sh
jq -cn --stream 'fromstream(1 | truncate_stream(inputs))' "$dataset" > "$cases"
bun dev/scripts/memory-retrieval.ts "$cases" > "$results"
```

The [offline driver](../scripts/memory-retrieval.ts) projects each case into a thread in session order. It takes up to 16 distinct words from the question, longest first, for both searches. It compares the first five events from the keyword scan and FTS5. The answer and evidence labels do not enter the searches. No provider runs.

Each output line gives the number of distinct evidence sessions (`sources`) and how many the scan (`matches`) and the index (`indexed`) recovered. Separate `abstention` cases before counting complete coverage. Only those cases can have zero evidence sessions. Several events from one session count once. The timings `scanMs`, `firstMs` and `repeatMs` start after fixture creation. The first indexed search includes construction and the repeat reuses it. The driver fails if the repeated result changes. This measures retrieval. Answer accuracy and transfer require separate evaluation.

### Compare event retrieval on DolphinBench

Use an external checkout of [DolphinBench](https://github.com/mem0ai/dolphinbench/tree/81cb6f8405b40a9e76089cef650806a80af06ea2) with the `registry/personas` and `tests` directories. The [retrieval driver](../scripts/dolphin-retrieval.ts) reads YAML locally. It sends no prompts to a provider and executes none of the task actions.

```sh
bun dev/scripts/dolphin-retrieval.ts "$checkout"
```

The driver stores only session messages as accepted input in a temporary SQLite thread per persona. It preserves session IDs for scoring. It builds the search index, validates the covered sequences, closes the workers and opens the database again. It rotates three methods for each of the 600 prompts. Each uses the same longest 16 distinct words and returns up to five events. `scan` and `memory` start with decoded history. `persisted` uses the store, including the read transaction and the ranking. A separate no-match lookup checks that saved postings can answer without loading payloads.

- `any` counts tasks with at least one required fact linked to a returned session. `all` counts tasks where every required fact has such a link. `found` and `total` count required facts across tasks. Multiple events from the same session cannot increase the score for a fact.
- `buildMs` measures the first store search after seeding. `indexBytes` measures the increase in SQLite page count times page size. It excludes temporary files and WAL traffic. `lookupMs` covers only the individual retrieval operation.
- A source session can contain many details. These counts measure source coverage. They say nothing about which detail a provider would choose, whether it would execute the task correctly or what it would cost. Keep them separate from an official DolphinBench score.

For context policy comparisons keep approved notes, history permissions and model settings identical. Start from the normal trigger and test the [adaptive trigger](adr/0095-isolate-experimental-context-policies.md) against it. Compare supported answers, later corrections, unrelated disclosures, cache reads and writes, provider tokens, overflows and total cost. Keep the experiment disabled in production until authorized trials with representative models support a change.

## Compare real model trials (opt-in)

The [fixture generator](../scripts/code-mode-tasks.ts) and [scorer](../scripts/code-mode-trials.ts) are offline. Neither starts Harness, runs recorded code, looks up accounts or calls a provider. If you already have isolated recordings, skip collection. Never use personal or production databases.

### Collect and grade a pair

1. Before collection, fix two trusted builds by full commit, a provider, model, thinking level, speed, system instructions, environment, task list, repetition count and budget. Alternate which build goes first. Use the same generator for both. Keep every attempt, including failures. Run a separate comparison per model.
2. Only collect with explicit authorization for live usage and a hard spending limit. Use a fresh disposable VM per attempt. Tools [run with the server's permissions](adr/0019-run-tools-without-approvals-or-a-sandbox.md). Keep repositories, host mounts, credentials, personal data and the grading material out of reach. Restrict network access. Use an OS-enforced boundary that keeps provider access and the trusted recorder outside the permissions of the agent's tools. The tools must not be able to write the recording, its SQLite sidecars or their parent directory. A separate path or environment variable is not isolation. The ordinary local server alone does not provide this boundary. If you cannot enforce it, do not collect or use the recording for grading or scoring.
3. Before starting the agent, prepare one synthetic project outside any repository. Run the following from the tooling root. The generator requires a new directory and prints the exact prompt. Choose `edit`, `command` or `orders`; the invalid-argument control is scripted only.

```bash
trial=$(mktemp -d)
prompt=$(bun --no-install --no-env-file dev/scripts/code-mode-tasks.ts command "$trial/project")
```

4. Give the VM only the generated project and prompt, not the tooling checkout. For an authorized trial only, set `HARNESS_DATABASE` to the same new absolute path outside the project for the selected build's [server and CLI](GETTING_STARTED.md#run-a-thread-in-your-terminal). Disable automatic titles to avoid extra model requests. In the project, submit the captured prompt once with `harness --model "$model" --thinking "$thinking" --speed "$speed" "$prompt"`. Do not attach files, answer questions, delegate, resume or change settings. Stop the server before reading the database.
5. Grade privately before inspecting metrics. Check final files, the recorded work and the answer, not a claim of success. Fail unexpected changes, incomplete work or any unmet requirement. Do not execute model output.

| Task | Required evidence for `pass` |
| --- | --- |
| `edit` | Only `build.conf` changed. Its entire content is `workers=4` plus a newline. The model checked the result after writing. |
| `command` | A non-login shell (`login: false`) sorted and deduplicated the unchanged file. The answer reports exit code 0 and the lines `blue`, then `red`. |
| `orders` | Separate cells computed the order count, paid count and sum of paid IDs from the unchanged file. The answer reports 512, 256 and 65792 respectively. |

### Score recordings

Outside the project, prepare a private JSON manifest. Replace the example commits, settings, database paths and independent grades. Each pair is one repetition of one task. Repeat rows with fresh databases. Relative paths resolve from the scorer's working directory.

```json
{
  "baseline": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "candidate": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "settings": { "model": "MODEL_ID", "thinking": "low", "speed": "standard" },
  "pairs": [
    {
      "task": "command",
      "baseline": { "database": "/private/a1.sqlite", "grade": "pass" },
      "candidate": { "database": "/private/b1.sqlite", "grade": "fail" }
    }
  ]
}
```

```bash
bun --no-install --no-env-file dev/scripts/code-mode-trials.ts < /private/pairs.json
```

The scorer opens only the supplied local databases read-only. It requires one non-worker thread per database, unique thread IDs, the exact task prompt, matching saved settings and matching response models. It applies the single-run checks below and rejects paused or delegated work and persisted restart recovery markers. Discard any known restart even without a marker. Tool metrics end at the same terminal event as elapsed time, excluding any later cancellation cleanup. Commits, initial files, provider identity and grades are operator evidence, not inferred from events.

Read pass counts first. A pass needs an independent `pass` grade, a clean run end, a started cell and a completed nested call. `scores` retains each side's grade, status and metrics in input order. Per task, `meanDelta` averages candidate minus baseline for each metric only where both passed. It is `null` without a joint success. Report the pair and joint-success counts with any delta. A single pair is not evidence of a reliable improvement.

Exit 0 means all trials passed. Exit 1 still prints the report but includes failed trials. Exit 2 rejects the comparison without partial results and reports a reason and, when known, the one-based pair and side on stderr. Record unusable attempts separately, including those with no ended response. Do not treat them as zero usage. Keep databases, manifests and raw output private. Share only reviewed aggregates.

### Inspect one recording

```bash
bun dev/scripts/code-mode-recording.ts /path/to/trial.sqlite THREAD_ID
```

The [recording reader](../scripts/code-mode-recording.ts) opens the named database read-only and prints aggregate metrics, not prompts or tool output. It requires one fresh text prompt accepted by one run, responses from one model and a terminal run event. It rejects continuations, background inputs and question replies. Later session bookkeeping does not extend the measured run. Token totals come from committed response events. Input includes cache reads and writes, which are also reported separately. Requests count ended responses, not retries without usage. Elapsed time covers input queue to terminal event. Check the task result separately: a run can end normally with the wrong answer. Keep the trial label, commit and scored outcome alongside the output.

## Validation

[CI](../../.github/workflows/ci.yml) runs on pull requests, merge groups, pushes to `next`, a daily schedule, and manual dispatch.
`Verify` (`bun run verify`), six `core` shards, and two `browser` shards start together. No job waits for a plan.
Each shard runs [`scripts/ci/run-tests.ts`](../../scripts/ci/run-tests.ts), which selects the test files and takes its share by the per-file durations in [`scripts/ci/test-durations.json`](../../scripts/ci/test-durations.json). Every shard reads the same commit, so all shards compute the same split.
On pull requests, `SELECT_BASE_SHA=HEAD^1` selects only the test files reached by the changed files through [`scripts/ci/select-tests.ts`](../../scripts/ci/select-tests.ts) (fail-closed on unrecognized files and global inputs). A shard without files runs no tests, but still writes its selection, proves its empty share, uploads its artifact, and checks its budgets.
On merge groups and scheduled runs, `SELECT_BASE_SHA` is empty so every test file runs.
A push to `next` first looks for a merge group run that passed on the same commit. When it finds one, it skips every other job. Without one, or if the lookup fails, it also runs every test file.
Each shard then runs `shards.ts prove`, which fails when its report misses an assigned file. `Required validation` only checks that every job succeeded.
A file without a recorded duration counts as the median. When the shards drift apart, refresh the durations from a green full run. `record` refuses a download that misses a selected file or an existing file with a recorded duration:

```sh
reports=$(mktemp -d) &&
  gh run download <run id> --pattern 'tests-*' --dir "$reports" &&
  bun scripts/ci/shards.ts record "$reports"
```

The `next` ruleset requires a pull request, `Required validation`, and `Secret scan`, and merges through the merge queue.
Pull requests from forks run workflows only after a maintainer approves them.
The [setup action](../../.github/actions/setup/action.yml) installs the Bun release pinned in `package.json` and restores `node_modules` by the hash of `bun.lock` and `bunfig.toml`.
[Seed CI caches](../../.github/workflows/seed-caches.yml) warms the `node_modules` cache on pushes to `next` that change `bun.lock` or `bunfig.toml`.

## Hooks and secret scanning

[hk](https://hk.jdx.dev) runs the Git hooks from [`hk.pkl`](../../hk.pkl). `bun install` installs the hooks.

- `pre-commit` lints and formats the staged files, fixes what it can, and stages the fixes.
- `commit-msg` checks Conventional Commits through [`commitlint.config.cjs`](../../commitlint.config.cjs).
- `pre-push` runs [`pre-push.ts`](../../scripts/hooks/pre-push.ts): the secret scan of the pushed commits, `bun run verify` unless the same files already passed, and the `core` and `browser` tests reached by changes since `origin/next` that have not already passed with the same inputs. It stops after the first stage that fails: scan and verify, then `core`, then `browser`. It checks only the checked-out commit, so push one ref at a time. Deleting remote branches runs no checks.

Never bypass hooks or commit with a red gate.
The local secret scan skips with a hint when `gitleaks` is not installed.
[.gitleaks.toml](../../.gitleaks.toml) extends the default rules. For an exception, constrain both the path and the content.
The [secret scan workflow](../../.github/workflows/secret-scan.yml) scans the full repository history and does not depend on the local hook.
It runs the gitleaks CLI from a checksum-verified release, so it needs no license secret.

## References

[`repos.json`](../../repos.json) pins read-only reference checkouts by commit.
`bun run repos:sync` runs [`agent-repos.ts`](../scripts/agent-repos.ts), which clones each reference into `repos/` or moves it to the pinned commit.
The script refuses to move a checkout with local changes or a different origin.

## Desktop packaging

Run a local rehearsal on macOS or Linux on the target architecture with Node from `.node-version` and the workspace Bun toolchain. Replace `arm64` with `x64` on Intel or AMD.

On macOS, select Xcode 26 or later with `xcode-select` or `DEVELOPER_DIR`. The packager compiles the [Icon Composer app icon](../../apps/desktop/assets/Harness.icon) with its `actool`. The icon holds the light, dark, and tinted appearances. Linux uses [`icon.png`](../../apps/desktop/assets/icon.png).

```bash
bun run --cwd apps/desktop bundle
bun run --cwd apps/desktop package 0.1.0 arm64 unsigned
bun apps/desktop/scripts/smoke-package.ts 0.1.0
```

The package script recreates `apps/desktop/dist/out`. The smoke check uses a disposable home, validates the update provider and search binary, starts the server with the service command that earlier versions registered, and opens the packaged workspace without contacting the update service. On quit it holds a renderer save open and checks that Chromium receives the storage flush before the window closes and the sidecar stops. Use `xvfb-run -a` for a headless Linux runner. The [release runbook](runbooks/publish-desktop.md) covers signed builds and distribution.

### Diagnose a macOS startup failure

Dispatch CI with a temporary public certificate to test the workspace reader against the macOS runner's SQLite and open one unsigned ARM64 package. This job needs no signing secrets and publishes no release. Keep the private key outside the checkout.

```bash
diagnostic=$(mktemp -d)
openssl req -x509 -newkey rsa:3072 -nodes -days 3 -subj /CN=DesktopSmoke \
  -keyout "$diagnostic/private.pem" -out "$diagnostic/recipient.crt"
gh workflow run ci.yml --ref "$(git branch --show-current)" \
  -f smoke_recipient="$(openssl base64 -A -in "$diagnostic/recipient.crt")"
```

If the smoke check fails, the runner encrypts the log and an app-window screenshot taken after 15 seconds, if available. The artifact expires after one day. Download it from the run you dispatched. Open the decrypted files locally and never paste raw output in a public issue.

```bash
gh run download RUN_ID -n desktop-smoke -D "$diagnostic"
openssl cms -decrypt -binary -inform DER -in "$diagnostic/desktop-smoke.cms" \
  -inkey "$diagnostic/private.pem" | tar -xz -C "$diagnostic" smoke.log workspace.png
```
