# Architecture Decision Records (ADRs)

An ADR records one durable technical or architectural decision: its context, choice, rejected alternatives, and consequences.
Accepted ADRs are authoritative. Other documents link to them rather than restating them.
The [architecture](../ARCHITECTURE.md) describes the current system and links to the ADR behind each boundary.

## Decisions

| # | Decision | Status |
| --- | --- | --- |
| [0001](0001-build-on-effect-and-effect-ui.md) | Build on Effect v4 and Effect UI | Accepted |
| [0002](0002-use-bun-and-shared-oxlint-presets.md) | Use Bun and shared Oxlint presets for the toolchain | Superseded by [0077](0077-pin-stable-bun-and-compile-the-local-server.md) |
| [0003](0003-run-agents-through-one-local-server.md) | Run agents through one local server | Accepted |
| [0004](0004-drive-providers-through-structured-adapters.md) | Drive providers through structured adapters | Superseded by [0009](0009-own-the-agent-loop-and-call-providers-as-models.md) |
| [0005](0005-expose-orchestration-through-a-cli-and-skill.md) | Expose orchestration through a CLI and a skill | Superseded by [0010](0010-give-agents-orchestration-as-native-tools.md) |
| [0006](0006-commit-orchestration-state-before-side-effects.md) | Commit orchestration state before side effects | Superseded by [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) |
| [0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md) | Coordinate agents through tasks, dispatches, and mailboxes | Superseded by [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) |
| [0008](0008-separate-threads-from-provider-threads.md) | Separate threads from provider threads | Superseded by [0011](0011-keep-one-history-and-cache-provider-sessions.md) |
| [0009](0009-own-the-agent-loop-and-call-providers-as-models.md) | Own the agent loop and call providers as models | Accepted |
| [0010](0010-give-agents-orchestration-as-native-tools.md) | Give agents orchestration as native tools | Superseded by [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) |
| [0011](0011-keep-one-history-and-cache-provider-sessions.md) | Keep one history and cache provider sessions | Accepted |
| [0012](0012-run-the-agent-loop-item-by-item.md) | Run the agent loop item by item | Accepted |
| [0013](0013-compact-the-history-without-a-model-request.md) | Compact the history without a model request | Accepted |
| [0014](0014-work-through-code-mode.md) | Work through code mode | Accepted |
| [0015](0015-retire-interrupted-claude-processes-and-accept-late-overage.md) | Retire interrupted Claude processes and accept a late overage | Accepted |
| [0016](0016-store-chatgpt-credentials-in-the-os-credential-store.md) | Store ChatGPT credentials in the OS credential store | Accepted |
| [0017](0017-serialize-chatgpt-credential-changes-across-processes.md) | Serialize ChatGPT credential changes across processes | Accepted |
| [0018](0018-bind-each-run-to-its-provider-account.md) | Bind each run to its provider account | Accepted |
| [0019](0019-run-tools-without-approvals-or-a-sandbox.md) | Run tools without approvals or a sandbox | Accepted |
| [0020](0020-run-cells-in-quickjs-workers.md) | Run cells in QuickJS workers | Accepted |
| [0021](0021-retry-transient-model-request-failures.md) | Retry transient model request failures in the agent loop | Accepted |
| [0022](0022-share-sqlite-file-locking.md) | Share SQLite file locking | Accepted |
| [0023](0023-park-runs-for-user-questions.md) | Park runs for user questions | Accepted |
| [0024](0024-record-event-times-and-run-pauses.md) | Record event times and run pauses | Accepted |
| [0025](0025-project-thread-status-from-history-and-ownership.md) | Project thread status from history and ownership | Accepted |
| [0026](0026-project-meters-from-quota-observations-and-history.md) | Project meters from quota observations and history | Accepted |
| [0027](0027-share-thread-settings-updates.md) | Share thread settings updates | Accepted |
| [0028](0028-store-input-attachments-by-content.md) | Store input attachments by content | Accepted |
| [0029](0029-share-patch-locks-across-processes.md) | Share patch locks across processes | Accepted |
| [0030](0030-record-command-session-closure-in-thread-history.md) | Record command session closure in thread history | Accepted |
| [0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) | Delegate tasks to worker threads through thread history | Accepted |
| [0032](0032-push-thread-views-and-uncommitted-text.md) | Push thread views and uncommitted text | Accepted |
| [0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) | Route worker questions and messages through the coordinator | Accepted |
| [0034](0034-choose-worker-thread-settings-per-task.md) | Choose worker thread settings per task | Accepted |
| [0035](0035-ask-the-user-a-form-of-typed-questions.md) | Ask the user a form of typed questions | Accepted |
| [0036](0036-connect-several-accounts-per-provider.md) | Connect several accounts per provider | Accepted |
| [0037](0037-archive-threads-and-reclaim-their-worktrees.md) | Archive threads and reclaim their worktrees | Accepted |
| [0038](0038-delete-threads-permanently.md) | Delete threads permanently | Accepted |
| [0039](0039-keep-interface-preferences-in-the-browser.md) | Keep interface preferences in the browser | Accepted |
| [0040](0040-carry-mentions-as-ranges-over-the-input-text.md) | Carry mentions as ranges over the input text | Accepted |
| [0041](0041-mention-skills-by-name-and-store-the-resolved-path.md) | Mention skills by name and store the resolved path | Accepted |
| [0042](0042-pair-the-browser-with-a-one-time-link.md) | Pair the browser with a one-time link | Accepted |
| [0043](0043-hold-a-sleep-inhibitor-while-executions-run.md) | Hold a sleep inhibitor while executions run | Accepted |
| [0044](0044-add-projects-from-sources-with-a-server-default-folder.md) | Add projects from sources with a server default folder | Accepted |
| [0045](0045-clone-github-repositories-through-the-gh-cli.md) | Clone GitHub repositories through the gh CLI | Accepted |
| [0046](0046-create-projects-with-an-optional-github-repository.md) | Create projects with an optional GitHub repository | Accepted |
| [0047](0047-name-and-remove-projects-and-organize-threads.md) | Name and remove projects and organize threads from the sidebar | Accepted |
| [0048](0048-list-model-invocable-skills-in-the-system-prompt.md) | List model-invocable skills in the system prompt | Accepted |
| [0049](0049-load-directory-instructions-when-tools-touch-a-subdirectory.md) | Load directory instructions when tools touch a subdirectory | Accepted |
| [0050](0050-load-personal-instructions-from-the-harness-home.md) | Load personal instructions from the Harness home | Superseded by [0068](0068-load-personal-instructions-from-the-shared-agents-folder.md) |
| [0051](0051-trace-the-local-server-to-a-file.md) | Trace the local server to a file | Accepted |
| [0052](0052-continue-a-stopped-run-with-an-input-without-content.md) | Continue a stopped run with an input without content | Accepted |
| [0053](0053-cap-the-compaction-window.md) | Cap the compaction window at 500,000 tokens | Accepted |
| [0054](0054-preview-github-links-through-the-gh-cli.md) | Preview GitHub links through the gh CLI | Accepted |
| [0055](0055-manage-automatic-worktree-branches.md) | Manage automatic worktree branches | Accepted |
| [0056](0056-resume-the-coordinator-on-worker-questions.md) | Resume the coordinator on worker questions | Accepted |
| [0057](0057-recover-from-committed-response-decisions.md) | Recover from committed response decisions | Accepted |
| [0058](0058-bind-deletion-to-reviewed-work.md) | Bind deletion to reviewed work | Accepted |
| [0059](0059-send-read-status-separately-from-thread-detail.md) | Send read status separately from thread detail | Accepted |
| [0060](0060-name-automatic-branches-after-input-submission.md) | Name automatic branches after input submission | Accepted |
| [0061](0061-open-the-web-app-in-electron.md) | Open the web app in Electron | Accepted |
| [0062](0062-scope-message-file-previews-to-the-thread.md) | Scope message file previews to the thread | Accepted |
| [0063](0063-load-github-project-sources-on-demand.md) | Load GitHub project sources on demand | Accepted |
| [0064](0064-allow-thread-linked-desktop-reports.md) | Allow thread-linked Desktop reports | Accepted |
| [0065](0065-save-new-chats-before-checkout.md) | Save new chats before checkout | Accepted |
| [0066](0066-run-the-local-server-as-an-optional-user-service.md) | Run the local server as an optional user service | Accepted |
| [0067](0067-hold-input-or-switch-models-at-a-usage-limit-pause.md) | Hold input or switch models at a usage limit pause | Accepted |
| [0068](0068-load-personal-instructions-from-the-shared-agents-folder.md) | Load personal instructions from the shared agents folder | Accepted |
| [0069](0069-share-thread-alerts-across-notification-channels.md) | Share thread alerts across notification channels | Accepted |
| [0070](0070-show-desktop-updates-through-a-preload-bridge.md) | Show desktop updates through a preload bridge | Accepted |
| [0071](0071-commit-cell-values-with-success.md) | Commit cell values with success | Accepted |
| [0072](0072-recover-reads-without-repeating-effects.md) | Recover reads without repeating effects | Accepted |
| [0073](0073-deliver-images-with-cell-results.md) | Deliver images with cell results | Accepted |
| [0074](0074-suspend-read-only-cells.md) | Suspend read-only cells | Accepted |
| [0077](0077-pin-stable-bun-and-compile-the-local-server.md) | Pin stable Bun and compile the local server on demand | Accepted |
| [0078](0078-bind-a-lone-claude-account-at-launch.md) | Bind a lone Claude account at launch | Accepted |
| [0079](0079-index-thread-history-on-demand.md) | Index thread history on demand | Superseded in part by [0092](0092-persist-thread-search-cursors.md) and [0093](0093-scope-memory-to-the-project.md) |
| [0080](0080-reuse-idle-cell-workers.md) | Reuse idle cell workers | Superseded by [0083](0083-pace-cell-worker-starts.md) |
| [0081](0081-checkpoint-the-run-history-index.md) | Checkpoint the run history index | Accepted |
| [0082](0082-group-waiting-event-appends.md) | Group waiting event appends | Accepted |
| [0083](0083-pace-cell-worker-starts.md) | Pace cell worker starts | Superseded in part by [0110](0110-reset-pooled-cell-vms-in-place.md) |
| [0084](0084-share-connections-for-thread-locks.md) | Share connections for thread locks | Superseded by [0087](0087-size-thread-lock-groups-at-runtime.md) |
| [0085](0085-confirm-local-run-activity.md) | Confirm local run activity | Accepted |
| [0086](0086-locate-tool-sources-in-run-checkpoints.md) | Locate tool sources in run checkpoints | Accepted |
| [0087](0087-size-thread-lock-groups-at-runtime.md) | Size thread lock groups at runtime | Superseded by [0114](0114-scope-thread-authority-to-the-local-server.md) |
| [0088](0088-preserve-worker-answers-during-command-session-recovery.md) | Preserve worker answers during command session recovery | Accepted |
| [0089](0089-compress-large-tool-results.md) | Compress large tool results | Accepted |
| [0090](0090-keep-replay-checkpoints-small.md) | Keep replay checkpoints small | Accepted |
| [0091](0091-retain-tool-output-with-its-event.md) | Retain tool output with its event | Accepted |
| [0092](0092-persist-thread-search-cursors.md) | Persist thread search cursors | Accepted |
| [0093](0093-scope-memory-to-the-project.md) | Scope memory to the project | Accepted |
| [0094](0094-include-approved-notes-in-model-requests.md) | Include approved notes in model requests | Accepted |
| [0095](0095-isolate-experimental-context-policies.md) | Isolate experimental context policies | Accepted |
| [0096](0096-patch-the-watched-timeline.md) | Patch the watched timeline | Accepted |
| [0097](0097-ship-the-desktop-server-as-an-executable.md) | Ship the desktop server as an executable | Accepted |
| [0098](0098-lease-complete-histories-to-readers.md) | Lease complete histories to readers | Accepted |
| [0099](0099-derive-the-workspace-cursor-from-the-journal.md) | Derive the workspace cursor from the change journal | Accepted |
| [0100](0100-recheck-the-claude-account-when-it-changes.md) | Recheck the Claude account when it changes | Accepted |
| [0101](0101-give-workers-a-role.md) | Give workers a role | Accepted |
| [0102](0102-stop-workers-and-resume-on-each-reply.md) | Stop workers and resume on each reply | Accepted |
| [0103](0103-isolate-a-worker-in-its-own-worktree.md) | Isolate a worker in its own worktree | Accepted |
| [0104](0104-recover-workspaces-from-verified-checkouts.md) | Recover workspaces from verified checkouts | Accepted |
| [0105](0105-track-pull-requests-beside-the-thread-history.md) | Track pull requests beside the thread history | Accepted |
| [0106](0106-review-pull-requests-in-the-thread.md) | Review pull requests in the thread | Accepted |
| [0107](0107-coordinate-independent-threads-through-requests.md) | Coordinate independent threads through requests | Accepted |
| [0108](0108-complete-and-snooze-threads-without-archiving-them.md) | Complete and snooze threads without archiving them | Accepted |
| [0109](0109-tell-agents-how-to-wait-and-report.md) | Tell agents how to wait and report | Accepted |
| [0110](0110-reset-pooled-cell-vms-in-place.md) | Reset pooled cell VMs in place | Accepted |
| [0111](0111-read-only-the-changed-workspace-rows.md) | Read only the changed workspace rows | Accepted |
| [0112](0112-send-a-large-thread-in-parts.md) | Send a large thread in parts | Accepted |
| [0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md) | Limit thread coordination by rules instead of grants | Accepted |
| [0114](0114-scope-thread-authority-to-the-local-server.md) | Scope thread authority to the local server | Accepted |
| [0115](0115-repeat-the-live-claude-prefix-on-import.md) | Repeat the live Claude prefix when a new process imports the history | Accepted |
| [0116](0116-show-one-record-and-status-per-pull-request.md) | Show one record and one status per pull request | Accepted |
| [0117](0117-keep-background-waits-in-the-database.md) | Keep background waits in the database | Accepted |
| [0118](0118-close-a-request-when-its-work-ends.md) | Close a request when its work ends | Accepted |
| [0119](0119-watch-a-pull-request-through-its-record.md) | Watch a pull request through its record | Accepted |
| [0121](0121-flush-drafts-before-desktop-teardown.md) | Flush drafts before desktop teardown | Accepted |
| [0122](0122-keep-the-machine-awake-for-background-waits.md) | Keep the machine awake for background waits | Accepted |
| [0123](0123-order-threads-by-a-saved-position.md) | Order threads by a saved position | Accepted |
| [0124](0124-give-the-user-a-terminal-apart-from-the-agent.md) | Give the user a terminal apart from the agent | Accepted |
| [0125](0125-place-threads-by-dragging-them.md) | Place threads by dragging them | Accepted |
| [0126](0126-show-previews-in-questions-and-figures-in-replies.md) | Show previews in questions and figures in replies | Accepted |
| [0127](0127-reserve-github-quota-for-the-user.md) | Reserve GitHub quota for the user | Accepted |
| [0128](0128-index-usage-from-histories-in-a-separate-file.md) | Index usage from histories in a separate file | Accepted |
| [0129](0129-wake-the-sender-of-a-thread-request.md) | Wake the sender of a thread request instead of parking it | Accepted |
| [0130](0130-send-one-way-notices-between-threads.md) | Send one-way notices between threads | Accepted |
| [0131](0131-ask-beside-a-running-thread-in-a-side-chat.md) | Ask beside a running thread in a side chat | Accepted |
| [0133](0133-continue-interrupted-runs-when-the-server-starts.md) | Continue interrupted runs when the server starts | Accepted |
| [0134](0134-keep-the-display-on-while-agents-work.md) | Keep the display on while agents work | Accepted |
| [0137](0137-share-a-room-between-the-threads-of-a-group.md) | Share a room between the threads of a group | Proposed |
| [0138](0138-give-each-project-a-captain.md) | Give each project a captain that plans and delegates | Proposed |
| [0141](0141-show-the-images-an-agent-viewed.md) | Show the images an agent viewed | Accepted |
| [0142](0142-coordinate-a-team-from-an-existing-thread.md) | Coordinate a team from an existing thread | Proposed |
| [0143](0143-pause-a-team-at-a-share-of-the-plan.md) | Pause a team at a share of the plan | Proposed |

