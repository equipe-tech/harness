import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'
import type { Scope } from 'effect'

import { git } from './git-checkout.ts'
import { captureSnapshot } from './run-snapshot-capture.ts'
import { readRunDiff, summarizeRepository } from './run-snapshot-diff.ts'
import { endRef } from './run-snapshot-refs.ts'

export const runWithFiles = <A, E>(
  work: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
) => work.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

export const snapshotThread = ThreadId.make('snapshot-thread')

export const writeFile = Effect.fnUntraced(function* (path: string, contents: string) {
  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(dirname(path), { recursive: true })

  yield* fs.writeFileString(path, contents)
})

export const initRepository = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(path, { recursive: true })

  for (const args of [
    ['init', '--quiet', '--initial-branch=main'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'Test'],
    ['config', 'commit.gpgsign', 'false'],
  ]) {
    yield* git(path, args)
  }
})

export const commitAll = (path: string, message: string) =>
  Effect.andThen(git(path, ['add', '-A']), git(path, ['commit', '--quiet', '-m', message]))

export const snapshotProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'harness-snap-' }))
  const project = join(root, 'project')

  yield* initRepository(project)

  yield* writeFile(join(project, 'README.md'), '# test\n')

  yield* commitAll(project, 'initial')

  return { root, project }
})

export const captureTurn = (cwd: string, ordinal: number, sizeLimit?: number) =>
  captureSnapshot({
    cwd,
    ref: endRef(snapshotThread, ordinal),
    previousRef: ordinal === 0 ? undefined : endRef(snapshotThread, ordinal - 1),
    sizeLimit,
  })

export const turnChanges = Effect.fnUntraced(function* (cwd: string, ordinal: number) {
  const ranges = yield* Effect.forEach(yield* captureTurn(cwd, ordinal), summarizeRepository)
  const saved = ranges.filter((range) => range !== undefined)
  const { files } = yield* readRunDiff(saved)

  return { saved, files }
})
