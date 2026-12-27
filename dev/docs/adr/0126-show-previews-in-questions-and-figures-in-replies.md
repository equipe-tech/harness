# ADR-0126: Show previews in questions and figures in replies

**Date:** 2026-12-27

**Status:** Accepted

## Context

An agent can describe a color, a layout or a flow only in words. The user has to imagine each option before choosing one. Replies with measurements show tables where a chart would be easier to read.

[ADR-0035](0035-ask-the-user-a-form-of-typed-questions.md) already gives the user one place to decide. A second kind of choice inside a reply would compete with it. Free HTML from a model needs scripts for mockups and controls, but the isolated preview of [ADR-0062](0062-scope-message-file-previews-to-the-thread.md) removes scripts and styles.

## Decision

We will show visual options inside `ask` and keep figures in replies read-only. Charts and flows are our own components. Only mockups and controls use HTML, in an isolated page.

1. A question and each of its options can carry a `preview`, which is Markdown. `preview_size` selects small previews side by side or one large preview beside the list. A question without previews does not change.
2. One preview has at most 16,000 characters, and the previews of one `ask` have at most 64,000 in total.
3. An answer still carries only labels and text. The timeline adds the previews of the chosen options, read from the saved question. The history gains no event and no copy.
4. Assistant Markdown accepts three directives: `Chart` around a table, `Flow` around a list of paths, and `Page` around one `html` fence. A directive that cannot be drawn shows its content as ordinary Markdown. Text from GitHub never becomes a figure, and a `Page` in the reply of a worker or another agent shows its source without running it.
5. A `Page` runs in an iframe with `sandbox="allow-scripts"` at `/visual-page`. That route has its own policy: an opaque origin, no connections, no remote resources, and no forms. The page removes the WebRTC constructors before it renders the HTML, because the policy does not cover WebRTC. The app keeps its policy and only adds its own origin to `frame-src`.
6. The app and a page exchange messages. The app sends the HTML and the theme. The page reports its height, a failure, or an answer text through `harness.answer(text)`. The app checks the source and the shape of each message.
7. A page in the context of a text question can fill the answer field while the user is using that page. It never submits an answer.
8. The agent does not receive this format yet. The `ask` definition omits the preview fields until the system prompt explains them, although the loop already accepts them.

## Invariants

- Only `ask` collects a decision. A figure in a reply has no action that sends input.
- A page never reads the app document or browser storage, and never opens or navigates another window.
- A page never makes an HTTP request to another origin.
- Every preview and figure keeps its source in the thread history.

## Contract

| Directive | Attributes | Content |
| --- | --- | --- |
| `Chart` | `type` (`line` or `bar`), `unit`, `goal`, `label`, `value` | One table. The first column has the labels and each other column is a series of plain numbers. |
| `Flow` | `label`, `value` | One list. Each item is a path such as `A (note) -> **B** -> C`. Bold marks the key step. A path that starts at a step of the previous one branches from it. |
| `Page` | `width`, `label`, `value` | One `html` fence. With `width`, the page keeps that width and is scaled to fit. |

A line chart has from 2 to 400 points and up to 3 series. A bar chart has one series without negative numbers. A flow has paths of 2 to 6 steps and at most 24 steps in total.

## Alternatives considered

- **Choice cards inside a reply.** They would duplicate `ask`, and an answer would not resolve the parked run.
- **HTML for everything.** Each card and chart would need an iframe, and its look would drift from the app.
- **A tool that publishes a visual.** It would not appear in the position of the text that explains it, and it would need its own storage and lifetime.
- **`srcdoc` for pages.** The document would inherit the policy of the app, which blocks inline scripts and styles.

## Consequences

The user compares real options in the same form that already collects decisions. Previews add characters to the model history because they are arguments of the `ask` call.

A page can use CPU time while it is open. Its scripts cannot be reviewed before they run, so isolation is the only control.

We accept that network isolation is not complete for the pages of the thread's own agent. We found no browser policy that closes it. A page that means to evade it can get a new WebRTC constructor from a nested `srcdoc` frame or by navigating itself to a `blob:` document, and Chrome ignores the `webrtc` directive of the policy. A `preconnect` link also opens a connection to another origin, even in a frame without scripts, so removing scripts would not complete the isolation. Such a page can send out only its own HTML, the theme and what the user does inside it. The agent that wrote the HTML already has shell access, so this gives it no new access to data. The CLI prints the options without previews, and a coordinator receives a worker question without them.

An older build reads a question event with previews and ignores them.

## References

- [ADR-0035](0035-ask-the-user-a-form-of-typed-questions.md) defines the question form.
- [ADR-0062](0062-scope-message-file-previews-to-the-thread.md) isolates message files without scripts.
- [`packages/contracts/src/question.ts`](../../../packages/contracts/src/question.ts) owns the preview fields and limits.
- [`apps/web/src/workspace/figures.ts`](../../../apps/web/src/workspace/figures.ts) reads the directives.
- [`apps/web/src/workspace/visual-page-frame.ts`](../../../apps/web/src/workspace/visual-page-frame.ts) runs a page, and [its test](../../../apps/server/src/visual-page.test.ts) covers the isolation.

## Notes

- 2026-12-27: Item 8 no longer applies. The [base prompt](../../../packages/thread-runtime/src/base-prompt.ts) explains the figures, and the `ask` definition of a coordinator offers the preview fields. A worker gets `ask` without them, because its coordinator receives only text. A thread keeps the prompt that it started with, so an older thread sees the fields without the explanation of the figures.
