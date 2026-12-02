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
4. If checks are pending, watch them: `gh pr checks --watch --fail-fast`.
5. If a GitHub Actions check failed, fetch logs with `gh run view <run-id> --log-failed`. Otherwise, return the check link and a concise next step.

## Output

- CI status (passed or failed).
- PR and check metadata.
- On failure: a concise failure excerpt or external check link, and the likely next step.
