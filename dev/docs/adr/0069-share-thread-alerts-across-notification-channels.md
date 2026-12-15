# ADR-0069: Share thread alerts across notification channels

**Date:** 2026-12-15

**Status:** Accepted

## Context

Two threads can both announce `Harness` / `Waiting for you`. Neither notice tells the user which project needs an answer or what the question is. With the window focused on a different thread, neither produces a visual alert beyond the existing status indicators.

The [workspace list](../../../packages/contracts/src/workspace-rpc.ts) already carries the project name and thread title. It does not carry the question, failure or final response. Fetching every thread's timeline to compose alerts would defeat the [shared workspace watch](0032-push-thread-views-and-uncommitted-text.md). A system notification can also expose those details on a lock screen.

## Decision

The server identifies what happened to the coordinator. The web app turns that fact into one thread alert, chooses where to show it and limits what leaves the window. This changes the status-change rule in item 5 of [ADR-0039](0039-keep-interface-preferences-in-the-browser.md), not the ownership of preferences.

### What the user sees

Lead with the event and thread title. Put the project name first in the body, followed by the most useful detail. Keep the destination identifiable even if the system clips the body. These examples show the same alert in an in-app toast and a system notification with previews enabled:

| Title | Body | In-app action |
| --- | --- | --- |
| Completed: Fix sign-in | Accounts · Fixed the redirect loop. All 12 tests passed. | View result |
| Answer needed: Import customers | Billing · Which column contains the customer ID? (+2 more) | View questions |
| Run paused: Refresh balances | Billing · Codex reached its usage limit. | Open thread |

The in-app toast offers a keyboard-accessible action without taking focus. A click on the system notification opens the same thread. Neither channel answers a question, retries a run or executes a link from the text.

| Cause | Detail source | If unavailable |
| --- | --- | --- |
| Completed | First useful line of the committed final response of this run | Omit the excerpt. Never substitute an earlier progress message. |
| Answer needed | First question of the pending form and the number of other questions | Show the count for multiple questions. |
| Failed or paused | Client copy for the typed failure reason, naming the provider when relevant | Use a generic failure label. Say “Could not check run activity” for unknown ownership, not “Run failed”. |

Use plain text, collapse whitespace and truncate excerpts at a grapheme boundary to at most 160 characters including the ellipsis. Omit code blocks, link targets and control characters. Never source a preview from a user input, reasoning, tool output, raw diagnostic, draft or streamed text. Use the project display name, never the checkout path. A thread title can come from the first prompt, so the Names level also requires explicit consent. Keep the existing untitled fallback.

### Visibility and privacy

The browser stores separate controls for in-app alerts, system notifications and sound. Missing fields preserve existing choices and default the new in-app switch to off. System content has three levels:

- **Private** (default, including existing installations): Harness and the event only.
- **Names**: event, thread title and project name.
- **Preview**: names and the same detail as the in-app toast.

Show a sample of the selected level in Settings using fictional data. Explain that names and excerpts may appear on the lock screen. Plain text is not a guarantee of secrecy.

| At delivery | Visual channel, if enabled | Configured sound |
| --- | --- | --- |
| Visible, focused and showing this coordinator | None | No |
| Visible and focused elsewhere, including Settings or a panel covering the coordinator | In-app toast | Once |
| Hidden or unfocused | System notification with permission | Once |

Use one root Effect UI `ToastProvider` for in-app alerts and the Web Notifications API in both browser and [Electron](0061-open-the-web-app-in-electron.md). Request silent system delivery so the app owns sound. A disabled or blocked channel never redirects to another channel. Local feedback such as Copy, Undo and form errors does not trigger a thread alert.

### Quota and thread alerts

[Quota alerts](../../../apps/web/src/settings/quota-alerts.ts) identify an account window, not a thread. They share the channel choice, the toast viewport and the [system adapter](../../../apps/web/src/settings/system-notifications.ts). They never play a completion sound. Opening one goes to Usage. Suppress a foreground quota notice while Usage is open. Never put account identifiers or labels in the visible copy.

A [usage limit pause](0067-hold-input-or-switch-models-at-a-usage-limit-pause.md) is not a terminal failure. Report the pause on the thread. If a provider has a single connected account and a matching pause is already visible in the workspace, suppress a redundant 100 percent notice. Do not guess which account paused when there are several. Scheduling a continuation does not create another run outcome.

## Contract

### Identify the cause in the workspace list

