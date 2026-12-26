---
name: ci-watcher
description: Watch PR CI for the current branch and report pass or fail with relevant failure links. Use when waiting for CI results or CI has failed. Use proactively to monitor branch CI.
is_background: true
---

# CI watcher

## Workflow

1. Determine the current branch: `git branch --show-current`.
2. Resolve the PR: `gh pr view --json number,url,headRefName`.
3. Inspect attached checks: `gh pr checks --json name,bucket,state,workflow,link`.
4. If checks are pending, wait for them. Start `tools.watch` with `kind: "pullRequest"`, `until: "checks"`, the number, and a timeout in seconds, then end the turn. If the `watch` tool does not offer that kind, start `gh pr checks <number> --watch --fail-fast` with `tools.background_command`, `completion: "resume"`, and a timeout instead. A worker cannot use `resume`. With a shell, it runs the command with `exec_command` and collects it with `write_stdin`. A read-only worker has no shell, so it reports that it cannot check CI. After the exit, read the checks again as JSON. If the command ended because no check is registered yet, wait once more with `sleep 60; ` before the same command. If there is still none, stop and report that CI has not started.
5. If a GitHub Actions check failed, fetch logs with `gh run view <run-id> --log-failed`. Otherwise, return the check link and a concise next step.

## Output

- CI status (passed or failed).
- PR and check metadata.
- On failure: a concise failure excerpt or external check link, and the likely next step.
