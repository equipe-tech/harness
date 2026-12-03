import { extname } from 'node:path'

import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { defineTool } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { Effect, Schema, Stream } from 'effect'

import {
  formatRipgrepPath,
  relativeRipgrepPath,
  resolveRipgrepTarget,
  resultLimitArgument,
  ripgrepGlobFlags,
  ripgrepPathArgument,
} from './ripgrep.ts'
import type { Ripgrep } from './ripgrep.ts'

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

const renderPaths = (paths: ReadonlyArray<RankedPath>, limit: number) => {
  const rows: Array<string> = []
  let bytes = 0

  for (const file of paths.slice(0, limit)) {
    const path = formatRipgrepPath(file.path)

    bytes += Buffer.byteLength(path) + 1

    if (bytes > toolOutputLimit - 200) {
      break
    }

    rows.push(path)
  }

  const more = paths.length - rows.length

  if (more > 0) {
    rows.push(`[${more} more ${more === 1 ? 'file' : 'files'}. Narrow query, path, or glob.]`)
  }

  return rows.join('\n') || 'No matching files found.'
}

export const makeFiles = (ripgrep: Ripgrep): Tool =>
  defineTool({
    name: 'files',
    description: 'Find files by name, partial path, or glob. Name queries allow typos.',
    inputSchema: filesArguments,
    lockMode: 'shared',
    run: ({ query, glob, path, limit = 100 }, { workingDirectory }) =>
      Effect.gen(function* () {
        const target = yield* resolveRipgrepTarget(workingDirectory, path)

        const output = yield* ripgrep(
          target,
          ['--files', '--null', ...ripgrepGlobFlags(glob)],
          Stream.mkString,
        )

        const normalizedQuery = query
          ?.toLowerCase()
          .replaceAll('\\', '/')
          .replace(/^(?:\.\/)+/, '')

        const paths = output
          .split('\0')
          .filter(Boolean)
          .map((file) =>
            rankFile(relativeRipgrepPath(workingDirectory, target.cwd, file), normalizedQuery),
          )
          .filter(({ rank }) => Number.isFinite(rank))

        paths.sort(
          (a, b) =>
            a.rank - b.rank ||
            a.depth - b.depth ||
            (a.path < b.path ? -1 : Number(a.path > b.path)),
        )

        return renderPaths(paths, limit)
      }),
  })