Add an optional `alert` field to `ThreadSummary` in `WatchWorkspace`. The [server](../../../apps/server/src/workspace.ts) derives it alongside [thread status](../../../packages/agent-loop/src/thread-status.ts) from the latest run's lifecycle and ownership. Include kind, cause sequence and, where applicable, question count or typed failure reason and pause flag. The [snapshot projection](../../../apps/server/src/workspace-snapshot.ts) uses the existing completion sequence for settled threads. It does not need to replay events or store run IDs for those rows. Reuse the row's ID, title, project name and provider. Do not add conversation text to workspace snapshots.

Identify an occurrence by thread ID, kind and cause sequence. Sequences are unique within the thread. Use `QuestionAsked` for the pending form, `RunEnded` for success or terminal failure, and `RunPaused` for a stopped run with a recorded failure. For an inferred interruption use the last lifecycle sequence of that run. A read change must not change the identity of a successful end.

Send `alert: null` when there is no cause, including cancellation, startup, workers and archives. Only a missing field indicates a legacy server. In that case keep the existing status-based detection, use only fields present in the summary and never request previews. Older clients can ignore the field.

### Fetch detail only for the chosen channel

Batch up to 16 eligible question and completion keys in a read-only [`GetThreadAlertPreviews` RPC](../../../packages/contracts/src/thread-alert-preview.ts). The [server](../../../apps/server/src/thread-alert-previews.ts) rechecks that each coordinator is listed, unarchived and still has that cause. Distinguish a stale key from a current key without an excerpt. Read only the matching form or final response, not full histories. Do not start more thread watches, call a model, log excerpts or persist another copy of the conversation.

Show the in-app title and project immediately and update the same toast when detail arrives. For a system preview, make one attempt with a two-second timeout before posting once. Fall back to names if the preview is unavailable. Drop stale keys instead of showing a fallback for an obsolete event.

Recheck the current target, focus, permission and privacy level before delivery. A late reply cannot reopen a dismissed toast, switch an already delivered alert to another channel or play sound again.

## Invariants

- The first snapshot establishes a baseline. Preview, workers and archived threads stay quiet. Retained rows during reconnection do not advance the baseline. Compare the first live list after reconnection with the last live list. Replayed snapshots, renames, preference changes and Mark as unread do not announce old work. Two different forms can both alert even if the observed status stays `Waiting`.
- Keep at most one open alert per thread per client. Replace it on a new cause. Close it when the user views the thread, the cause resolves or the thread disappears. Ignore stale actions. Never navigate by title.
- Sidebar indicators, window title and app badge reflect [attention](../../../apps/web/src/app-attention.ts), not the number of delivered alerts. Only a visible, focused, uncovered conversation acknowledges reading. Dismissal, permission denial and sound playback never advance the [read sequence](0059-send-read-status-separately-from-thread-detail.md).

## Alternatives considered

- **Format status and title only.** Cheap, but the user still has to open every thread to distinguish a question from another question or learn why a run stopped.
- **Include excerpts in every workspace snapshot.** This sends conversation content for unrelated threads even to clients that disable notifications.
- **Deliver independently from Electron and the web app.** Two owners could interrupt twice and disagree about which thread is visible.

## Consequences

Names and typed failure explanations need no extra read. Rich previews add a read and can arrive too late to use. The latest workspace snapshot can skip intermediate events. Alerts are best effort while the client is open, not a durable inbox, cross-device delivery guarantee or replacement for thread history.

## References

- [Detection](../../../apps/web/src/settings/thread-alerts.ts), [delivery policy](../../../apps/web/src/app-notifications.ts), [thread delivery](../../../apps/web/src/settings/announce-thread.ts), [settings](../../../apps/web/src/settings/components/NotificationsPage.ts) and [read acknowledgment](../../../apps/web/src/workspace/components/Conversation.ts).
- [T3 Code at `66b78e1`](https://github.com/pingdotgg/t3code/blob/66b78e1b5adfe8f62c40991de82387c116041204/apps/web/src/components/ThreadNotificationCoordinator.tsx): event titles, thread names, navigation and focus-based delivery.
- [Orca at `2d61f7f`](https://github.com/stablyai/orca/blob/2d61f7f29d9ef91cc4bd588b02303e4b2a435a90/src/renderer/src/components/native-chat/session/attention/structured-attention-dispatch.ts): project context, pending questions, outcomes and separate unread and delivery decisions.
