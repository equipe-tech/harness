import { beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { makeApplyPatch } from './apply-patch.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'

const editFirst = (old: string, next: string) =>
  `*** Begin Patch\n*** Update File: first\n@@\n-${old}\n+${next}\n*** End Patch`

const waitForReady = async (stdout: ReadableStream<Uint8Array>) => {
  const stream = stdout.getReader()

  const first = await stream.read()

  stream.releaseLock()

  if (new TextDecoder().decode(first.value) !== 'ready\n') {
    throw new Error('Child exited before it was ready')
  }
}

const patchDuringRollbackWindow = async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-apply-patch-processes-'))

  const lockDirectory = join(cwd, 'patch-locks')
  const first = join(cwd, 'first')

  const apply = (patch: string) =>
    Effect.runPromise(
      makeApplyPatch.pipe(
        Effect.flatMap((tool) => tool.prepare({ input: patch })),
        Effect.flatMap((invoke) =>
          invoke.run({
            workingDirectory: cwd,
            threadId: ThreadId.make('contender'),
            runId: RunId.make('run'),
            toolCallId: ToolCallId.make('patch'),
          }),
        ),
        Effect.result,
        Effect.provide(
          FileMutationLocks.layerDirectory(lockDirectory, 0).pipe(
            Layer.provide(BunFileSystem.layer),
          ),
        ),
        Effect.timeout('30 seconds'),
      ),
    )

  await writeFile(first, 'old\n')

  await writeFile(join(cwd, 'second'), 'old\n')

  const holder = Bun.spawn(
    [
      process.execPath,
      new URL('./apply-patch-process.fixture.ts', import.meta.url).pathname,
      cwd,
      lockDirectory,
    ],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
  )

  try {
    await waitForReady(holder.stdout)

    const duringHolder = await readFile(first, 'utf8')

    const contended = await apply(editFirst('new', 'contended'))

    await holder.stdin.end()

    const holderExit = await holder.exited

    const afterRollback = await readFile(first, 'utf8')

    const retried = await apply(editFirst('old', 'retried'))

    return {
      duringHolder,
      contended: contended._tag,
      holderExit,
      afterRollback,
      retried: retried._tag,
      final: await readFile(first, 'utf8'),
    }
  } finally {
    holder.kill()

    await rm(cwd, { recursive: true, force: true })
  }
}

let result: Awaited<ReturnType<typeof patchDuringRollbackWindow>>

beforeAll(async () => {
  result = await patchDuringRollbackWindow()
})

test('a patch cannot change a file that a patch in another process can still roll back', () => {
  expect(result).toEqual({
    duringHolder: 'new\n',
    contended: 'Failure',
    holderExit: 0,
    afterRollback: 'old\n',
    retried: 'Success',
    final: 'retried\n',
  })
})
