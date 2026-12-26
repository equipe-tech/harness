# Harness agent contract

Read the nearest `AGENTS.md`, the relevant documentation, and the owning source before editing.
The [architecture](dev/docs/ARCHITECTURE.md) and accepted [ADRs](dev/docs/adr/README.md) define the system boundaries.
Read only the documents that the task needs.

## Workspace

- `apps/*` and `packages/*` form the active workspace.
- `repos/` holds read-only references pinned in `repos.json`. Never import from it.
- `dev/` holds developer scripts and developer documentation.
- `equipe-tech/serra-corretora` is the pattern reference for tooling, rules, and documentation.
- Update the architecture when a change alters components, responsibilities, or flows.
- Use the terms in [GLOSSARY.md](GLOSSARY.md). Call Claude and Codex providers, never harnesses.
- `pingdotgg/t3code` and `stablyai/orca` are design references, pinned by commit in the architecture. Never copy their code without checking its license and recording the source.

## Where to read

| Need | Source |
| --- | --- |
| Domain vocabulary | [GLOSSARY.md](GLOSSARY.md) |
| Components, flows, and decisions | [Architecture](dev/docs/ARCHITECTURE.md) |
| Setup and everyday commands | [Getting started](dev/docs/GETTING_STARTED.md) |
| Checks, hooks, and CI | [Tooling](dev/docs/TOOLING.md) |
| Pull request review rules | [REVIEW.md](REVIEW.md) |
| Test strategy and regression proof | [Testing philosophy](dev/docs/TESTING_PHILOSOPHY.md) |
| Code conventions | [Coding standards](dev/docs/CODING_STANDARDS.md) |
| Effect services and composition | [Effect](dev/docs/best_practices/effect.md) |
| Effect UI components | [Effect UI](dev/docs/best_practices/effect-ui.md) |
| Interactive writes, live updates, and rendering budgets | [Interaction performance](dev/docs/best_practices/effect-ui.md#interaction-performance) |
| Automated lint policy | [Lint policy](dev/docs/best_practices/lint-policy.md) |
| Live system procedures | [Runbooks](dev/docs/runbooks/README.md) |
| Documentation placement and style | [Developer documentation](dev/docs/README.md) |

## Repository skills

- Use `testing` to choose test layers and write deterministic regression proof.
- Use `ci-watcher` to monitor branch CI results.
- Use `fix-ci` to diagnose and fix failed checks when requested.

Skills live in `.agents/skills`. `.claude/skills` points to the same source.

## Code and language

- Use English for identifiers, file names, types, domain values, and developer documentation.
- Name production modules after the concrete concept they own. Never create generic `utils`, `helpers`, `common`, or `misc` modules.
- Reuse or generalize existing logic before creating a parallel implementation.
- Lint rejects a function with a complexity above 10 and a file above 500 lines. Use a lookup table or a named function before a branch goes past the limit.
- When a file reaches the line limit, move one responsibility into a named module. Never compress statements to fit.
- Export a name only when another file imports it. `bun run verify` rejects unimported exports and duplicate function declarations.
- Never write code comments without an explicit request. `landmines/no-comments` enforces this.
- Use a plain hyphen, never an em dash.

## Effect v4 and Effect UI

The workspace follows stable Effect v4 releases. The root catalog pins the exact installed version.
Effect UI ships inside `effect` as `effect/ui`, `effect/ui/html`, `effect/ui/kit`, and their `testing` entries.
Every Effect UI module is marked `@stability unstable`.
Treat installed dependencies as the authority on available APIs.
Before writing a helper, parser, or manual cache, search the installed Effect for an equivalent API.
Run `bun run repos:sync` to read the pinned Effect source, `LLMS.md`, and the Effect UI guides under `repos/effect/ai-docs/src/90_ui/`.
When upgrading Effect, read the release notes, update the `repos.json` pin, and assess new APIs against the existing code.

## Interaction changes

- For an editor, picker, mutation, live view, or virtualized list, follow the [interaction rules](dev/docs/best_practices/effect-ui.md#interaction-performance). Check immediate input, reversals, and stale replies before optimizing elapsed time.
- Keep the last edit and the user's target authoritative. Never use a timer to sequence submission, silently reuse another scope's query result, or report a pending operation as complete.
- For performance claims, compare the same fixture and event boundaries before and after. Separate first feedback, confirmed state, and background work. Keep timings out of test assertions.

## Verification and authorization

- Do not add tests by default. Add a test only when it fails if the change is reverted, hardcodes expected values, and runs at the cheapest layer owning the behavior.
- Local tests use controlled fixtures or disposable infrastructure and never require production.
- While iterating, run only the focused file or check you touched (`bun test ./<file>`).
- When finished editing, run `bun run fix`, then `bun run verify` and `bun run test`. Fix failures from the change without asking between steps.
- Run a check on its own, never through `| tail`, `| head` or `| grep`. A pipe replaces the exit code of the check with its own. The tool already limits long output.
- Every push to a pull request starts CI and can start a new automated review. The work is not finished while either is pending. Wait for both, then fix or answer what they report. Do this after opening a pull request and after every later push, without being asked.
- After pushing a fix for a review finding, reply on its thread with the commit that fixes it. The automated review does not approve while a finding has no answer.
- To wait for CI, a coordinator uses `watch` with `kind: "pullRequest"` and `until: "checks"`, then ends its turn. If its `watch` tool does not offer that kind, it runs `gh pr checks <number> --watch --fail-fast` through `background_command` with `completion: "resume"` and a timeout instead. A worker with a shell waits with `write_stdin`. Never poll with `sleep`.
- Read CI failures with `gh run view <id> --log-failed`.
- Report blocked or failed checks exactly. Never call them green.
- Deploys, external publication, and production data operations require specific authorization.
- Keep verification evidence, logs, receipts, and benchmarks in the pull request or the issue.
- Never create `docs/verification`, `docs/evidence`, or per-ticket reports. Version only tests, runbooks, and tools for continued use.

## References and Git

- `repos.json` pins reference sources and commits. Run `bun run repos:sync` when those references are needed.
- `next` is the default branch and receives development.
- Name branches `<type>/<short-description>`.
- Use Conventional Commits. Keep the header and every line of the body at 100 characters or less.
- Every `TODO`, `FIXME`, or `HACK` must reference an issue as `#nnn`.
- Stage exact paths. Preserve changes from the user or another agent.
- Never bypass hooks or commit with a red gate.
- Never edit `CHANGELOG.md` manually.
