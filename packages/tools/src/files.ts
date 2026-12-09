import { extname, sep } from 'node:path'

import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { Effect, Schema, Stream } from 'effect'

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
      description: 'A file name or partial path. Allows typos. Use either query or glob.',
    }),
  ),
  glob: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'A ripgrep glob, for example src/**/*.ts. Use either query or glob.',
    }),
  ),
  path: ripgrepPathArgument,
  limit: resultLimitArgument,
}).check(
  Schema.makeFilter(
    ({ query, glob }) =>
      (query === undefined) !== (glob === undefined) || 'Provide exactly one of query or glob.',
  ),
)

const distanceAt = (row: ReadonlyArray<number>, index: number) => row[index] ?? Infinity

const editDistance = (query: string, candidate: string) => {
  let twoRowsBack: ReadonlyArray<number> = []
  let previous = Array.from({ length: candidate.length + 1 }, (_, index) => index)

  for (const [offset, char] of query.split('').entries()) {
    const row = [offset + 1]

    for (let column = 0; column < candidate.length; column += 1) {
      const other = candidate[column]
      const cost = char === other ? 0 : 1

      const transposed =
        offset > 0 && column > 0 && char === candidate[column - 1] && query[offset - 1] === other

      const transpose = transposed ? distanceAt(twoRowsBack, column - 1) + 1 : Infinity

      row.push(
        Math.min(
          distanceAt(previous, column + 1) + 1,
          distanceAt(row, column) + 1,
          distanceAt(previous, column) + cost,
          transpose,
        ),
      )
    }

    twoRowsBack = previous

    previous = row
  }

  return distanceAt(previous, candidate.length)
}

type RankedPath = { readonly path: string; readonly rank: number; readonly depth: number }

const rankFile = (path: string, query: string | undefined): RankedPath => {
  const segments = path.toLowerCase().split('/')
  const depth = segments.length

  const basename = segments.at(-1) ?? ''

  if (query === undefined || basename === query) {
    return { path, rank: 0, depth }
  }

  if (segments.join('/').includes(query)) {
    return { path, rank: 1, depth }
  }

  const maxEdits = Math.min(4, Math.max(1, Math.floor(query.length / 3)))
  const queryDepth = query.split('/').length
  const extension = extname(basename)

  const candidates =
    queryDepth === 1
      ? [...segments, ...(extension ? [basename.slice(0, -extension.length)] : [])]
      : [segments.slice(-queryDepth).join('/')]

  let distance = Infinity

  for (const candidate of candidates) {
    if (Math.abs(query.length - candidate.length) <= maxEdits) {
      distance = Math.min(distance, editDistance(query, candidate))
    }
  }

  return { path, rank: distance <= maxEdits ? 1 + distance : Infinity, depth }
}

const normalizeQuery = (query: string) => {
  const path = sep === '\\' ? query.replaceAll('\\', '/') : query

  return path.toLowerCase().replace(/^(?:\.\/)+/, '')
}

const comparePaths = (a: RankedPath, b: RankedPath) =>
  a.rank - b.rank || a.depth - b.depth || (a.path < b.path ? -1 : Number(a.path > b.path))

const insertCandidate = (paths: Array<RankedPath>, limit: number, candidate: RankedPath) => {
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

const renderPaths = (paths: ReadonlyArray<RankedPath>, total: number) => {
  const rows: Array<string> = []
  let bytes = 0

  for (const file of paths) {
    const path = formatRipgrepPath(file.path)

    bytes += Buffer.byteLength(path) + 1

    if (bytes > toolOutputLimit - 200) {
      break
    }

    rows.push(path)
  }

  const more = total - rows.length

  if (more > 0) {
    rows.push(`[${more} more ${more === 1 ? 'file' : 'files'}. Narrow query, path, or glob.]`)
  }

  return rows.join('\n') || 'No matching files found.'
}

const rankInto = (
  paths: Array<RankedPath>,
  limit: number,
  query: string | undefined,
  files: Iterable<string>,
) => {
  let found = 0

  for (const file of files) {
    const candidate = rankFile(file, query)

    if (Number.isFinite(candidate.rank)) {
      found += 1

      insertCandidate(paths, limit, candidate)
    }
  }

  return found
}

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
  Effect.gen(function* () {
    const paths: Array<RankedPath> = []
    let total = 0

    yield* run(target, ['--files', '--null', ...flags], (stdout) =>
      stdout.pipe(
        Stream.mapAccum(() => '', splitPaths),
        Stream.grouped(32),
        Stream.runForEach((batch) =>
          Effect.gen(function* () {
            yield* Effect.yieldNow

            total += rankInto(
              paths,
              limit,
              query,
              batch.map((file) => target.display(file)),
            )
          }),
        ),
      ),
    )

    return { paths, total }
  })

export const makeFileSearch = Effect.map(
  makeRipgrep,
  (ripgrep) => (directory: string, query: string, limit: number) =>
    Effect.gen(function* () {
      const target = yield* ripgrep.resolveTarget(directory)
      const { paths } = yield* rankFiles(ripgrep, target, [], searchQuery(query), limit)

      return paths.map(({ path }) => path)
    }),
)

export const rankedPathList = (files: ReadonlyArray<string>, query: string, limit: number) => {
  const paths: Array<RankedPath> = []

  rankInto(paths, limit, searchQuery(query), files)

  return paths.map(({ path }) => path)
}

export const makeFiles = (ripgrep: Ripgrep): Tool =>
  defineTool({
    name: 'files',
    description: 'Find files by name, partial path, or glob. Name queries allow typos.',
    inputSchema: filesArguments,
    outputSchema: Schema.String,
    lockMode: 'shared',
    run: ({ query, glob, path, limit = 100 }, { workingDirectory }) =>
      Effect.gen(function* () {
        const normalizedQuery = query === undefined ? undefined : normalizeQuery(query)

        if (normalizedQuery === '') {
          return yield* new ToolFailure({
            message: 'Query is empty after removing leading ./ segments.',
          })
        }

        const target = yield* ripgrep.resolveTarget(workingDirectory, path)

        const { paths, total } = yield* rankFiles(
          ripgrep,
          target,
          ripgrepGlobFlags(glob),
          normalizedQuery,
          limit,
        )

        return renderPaths(paths, total)
      }),
  })
