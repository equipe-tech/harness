import { extname, sep } from 'node:path'

import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { Effect, Schema, Stream } from 'effect'

import { makeFileNameDistance } from './file-name-distance.ts'
import {
  formatRipgrepPath,
  makeRipgrep,
  resultLimitArgument,
  ripgrepGlobFlags,
  ripgrepPathArgument,
} from './ripgrep.ts'
import type { Ripgrep, RipgrepTarget } from './ripgrep.ts'

const filesArguments = Schema.Struct({
  query: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(256)).annotate({
      description: 'A file name or partial path. Allows typos.',
    }),
  ),
  glob: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'A ripgrep glob, for example src/**/*.ts.',
    }),
  ),
  path: ripgrepPathArgument,
  limit: resultLimitArgument,
})

type RankedPath = { readonly path: string; readonly rank: number; readonly depth: number }

const pathDepth = (path: string) => {
  let depth = 1

  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    depth++
  }

  return depth
}

const suffix = (path: string, depth: number) => {
  let offset = path.length

  for (let index = 0; index < depth; index++) {
    if (offset <= 0) {
      return path
    }

    offset = path.lastIndexOf('/', offset - 1)
  }

  return path.slice(offset + 1)
}

const makeRanker = (query: string | undefined) => {
  if (query === undefined) {
    return (path: string) => ({ path, rank: 0, depth: pathDepth(path) })
  }

  const queryDepth = pathDepth(query)
  const distance = makeFileNameDistance(query)

  const score = (path: string) => {
    const basename = path.slice(path.lastIndexOf('/') + 1)

    if (basename === query) {
      return 0
    }

    if (path.includes(query)) {
      return 1
    }

    if (queryDepth > 1) {
      return 1 + distance(suffix(path, queryDepth))
    }

    let best = distance(basename)
    const extension = extname(basename)

    if (extension && best > 1) {
      best = Math.min(best, distance(basename.slice(0, -extension.length)))
    }

    let right = path.length - basename.length - 1

    while (right >= 0 && best > 1) {
      const left = right > 0 ? path.lastIndexOf('/', right - 1) + 1 : 0

      best = Math.min(best, distance(path.slice(left, right)))

      right = left - 1
    }

    return 1 + best
  }

  return (path: string) => {
    const rank = score(path.toLowerCase())

    return { path, rank, depth: Number.isFinite(rank) ? pathDepth(path) : 0 }
  }
}

const normalizeQuery = (query: string) => {
  const path = sep === '\\' ? query.replaceAll('\\', '/') : query

  return path.toLowerCase().replace(/^(?:\.\/)+/, '')
}

const comparePaths = (a: RankedPath, b: RankedPath) =>
  a.rank - b.rank || a.depth - b.depth || (a.path < b.path ? -1 : Number(a.path > b.path))

const insertCandidate = (paths: Array<RankedPath>, limit: number, candidate: RankedPath) => {
  const last = paths[limit - 1]

  if (last && comparePaths(last, candidate) <= 0) {
    return
  }

  let start = 0
  let end = paths.length

  while (start < end) {
    const middle = Math.floor((start + end) / 2)
    const current = paths[middle]

    if (current !== undefined && comparePaths(current, candidate) <= 0) {
      start = middle + 1
    } else {
      end = middle
    }
  }

  if (start < limit) {
    paths.splice(start, 0, candidate)

    if (paths.length > limit) {
      paths.pop()
    }
  }
}

const splitPaths = (pending: string, chunk: string): readonly [string, ReadonlyArray<string>] => {
  const paths = (pending + chunk).split('\0')
  const remainder = paths.pop() ?? ''

  return [remainder, paths]
}

const renderPaths = (
  paths: ReadonlyArray<RankedPath>,
  total: number,
  notes: ReadonlyArray<string>,
) => {
  const budget = toolOutputLimit - 200 - Buffer.byteLength(notes.join('\n'))
  const rows: Array<string> = []
  let bytes = 0

  for (const file of paths) {
    const path = formatRipgrepPath(file.path)

    bytes += Buffer.byteLength(path) + 1

    if (bytes > budget) {
      break
    }

    rows.push(path)
  }

  const more = total - rows.length

  if (more > 0) {
    rows.push(`[${more} more ${more === 1 ? 'file' : 'files'}. Narrow query, path, or glob.]`)
  }

  return [rows.join('\n') || 'No matching files found.', ...notes].join('\n')
}

const batchSize = 256

const collectPaths = <E>(
  files: Stream.Stream<string, E>,
  query: string | undefined,
  limit: number,
  display?: RipgrepTarget['display'],
) =>
  Effect.gen(function* () {
    const rank = makeRanker(query)
    const paths: Array<RankedPath> = []
    let total = 0
    let scanned = false

    yield* Stream.runForEachArray(files, (batch) =>
      Effect.gen(function* () {
        yield* Effect.yieldNow

        scanned = true

        for (const file of batch) {
          const candidate = rank(display ? display(file) : file)

          if (Number.isFinite(candidate.rank)) {
            total++

            insertCandidate(paths, limit, candidate)
          }
        }
      }),
    )

    return { paths, total, scanned }
  })

const searchQuery = (query: string) => {
  const normalized = normalizeQuery(query)

  return normalized === '' ? undefined : normalized
}

const rankFiles = (
  { run }: Ripgrep,
  target: RipgrepTarget,
  flags: ReadonlyArray<string>,
  query: string | undefined,
  limit: number,
) =>
  run(target, ['--files', '--null', ...flags], (stdout) =>
    collectPaths(
      stdout.pipe(
        Stream.mapAccum(() => '', splitPaths),
        Stream.rechunk(batchSize),
      ),
      query,
      limit,
      target.display,
    ),
  )

export const makeFileSearch = Effect.map(
  makeRipgrep,
  (ripgrep) => (directory: string, query: string, limit: number) =>
    Effect.gen(function* () {
      const target = yield* ripgrep.resolveTarget(directory)
      const { paths } = yield* rankFiles(ripgrep, target, [], searchQuery(query), limit)

      return paths.map(({ path }) => path)
    }),
)

export const rankedPathList = (files: Iterable<string>, query: string, limit: number) =>
  Effect.map(
    collectPaths(Stream.fromIterable(files, { chunkSize: batchSize }), searchQuery(query), limit),
    ({ paths }) => paths.map(({ path }) => path),
  )

const filesTool = compileTool({
  name: 'files',
  description: 'Find files by name, partial path, or glob. Name queries allow typos.',
  inputSchema: filesArguments,
  outputSchema: Schema.String,
  lockMode: 'shared',
  readOnly: true,
})

export const makeFiles = (ripgrep: Ripgrep): Tool =>
  filesTool.bind(({ query, glob, path, limit = 100 }, { workingDirectory }) =>
    Effect.gen(function* () {
      const normalizedQuery = query === undefined ? undefined : normalizeQuery(query)

      if (normalizedQuery === '') {
        return yield* new ToolFailure({
          message: 'Query is empty after removing leading ./ segments.',
        })
      }

      const target = yield* ripgrep.resolveTarget(workingDirectory, path)

      const { paths, total, notes } = yield* rankFiles(
        ripgrep,
        target,
        ripgrepGlobFlags(glob),
        normalizedQuery,
        limit,
      )

      return renderPaths(paths, total, notes)
    }),
  )