## When to write an ADR

Write an ADR when a decision:

- Sets or moves an ownership boundary between packages or apps.
- Chooses a runtime, storage model, protocol, or external provider.
- Defines a contract other owners depend on, such as an event or public state.
- Is expensive to reverse, such as a migration, data model, or security boundary.

Do not write an ADR for a convention, procedure, or plan.
Conventions belong in [developer documentation](../README.md), procedures in [runbooks](../runbooks/README.md), and plans in the issue tracker.

## How to add one

1. Copy [TEMPLATE.md](TEMPLATE.md) to `NNNN-short-imperative-title.md`, using the next free number.
2. Before merging, check `next` and open pull requests for a number collision.
3. Fill in Context, Decision, Alternatives considered, Consequences, and References. Keep optional sections only when needed.
4. Set the date and link the issue or pull request that requested the decision. Omit `Issue` when none is identifiable.
5. Add a row to the table above.
6. Update the [architecture](../ARCHITECTURE.md) when the decision changes components, responsibilities, or flows.

Merge an ADR as `Proposed` when implementation follows in later pull requests.
Change it to `Accepted` in the pull request that lands the decision.

## Statuses

| Status | Meaning |
| --- | --- |
| Draft | Under discussion. Nothing depends on it |
| Proposed | Agreed direction. Implementation is not complete |
| Accepted | In force. The code follows it |
| Superseded | Replaced by a newer ADR, linked from the status line |
| Deprecated | No longer in force, with no replacement |

## Changing an accepted ADR

An accepted ADR records a decision at a point in time.

- Fix typos, links, and paths in place.
- For a new fact that does not change the decision, add a short dated note at the end.
- For a changed decision, write a new ADR. Mark the old one `Superseded by` with a link, and link back from the new one.
- Never delete a decision record.

## Writing an ADR

- Write in English with American spelling, following the [documentation rules](../README.md#writing-docs).
- Open the Decision section with the choice in one or two sentences, before its details.
- State current, verifiable facts. Link to code paths instead of copying code.
- Pin new external references to a commit or version.
- Keep delivery logs, evidence, and benchmarks in the pull request or issue.
- Use a plain hyphen, never an em dash. Do not add code comments.
