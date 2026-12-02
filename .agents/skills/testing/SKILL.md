---
name: testing
description: "Write or change harness tests using risk-based layers and thin and fat classification. Use when adding a test, deciding whether a change needs proof, testing an Effect service or an Effect UI component, fixing a red test, or writing the PR test table."
---

# Testing

Read the [testing philosophy](../../../dev/docs/TESTING_PHILOSOPHY.md), [tooling](../../../dev/docs/TOOLING.md), and [Effect UI practices](../../../dev/docs/best_practices/effect-ui.md#testing).
This skill adds the agent workflow, not another source of commands or architecture.

## Rules that matter

1. Name the plausible defect, its impact, and the assertion that detects it before writing a test.
2. Classify every changed unit as thin or fat. Split mixed logic and wiring. Thin pass-through gets no test of its own.
3. Choose the cheapest layer that crosses the boundary owning the guarantee.
4. Assert observable state, values, typed errors, or rendered state. Compare errors by tag, code, or reason.
5. Never mock modules. Inject Effect Layers, faithful in-memory implementations, or fakes at external boundaries.
6. Control clocks and concurrency with `TestClock` and `Deferred`. Never use a fixed sleep.
7. Never skip, loosen, or delete a red test to get green. Fix or report the cause.
8. Prove critical tests can fail with a temporary mutation, then restore the original bytes.
9. Treat zero collected tests as a failed selection. Report counts and limits.

## Write workflow

1. Read the changed owner and its contract. State expected behavior and a plausible wrong result.
2. Record each unit's thin or fat classification with a one-line reason.
3. Search existing tests for the same defect at an equivalent boundary. Read assertions, not just titles.
4. Choose a layer from [Test layers](../../../dev/docs/TESTING_PHILOSOPHY.md#test-layers).
5. For an Effect UI component, prefer a `Story` for `update` and an `HtmlScene` for the view. Use an `HtmlPlay` only for mounted behavior.
6. Use minimal, unique fixtures. Ensure the test passes alone and in any order.
7. Run the focused file with `bun test ./<file>` and inspect the collected count.
8. Probe critical fat rules with temporary mutations. Restore and compare mutated files with `cmp`.
9. Run `bun run verify` and `bun run test`.

## Report

Return changed units, risk and layer decisions, exact commands, collected counts, outcomes, mutation results, and residual gaps.
Fill the [pull request table](../../../dev/docs/TESTING_PHILOSOPHY.md#the-pull-request-table).
