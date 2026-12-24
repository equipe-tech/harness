# ADR-0101: Give workers a role

**Date:** 2026-12-22

**Status:** Accepted

## Context

Every worker starts with the work tools and the system prompt of its coordinator, under [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md). [ADR-0034](0034-choose-worker-thread-settings-per-task.md) lets the coordinator choose the model, thinking level, and speed, but not what the worker may do or how it should work.

A coordinator that wants a review or an exploration can only ask for it in the task text. A worker that was asked not to change files can still change them, and it shares the working directory of its coordinator. People also keep reusable agent instructions as Markdown files under `.agents/agents`.

Harness runs tools without approvals or an operating system sandbox, under [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md). The tools of a worker are built each time a server runs it, so a restriction has to be saved, not remembered.

## Decision

`delegate` takes an optional `name` that picks the role of the worker. The coordinator's history records the resolved role with the task, and the thread catalog records a read-only restriction on the worker thread.

1. An omitted `name` or `worker` gives the default worker. `readonly` gives the built-in read-only worker. Any other name is an agent definition, `.agents/agents/<name>.md` in the working directory of the coordinator or else in `~/.agents/agents`. The built-in names always win over files.
2. A name has letters, digits, `_`, and `-`, and starts with a letter or digit. Any other name, and a name with no definition, gets a tool error that creates no worker. The error for a missing definition lists the built-in names and the usable definitions among the files that item 8 reads. Harness never falls back to a writing worker.
3. An agent definition is a Markdown file. Its body is the instructions. Optional YAML front matter sets `description`, `readonly`, `model`, `thinking`, and `speed`, and `model: inherit` counts as omitted. Harness refuses `tools`, `allowedTools`, `disallowedTools`, and other spellings of `readonly`, such as `readOnly`, because ignoring them would grant more than their author wrote. It ignores other fields. A file over 64 KiB, an empty body, unclosed or invalid front matter, a repeated `readonly`, or a wrong field type gets a tool error that names the file. A broken project file never falls back to a personal file.
4. Each setting comes from the `delegate` argument, then the definition, then the coordinator. The model catalog validates the result as before, and a model that the call or the definition names must not be retired.
5. `TaskDelegated` records the role: its name, whether it is read-only, and the instructions of its definition. A new task for an existing worker copies the role of its first task. A later edit of the file never changes a delegated worker. An event without a role means the default worker.
6. The server appends the instructions to the saved system prompt of the coordinator under a `# Worker role` heading when it creates the worker thread. A read-only worker also gets a sentence that says it has no shell and must report what it could not verify.
7. The `threads` table gains a `read_only` column. Each run of a worker builds its tools from that column. A read-only worker gets the tools that are marked read-only, which are `read`, `search`, `files`, and `recall`, with `exec`, `wait`, and `ask`. A tool without the mark is left out, so a new tool stays unavailable until someone marks it. The same set bounds nested calls, `api()`, and the context estimate.
8. The system prompt of a new thread lists the usable agent definitions in an `<available_agents>` block, with project files before personal files, each group in name order. A project file shadows a personal file of the same name, also when the project file is broken. To bound the work of thread creation, Harness reads at most the first 100 files in that order, and the block counts the others without naming them. A name past that limit still works in `delegate`. Each entry is assessed by the rules of items 3 and 4 against the settings and the models that the thread starts with. An entry that `delegate` would refuse by name alone carries `<requires_override>`, which lists the arguments to set: `model`, `thinking`, or `speed`. It never quotes a value from the file. When the model has to change, the mark names only `model`, because the accepted thinking level and speed depend on the model that the coordinator then chooses.
9. A project definition must resolve inside the working directory of the coordinator, and a personal definition inside the home directory. Harness resolves links in the `.agents/agents` folder and in each file, both for the block and for `delegate`, and follows a link only when its target stays inside that root. A file that links outside is broken, so a project file still shadows a personal one. A folder that links outside counts as a folder that cannot be listed. Harness checks the type and size of the opened file, reads at most one byte past 64 KiB from it, and refuses a file whose path changed while it was opened.

## Invariants

- A read-only worker thread never offers a tool that is not marked read-only, in any run.
- A worker thread keeps the role of its first task.
- A `delegate` call that names a role Harness cannot load creates no worker.
- A link under `.agents/agents` that points outside its root never adds a role or an entry of the block.

## Alternatives considered

- **Tool lists in a definition, as other agent tools have.** Harness tools reach files through `exec` and shell commands, so a list of names would promise a limit that `exec_command` removes. One read-only flag states a limit that Harness can keep.
- **A list of denied tools.** A new tool would reach read-only workers until someone added it to the list.
- **Read the definition each time the worker runs.** An edit or a missing file would change the permissions of a worker in the middle of its task.
- **Fall back to the default worker for an unknown name.** A typing error in a reviewer name would give the reviewer a shell and write access.
- **A separate system prompt for a role.** The worker would lose the project and personal instructions.

## Consequences

A coordinator can start a worker that cannot change files through Harness tools, and projects can share named worker instructions.

Read-only limits the Harness tools of a worker. It is not an operating system sandbox. The worker can still read every file that the server user can read, and it shares the working directory with writing workers that run at the same time.

A read-only worker has no shell, so it cannot run tests or `git diff`. The coordinator has to put a diff that it wants reviewed in the task.

Only `readonly` sets permissions. Harness ignores permission fields of other tools that it does not refuse, such as `permissionMode`, and the worker can then write.

A definition in a project comes from the repository, as `AGENTS.md` does. It can add instructions and choose settings for the workers of that project.

The marks of the block are saved with the system prompt. A later change of the thread settings or of the available models does not update them, and `delegate` then reports what it refuses.

A project cannot link to personal definitions, and personal definitions cannot link to files outside the home directory, such as a dotfiles checkout on another volume. When a definition folder cannot be listed, a new thread has no `<available_agents>` block, also for the files of the other folder.

Harness resolves each root once per listing. It opens the resolved file without following links in any path component, using the same kernel checks as [message file previews](0062-scope-message-file-previews-to-the-thread.md). A link inserted after resolution cannot redirect the read. If the platform lacks these checks, Harness refuses the definition.

Older builds ignore the `role` field and the `read_only` column. After a rollback, a pending read-only delegation can start as a normal worker, and an existing read-only worker runs with every tool. A worker thread that an older build creates stays writable after an upgrade.

## References

- [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md), [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md), [ADR-0034](0034-choose-worker-thread-settings-per-task.md), and [ADR-0048](0048-list-model-invocable-skills-in-the-system-prompt.md).
- [`packages/agent-loop/src/worker-role.ts`](../../../packages/agent-loop/src/worker-role.ts) resolves a role.
- [`packages/agent-loop/src/worker-delegation.ts`](../../../packages/agent-loop/src/worker-delegation.ts) chooses the settings of a task and names the overrides that a definition needs.
- [`apps/server/src/agent-catalog.ts`](../../../apps/server/src/agent-catalog.ts) renders the `<available_agents>` block.
- [`apps/server/src/agent-definitions.ts`](../../../apps/server/src/agent-definitions.ts) reads definition files.
- [`packages/thread-runtime/src/thread-runtime.ts`](../../../packages/thread-runtime/src/thread-runtime.ts) saves the restriction of a worker thread.
- [`apps/server/src/worker-roles.test.ts`](../../../apps/server/src/worker-roles.test.ts) proves the restriction through code mode.

2026-12-24: [ADR-0109](0109-tell-agents-how-to-wait-and-report.md) amends item 6. A worker brief precedes the instructions of the role, and a worker without a role also gets it.
