import { join } from 'node:path'

import type { DiffFile } from '@harness/contracts/pull-request-detail'
import { Effect, FileSystem } from 'effect'

import { listedFiles, trackedArguments } from './checkout-diff-source.ts'
import { checkoutPatches, diffArguments } from './checkout-diff.ts'
import { readGitStream } from './git-read.ts'
import { authoredPaths } from './run-snapshot-authorship.ts'
import type { CapturedRepository } from './run-snapshot-capture.ts'
import { snapshotGit } from './run-snapshot-git.ts'
import type { SavedRange } from './run-snapshot-store.ts'

const binaryFormat =
  /\.(?:pdf|png|jpe?g|gif|webp|avif|bmp|ico|icns|tiff?|heic|mp4|mov|webm|mkv|avi|mp3|wav|ogg|flac|m4a|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|rar|tar|sqlite3?|docx|xlsx|pptx|od[tsp]|epub)$/iu

const countedFile = (counts: RegExpExecArray, path: string, previousPath?: string) => {
  const binary = counts[1] === '-' || binaryFormat.test(path)

  return {
    path,
    previousPath,
    additions: binary ? 0 : Number(counts[1]),
    deletions: binary ? 0 : Number(counts[2]),
  }
}

const numstatFiles = (numstat: string) => {
  const records = numstat.split('\0')
  const files: Array<ReturnType<typeof countedFile>> = []

  for (let index = 0; index < records.length; index++) {
    const record = records[index] ?? ''
    const counts = /^(\d+|-)\t(\d+|-)\t/u.exec(record)
    const path = counts ? record.slice(counts[0].length) : ''

    if (counts && path !== '') {
      files.push(countedFile(counts, path))
    } else if (counts) {
      files.push(countedFile(counts, records[index + 2] ?? '', records[index + 1]))

      index += 2
    }
  }

  return files
}

const changedFiles = (cwd: string, from: string, to: string) =>
  snapshotGit(
    cwd,
    [
      '-c',
      'diff.relative=false',
      'diff',
      '--numstat',
      '-z',
      '--find-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      '--submodule=short',
      from,
      to,
      '--',
    ],
    { limit: 64 * 1024 * 1024 },
  ).pipe(Effect.map(({ stdout }) => numstatFiles(stdout)))

export const total = (counts: ReadonlyArray<number>) =>
  counts.reduce((sum, count) => sum + count, 0)

export const summarizeRepository = Effect.fnUntraced(function* (repository: CapturedRepository) {
  const { path, root, git, range } = repository

  if (range === undefined || range.unchanged) {
    return undefined
  }

  const [changed, authored] = yield* Effect.all(
    [
      changedFiles(root, range.from, range.to),
      authoredPaths(root, range).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning('Could not tell the files of a run from imported ones', {
              cause: error,
            }),
            undefined,
          ),
        ),
      ),
    ],
    { concurrency: 2 },
  )

  const files = changed.filter(
    (file) =>
      authored === undefined ||
      authored.has(file.path) ||
      (file.previousPath !== undefined && authored.has(file.previousPath)),
  )

  if (files.length === 0) {
    return undefined
  }

  const listed = files
    .slice(0, listedFiles)
    .flatMap((file) =>
      file.previousPath === undefined ? [file.path] : [file.previousPath, file.path],
    )

  return {
    path,
    root,
    git,
    from: range.from,
    to: range.to,
    files: files.length,
    additions: total(files.map(({ additions }) => additions)),
    deletions: total(files.map(({ deletions }) => deletions)),
    only: files.length === changed.length ? null : listed,
  } satisfies SavedRange
})

const shownFile = (folder: string, file: DiffFile): DiffFile => ({
  ...file,
  path: folder + file.path,
  ...(file.previousPath !== undefined && { previousPath: folder + file.previousPath }),
  ...(binaryFormat.test(file.path) && { additions: 0, deletions: 0, patch: null }),
})

export const readRunDiff = Effect.fnUntraced(function* (ranges: ReadonlyArray<SavedRange>) {
  const fs = yield* FileSystem.FileSystem
  const patches = checkoutPatches()

  const read = yield* Effect.forEach(ranges, ({ path, root, git, from, to, only }) =>
    Effect.gen(function* () {
      const present = yield* fs.exists(join(root, '.git')).pipe(Effect.orElseSucceed(() => false))

      const { files } = yield* readGitStream(
        present ? root : git,
        [
          ...(present ? [] : [`--git-dir=${git}`]),
          '-c',
          'diff.relative=false',
          ...diffArguments,
          ...trackedArguments,
          '--ignore-submodules=none',
          '--patch',
          '-z',
          from,
          to,
          '--',
          ...(only ?? []).map((name) => `:(top,literal)${name}`),
        ],
        patches.tracked,
      )

      return files.map((file) => shownFile(path, file))
    }),
  )

  return {
    base: 'HEAD',
    head: null,
    files: read.flat().slice(0, listedFiles),
    total: total(ranges.map(({ files }) => files)),
  }
})
