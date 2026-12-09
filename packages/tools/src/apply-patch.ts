import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Option, Schema } from 'effect'

import { parsePatch } from './codex-patch/patch-parser.ts'
import type { PatchHunk } from './codex-patch/patch-parser.ts'
import { fileErrorMessage } from './file-error.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'
import type { FileMutationLockError } from './file-mutation-locks.ts'
import { fileIdentity } from './file-path.ts'
import { commitPatch } from './patch-files/patch-commit.ts'
import { maxPatchFileBytes } from './patch-files/patch-entry.ts'
import { patchLockKeys, planPatch } from './patch-files/patch-plan.ts'

const description = `Create, update, move, or delete text files using a Codex patch. Put one patch in the input argument, without Markdown fences or commentary.

Start with *** Begin Patch and end with *** End Patch. Use explicit paths, relative to the thread's working directory or absolute. Edit only files within the requested scope. Read affected files before editing, preserve unrelated changes, and keep each patch focused.

*** Begin Patch
*** Add File: src/new.txt
+new file contents
*** Update File: src/current.txt
*** Move to: src/renamed.txt
@@
 existing context
-old contents
+new contents
*** End of File
*** Delete File: src/obsolete.txt
*** End Patch

- Add File: prefix every content line with +, including empty lines. Use Update File to edit an existing file.
- Delete File: provide only the header and exact path, with no body.
- Update File: use @@ or @@ <locator> to start each chunk. Prefix context with a space, deletions with -, and insertions with +. Supply enough context to locate the change uniquely. An optional *** Move to: <path> follows the update header and still requires a chunk. Use *** End of File when the chunk must match the end of the file.

Harness validates the entire patch before changing files. If it fails, read the error and check the affected files before retrying. After success, inspect the changes and run the relevant checks.`

const patchFailure = (error: unknown) => new ToolFailure({ message: fileErrorMessage(error) })

const lockFailure = ({ reason }: FileMutationLockError) =>
  new ToolFailure({
    message:
      reason === 'Timeout'
        ? 'Another Harness process is changing these files. Read the affected files and retry.'
        : 'Could not lock the files that this patch changes.',
  })

const summary = (hunks: ReadonlyArray<PatchHunk>) => {
  const touched = [
    ...hunks.flatMap((hunk) => (hunk.kind === 'add' ? [`A ${hunk.path}`] : [])),
    ...hunks.flatMap((hunk) => (hunk.kind === 'update' ? [`M ${hunk.moveTo ?? hunk.path}`] : [])),
    ...hunks.flatMap((hunk) => (hunk.kind === 'delete' ? [`D ${hunk.path}`] : [])),
  ]

  return ['Success. Updated the following files:', ...touched, ''].join('\n')
}

const parsedPatch = Option.liftThrowable(parsePatch)

export const makeApplyPatchWithCommit = (commit: typeof commitPatch) =>
  Effect.map(FileMutationLocks, (locks) =>
    defineTool({
      name: 'apply_patch',
      description,
      inputSchema: Schema.Struct({ input: Schema.NonEmptyString }),
      outputSchema: Schema.String,
      scriptInputKey: 'input',
      lockMode: 'exclusive',
      fileOperations: ({ input }) =>
        Option.getOrElse(parsedPatch(input), (): ReadonlyArray<PatchHunk> => []).flatMap((hunk) =>
          (hunk.kind === 'update' && hunk.moveTo ? [hunk.path, hunk.moveTo] : [hunk.path]).map(
            (path) => ({ operation: 'Changed', path: fileIdentity(path) }),
          ),
        ),
      run: ({ input }, { workingDirectory }) =>
        Effect.gen(function* () {
          if (Buffer.byteLength(input) > maxPatchFileBytes) {
            return yield* new ToolFailure({
              message: 'Patch input exceeds 4 MiB. Split the patch into smaller edits.',
            })
          }

          const hunks = yield* Effect.try({ try: () => parsePatch(input), catch: patchFailure })

          const keys = new Set(
            yield* Effect.tryPromise({
              try: (signal) => patchLockKeys(hunks, workingDirectory, signal),
              catch: patchFailure,
            }),
          )

          for (let attempt = 0; attempt < 3; attempt += 1) {
            const result = yield* locks
              .withPaths(
                [...keys],
                Effect.gen(function* () {
                  const plan = yield* Effect.tryPromise({
                    try: (signal) => planPatch(hunks, workingDirectory, signal),
                    catch: patchFailure,
                  })

                  const missingKeys = [...plan.lockKeys].filter((key) => !keys.has(key))

                  if (missingKeys.length) {
                    return { missingKeys }
                  }

                  const warnings = yield* Effect.uninterruptible(
                    Effect.tryPromise({ try: () => commit(plan), catch: patchFailure }),
                  )

                  return { output: [summary(hunks), ...warnings].join('\n') }
                }),
              )
              .pipe(Effect.catchTag('FileMutationLockError', (error) => lockFailure(error)))

            if ('output' in result) {
              return result.output
            }

            for (const key of result.missingKeys) {
              keys.add(key)
            }
          }

          return yield* new ToolFailure({
            message:
              'Patch paths changed while acquiring locks. Read the affected files and retry.',
          })
        }),
    }),
  )

export const makeApplyPatch = makeApplyPatchWithCommit(commitPatch)
