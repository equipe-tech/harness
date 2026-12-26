---
name: fix-ci
description: Find failing PR checks, inspect their logs, and apply focused fixes until CI is green. Use when a branch or PR has failing CI and the user says "fix CI", "checks are red", "get this green", or "why is the build failing". Pairs with ci-watcher, which only watches and reports.
---

# Fix CI

Diagnose the first actionable failure, fix it minimally, push, re-check, and repeat.

## Workflow

1. Survey checks with `gh pr checks --json name,bucket,state,workflow,link`. `gh pr checks` is the source of truth for overall CI state.
2. For a failed GitHub Actions check, pull logs with `gh run view <run-id> --log-failed`. Extract the root error, not just the final exit code.
3. Reproduce locally with the same command, usually `bun run verify` or `bun test ./<file>`.
4. Apply the smallest safe fix for one actionable failure.
5. Push and wait for the new checks. Start `tools.watch` with `kind: "pullRequest"`, `until: "checks"`, the number, and a timeout in seconds, then end the turn. If the `watch` tool does not offer that kind, start `gh pr checks <number> --watch --fail-fast` with `tools.background_command`, `completion: "resume"`, and a timeout instead. A worker cannot use `resume`. With a shell, it runs the command with `exec_command` and collects it with `write_stdin`. A read-only worker has no shell, so it reports that it cannot check CI. After the exit, read the checks again as JSON. If the command ended because no check is registered yet, wait once more with `sleep 60; ` before the same command. If there is still none, stop and report that CI has not started. Otherwise, repeat until all checks pass.

## Guardrails

- Fix one actionable failure at a time. Do not batch speculative changes.
- Never disable, skip, or loosen a check to force green without flagging it to the user.
- Record each fixed test failure in the [failure ledger](../../../dev/docs/TESTING_PHILOSOPHY.md#failure-ledger).

## Output

- Primary failing job and root error.
- Fixes applied, in iteration order.
- Current CI status and next action.
