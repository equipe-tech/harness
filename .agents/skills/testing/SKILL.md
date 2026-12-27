---
name: testing
description: Decide whether a change needs a test, choose its layer and write it. Use when adding or changing tests, fixing a red test, or filling in the test table of a pull request.
---

# Testing

The [testing philosophy](../../../dev/docs/TESTING_PHILOSOPHY.md) owns the layers, the doubles and the table. Read the sections that the change touches. For components, also read [Effect UI testing](../../../dev/docs/best_practices/effect-ui.md#testing).

A test is worth adding when you can name the defect it catches and no existing test catches it at an equivalent boundary. Pass-through code needs none.

- Use the cheapest layer that crosses the boundary owning the guarantee. For a component, that is usually a `Story` for `update` and an `HtmlScene` for the view. `HtmlPlay` is for mounted behavior.
- Assert what a caller or a user can observe. Compare errors by tag, code or reason.
- Replace dependencies with Effect Layers, in-memory implementations or fakes at an external boundary, not with module mocks.
- Drive time and concurrency with `TestClock` and `Deferred`, so that no test depends on a sleep or on order.
- A red test is evidence. Find its cause before you change the test.
- For a critical rule, break the code temporarily to see the test fail, then restore it.
- Check the collected count. Zero tests is a failed selection.

Report what is covered, what is not, and the commands you ran. Behavior changes also fill in the [pull request table](../../../dev/docs/TESTING_PHILOSOPHY.md#the-pull-request-table).
