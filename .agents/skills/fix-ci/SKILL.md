---
name: fix-ci
description: Diagnose and fix the failing checks of a pull request. Use when the user asks about red or failing CI, or when a check fails after your own push.
---

# Fix CI

The goal is a pull request whose checks pass for the right reason.

- Start from `gh pr checks --json name,bucket,state,workflow,link`. A GitHub Actions run has its logs in `gh run view <run-id> --log-failed`. Any other check has them behind its link, so say so if you cannot read them. Look for the first real error, because later failures often follow from it.
- Reproduce it with the smallest local command before you change code. If it only fails in CI, say what differs there.
- Fix the cause. Several understood fixes can share one push, since each push restarts CI and the review. Leave guesses out of it.
- A check stays as strict as it was unless the user agrees to change it.
- Record each fixed test failure in the [failure ledger](../../../dev/docs/TESTING_PHILOSOPHY.md#failure-ledger).
- After a push, wait for the new checks and read their result. Checks can take a moment to register, so when `gh` finds none, look again after about a minute before you report that CI has not started.

Report the root cause, the fix and the state of the checks.
