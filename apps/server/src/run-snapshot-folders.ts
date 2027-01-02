import { Effect, FiberMap, RcMap, Semaphore } from 'effect'

import { captureSnapshot, prepareSnapshot, shareSnapshot } from './run-snapshot-capture.ts'
import { SnapshotTimeout, SnapshotTooLarge } from './run-snapshot-git.ts'
import { scopeOfRef } from './run-snapshot-refs.ts'

const concurrentCaptures = 4
const rememberedFolders = 128
const repeatedTimeouts = 2

type FolderCapture = Parameters<typeof captureSnapshot>[0]

type Folder = {
  clock: number
  latest: { readonly at: number; readonly ref: string } | undefined
  timeouts: number
  endTimeouts: number
  prepared: boolean
}

const newFolder = (): Folder => ({
  clock: 0,
  latest: undefined,
  timeouts: 0,
  endTimeouts: 0,
  prepared: false,
})

const skipped = () => new SnapshotTimeout({ args: [] })

export const makeSnapshotFolders = Effect.gen(function* () {
  const captures = yield* Semaphore.make(concurrentCaptures)
  const preparations = yield* FiberMap.make<string>()
  const locks = yield* RcMap.make({ lookup: (_cwd: string) => Semaphore.make(1) })
  const folders = new Map<string, Folder>()
  const oversized = new Set<string>()

  const folderOf = (cwd: string) => {
    const folder = folders.get(cwd) ?? newFolder()

    folders.delete(cwd)

    folders.set(cwd, folder)

    if (folders.size > rememberedFolders) {
      folders.delete([...folders.keys()][0] ?? '')
    }

    return folder
  }

  const locked = <A, E, R>(cwd: string, work: Effect.Effect<A, E, R>) =>
    Effect.scoped(Effect.flatMap(RcMap.get(locks, cwd), (lock) => lock.withPermit(work)))

  const capture = (folder: Folder, input: FolderCapture) =>
    Effect.suspend(() => {
      const at = ++folder.clock

      return captureSnapshot(input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            folder.latest = { at, ref: input.ref }

            folder.timeouts = 0

            folder.prepared = false
          }),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            folder.timeouts++
          }),
        ),
      )
    }).pipe((work) => captures.withPermit(work))

  const prepare = (folder: Folder, input: FolderCapture) =>
    Effect.suspend(() => {
      if (folder.prepared) {
        return Effect.void
      }

      folder.prepared = true

      return FiberMap.run(
        preparations,
        input.cwd,
        prepareSnapshot(input).pipe(
          Effect.timeout('6 minutes'),
          Effect.tap(() =>
            Effect.sync(() => {
              folder.timeouts = 0
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning('Could not prepare the files of a large folder', { error }),
          ),
        ),
        { onlyIfMissing: true },
      )
    })

  return {
    captureStart: (input: FolderCapture) =>
      Effect.gen(function* () {
        if (oversized.has(scopeOfRef(input.ref))) {
          return yield* new SnapshotTooLarge({ bytes: 0 })
        }

        const folder = folderOf(input.cwd)

        if (folder.timeouts >= repeatedTimeouts || (yield* FiberMap.has(preparations, input.cwd))) {
          return yield* skipped()
        }

        const requested = ++folder.clock

        yield* locked(
          input.cwd,
          Effect.gen(function* () {
            const { latest } = folder

            const shared =
              latest !== undefined &&
              latest.at > requested &&
              (yield* shareSnapshot(input.cwd, latest.ref, input.ref, input.remember))

            if (!shared) {
              yield* capture(folder, input)
            }
          }),
        )
      }),
    captureEnd: (input: FolderCapture) =>
      Effect.suspend(() => {
        const folder = folderOf(input.cwd)
        const scope = scopeOfRef(input.ref)
        const before = folder.endTimeouts

        return locked(
          input.cwd,
          Effect.gen(function* () {
            if (folder.endTimeouts > before || (yield* FiberMap.has(preparations, input.cwd))) {
              return yield* skipped()
            }

            oversized.delete(scope)

            return yield* capture(folder, input)
          }),
        ).pipe(
          Effect.tapErrorTag('SnapshotTooLarge', () => Effect.sync(() => oversized.add(scope))),
          Effect.tapErrorTag('SnapshotTimeout', ({ args }) =>
            Effect.suspend(() => {
              if (args.length === 0) {
                return Effect.void
              }

              folder.timeouts++

              folder.endTimeouts++

              return prepare(folder, input)
            }),
          ),
        )
      }),
  }
})
