import { join } from 'node:path'

import { Clock, Effect, FileSystem } from 'effect'

import {
  durableWrite,
  snapshotConfig,
  snapshotGit,
  snapshotGitText,
  StaleSnapshotIndex,
} from './run-snapshot-git.ts'
import type { SnapshotTimeout } from './run-snapshot-git.ts'
import { claimIndex } from './run-snapshot-index-claim.ts'
import { indexFingerprint, indexLocation, saveIndex } from './run-snapshot-index.ts'
import {
  checkNewObjects,
  makeScratch,
  publishLfsObjects,
  publishObjects,
} from './run-snapshot-objects.ts'
import type { Scratch } from './run-snapshot-objects.ts'
import {
  capturedAtTrailer,
  deleteSnapshotRefs,
  headMarkOf,
  headMarkTrailer,
  readHeadMoves,
  readSnapshot,
  scopeOfRef,
  scopeRefs,
  snapshotIdentity,
  writeSnapshotRef,
} from './run-snapshot-refs.ts'
import { populatedSubmodules, snapshotRepository } from './run-snapshot-repository.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'
import { addStagedOnly, requireTracked, restageFiles, stageFiles } from './run-snapshot-staging.ts'
import { switchedStart, writeTree } from './run-snapshot-switch.ts'
import { buildIndex } from './run-snapshot-working-index.ts'

const preparationTimeout = 5 * 60_000
const submoduleCaptures = 4

type CaptureInput = {
  readonly cwd: string
  readonly ref: string
  readonly previousRef?: string | undefined
  readonly sizeLimit?: number | undefined
  readonly remember?: ((git: string) => Effect.Effect<void>) | undefined
}

type CaptureMode = { readonly rebuild: boolean; readonly preparing: boolean }

export type SnapshotRange = {
  readonly from: string
  readonly to: string
  readonly fromCapturedAt: string
  readonly startHead: string
  readonly endHead: string
  readonly unchanged: boolean
}

export type CapturedRepository = {
  readonly path: string
  readonly root: string
  readonly git: string
  readonly range: SnapshotRange | undefined
}

const attributesChanged = (cwd: string, scratch: Scratch, before: string, after: string) =>
  before === after
    ? Effect.succeed(false)
    : snapshotGitText(
        cwd,
        [
          'diff-tree',
          '-r',
          '-z',
          '--name-only',
          '--no-renames',
          before,
          after,
          '--',
          ':(top,glob)**/.gitattributes',
        ],
        { env: scratch.environment },
      ).pipe(Effect.map((changed) => changed !== ''))

const prepareIndex = Effect.fnUntraced(function* (
  repository: SnapshotRepository,
  scratch: Scratch,
  ref: string,
  rebuild: boolean,
) {
  const keeps = repository.head !== undefined && !repository.sparse && !repository.ignored

  const kept = keeps
    ? {
        location: indexLocation(repository, scopeOfRef(ref)),
        fingerprint: yield* indexFingerprint(repository),
      }
    : undefined

  const claimed =
    kept && !rebuild
      ? yield* claimIndex(repository, scratch, kept.location, kept.fingerprint)
      : undefined

  if (claimed === undefined) {
    yield* buildIndex(repository, scratch)
  }

  return { kept, claimed }
})

const checkSize = Effect.fnUntraced(function* (
  { cwd, ref, sizeLimit }: CaptureInput,
  scratch: Scratch,
) {
  yield* checkNewObjects(scratch, sizeLimit).pipe(
    Effect.catchTag('SnapshotTooLarge', (error) =>
      Effect.flatMap(scopeRefs(cwd, scopeOfRef(ref)), (saved) =>
        saved.some((name) => !name.endsWith('-refused-start')) ? Effect.fail(error) : Effect.void,
      ),
    ),
  )
})

const publish = (cwd: string, scratch: Scratch) =>
  Effect.andThen(publishLfsObjects(cwd, scratch), publishObjects(scratch))

const openCapture = Effect.fnUntraced(function* (
  { cwd, previousRef }: CaptureInput,
  { common, head }: SnapshotRepository,
) {
  const { moves, previous } = yield* Effect.all(
    {
      moves: head === undefined ? Effect.succeed([]) : readHeadMoves(cwd),
      previous:
        previousRef === undefined ? Effect.succeed(undefined) : readSnapshot(cwd, previousRef),
    },
    { concurrency: 2 },
  )

  const created = yield* makeScratch(common)
  const config = snapshotConfig(cwd, ['lfs.storage', created.lfs])
  const scratch = { ...created, environment: { ...created.environment, ...config } }

  return { moves, previous, scratch }
})

type OpenCapture = Effect.Success<ReturnType<typeof openCapture>>

const stageCapture = Effect.fnUntraced(function* (
  input: CaptureInput,
  repository: SnapshotRepository,
  scratch: Scratch,
  { rebuild, preparing }: CaptureMode,
) {
  const { kept, claimed } = yield* prepareIndex(repository, scratch, input.ref, rebuild)

  yield* addStagedOnly(repository, scratch)

  yield* requireTracked(repository, scratch)

  yield* claimed === undefined
    ? stageFiles(repository, scratch, preparing ? preparationTimeout : undefined)
    : restageFiles(repository, scratch)

  yield* checkSize(input, scratch)

  const tree = yield* writeTree(input.cwd, scratch)

  if (claimed !== undefined && (yield* attributesChanged(input.cwd, scratch, claimed, tree))) {
    return yield* new StaleSnapshotIndex()
  }

  const keep = (index: string) =>
    kept ? saveIndex(kept.location, index, tree, kept.fingerprint) : Effect.void

  return { tree, keep }
})

