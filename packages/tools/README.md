# Harness file tools

Register `read` from `@harness/tools/read` and `applyPatch` from `@harness/tools/apply-patch` with `ToolRegistry.layer([read, applyPatch])`. Supply `ToolWorkingDirectory` at the agent loop boundary. Both tools accept absolute paths or paths relative to that directory. Neither tool is sandboxed.

`apply_patch` plans changes in patch order before touching the filesystem. It stages new contents beside their targets and rolls back earlier changes if a later filesystem operation fails. This protects against invalid patches and ordinary write failures, not process crashes, a rollback failure, or edits by other processes. Individual files can change at different times during a successful multi-file patch.

The patch parser, text update, fuzzy matching, tool instructions, and scenario fixtures are adapted from [`BeautyyuYanli/codex-apply-patch` at `5c17debe91d1123e2fc74ff1976186d01cb5689f`](https://github.com/BeautyyuYanli/codex-apply-patch/tree/5c17debe91d1123e2fc74ff1976186d01cb5689f), an Apache-2.0 mirror of OpenAI Codex's `codex-rs/apply-patch`. The upstream license and notice are in `src/codex-patch/`. The port excludes the Rust CLI, streaming parser interface, and Codex environment routing. Harness accepts a JSON `patch` argument and rejects a failed patch as a unit rather than keeping earlier successful hunks. Scenario `015_failure_after_partial_success_leaves_changes` keeps its original fixture files, but the Harness test expects an empty directory.

The `read` range interface, tool output spill, and per-file write ordering follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a), an MIT-licensed reference.
