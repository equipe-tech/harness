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

const description = `Send one raw text patch without fences or commentary. Use absolute or relative paths. Read first and preserve unrelated changes.

*** Begin Patch
*** Add File: new.txt
+contents
*** Update File: old.txt
*** Move to: renamed.txt
@@
 context
-old
+new
*** End of File
*** Delete File: obsolete.txt
*** End Patch

Add: prefix all lines with +, even blanks. Delete: path only. Update: optional Move to, then chunks starting @@ or @@ <locator>. Prefix unique context with space, deletions with -, insertions with +. End of File anchors a chunk at EOF. Check files before retrying errors and verify changes.`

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