const snapshotMessage = (ref: string, capturedAt: number, mark: string | undefined) =>
  [
    `harness checkpoint ref=${ref}`,
    '',
    `${capturedAtTrailer}: ${capturedAt}`,
    ...(mark === undefined ? [] : [`${headMarkTrailer}: ${mark}`]),
  ].join('\n')

const commitCapture = Effect.fnUntraced(function* (
  { cwd, ref }: CaptureInput,
  repository: SnapshotRepository,
  { moves, previous, scratch }: OpenCapture,
  tree: string,
) {
  const { head } = repository
  const capturedAt = yield* Clock.currentTimeMillis
  const start = previous && (yield* switchedStart(repository, scratch, moves, previous, ref))

  const parents = [head, start?.commit].flatMap((parent) =>
    parent === undefined ? [] : ['-p', parent],
  )

  const message = snapshotMessage(ref, capturedAt, headMarkOf(moves, head))

  const to = yield* snapshotGitText(
    cwd,
    [...durableWrite, 'commit-tree', tree, ...parents, '-m', message],
    { env: { ...scratch.environment, ...snapshotIdentity } },
  )

  yield* publish(cwd, scratch)

  yield* writeSnapshotRef(cwd, ref, to)

  if (previous === undefined) {
    return undefined
  }

  const from = start ?? { ...previous, landedOn: previous.head }

  return {
    from: from.commit,
    to,
    fromCapturedAt: previous.capturedAt,
    startHead: from.landedOn,
    endHead: head ?? '',
    unchanged: tree === from.tree,
  }
})

const captureRepository = Effect.fnUntraced(function* (
  input: CaptureInput,
  repository: SnapshotRepository,
  mode: CaptureMode,
) {
  const fs = yield* FileSystem.FileSystem
  const opened = yield* openCapture(input, repository)
  const { scratch } = opened
  const { tree, keep } = yield* stageCapture(input, repository, scratch, mode)

  if (mode.preparing) {
    yield* publish(input.cwd, scratch)

    yield* keep(scratch.index)

    return undefined
  }

  yield* fs.link(scratch.index, scratch.kept).pipe(Effect.ignore)

  const range = yield* commitCapture(input, repository, opened, tree)

  yield* keep(scratch.kept)

  return range
}, Effect.scoped)

const captureOnce = (input: CaptureInput, repository: SnapshotRepository, preparing = false) =>
  captureRepository(input, repository, { rebuild: preparing, preparing }).pipe(
    Effect.catchTag('StaleSnapshotIndex', () =>
      captureRepository(input, repository, { rebuild: true, preparing }),
    ),
  )

const captureSubmodule = (
  input: CaptureInput,
  parent: string,
  path: string,
): ReturnType<typeof captureTree> => {
  const cwd = join(input.cwd, path)

  return captureTree({ ...input, cwd }, `${parent}${path}/`).pipe(
    Effect.catch((error) =>
      Effect.logWarning('Could not save the files of a submodule', { cwd, cause: error }).pipe(
        Effect.andThen(deleteSnapshotRefs(cwd, [input.ref]).pipe(Effect.ignore)),
        Effect.as([]),
      ),
    ),
  )
}

const captureTree = (
  input: CaptureInput,
  path: string,
): Effect.Effect<
  ReadonlyArray<CapturedRepository>,
  Effect.Error<ReturnType<typeof captureOnce>> | SnapshotTimeout,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const repository = yield* snapshotRepository(input.cwd)

    yield* input.remember?.(repository.common) ?? Effect.void

    const range = yield* captureOnce(input, repository)

    const submodules = yield* populatedSubmodules(repository).pipe(
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning('Could not list the submodules of a run', { cause: error }),
          [],
        ),
      ),
    )

    const nested = yield* Effect.forEach(
      submodules,
      (folder) => captureSubmodule(input, path + repository.prefix, folder),
      { concurrency: submoduleCaptures },
    )

    return [{ path, root: repository.root, git: repository.common, range }, ...nested.flat()]
  })

export const captureSnapshot = (input: CaptureInput) => captureTree(input, '')

export const prepareSnapshot = (input: CaptureInput) =>
  Effect.flatMap(snapshotRepository(input.cwd), (repository) =>
    captureOnce(input, repository, true),
  ).pipe(Effect.asVoid)

export const shareSnapshot = Effect.fnUntraced(function* (
  cwd: string,
  from: string,
  to: string,
  remember: CaptureInput['remember'],
) {
  const repository = yield* snapshotRepository(cwd)

  yield* remember?.(repository.common) ?? Effect.void

  const folders = [cwd, ...(yield* populatedSubmodules(repository)).map((path) => join(cwd, path))]

  for (const folder of folders) {
    const { code } = yield* snapshotGit(folder, ['update-ref', to, `${from}^{commit}`], {
      allowFailure: true,
    })

    if (code !== 0 && folder === cwd) {
      return false
    }
  }

  return true
})
