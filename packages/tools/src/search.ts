import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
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

const searchArguments = Schema.Struct({
  pattern: Schema.NonEmptyString.annotate({
    description: 'Regex, or plain text when literal is true.',
  }),
  path: ripgrepPathArgument,
  glob: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'Ripgrep glob relative to the search directory, for example **/*.ts.',
    }),
  ),
  ignoreCase: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Ignore case.' })),
  literal: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'Match the pattern as plain text.' }),
  ),
  context: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })).annotate({
      description: 'Lines of context on each side, up to 20. Defaults to 0.',
    }),
  ),
  limit: resultLimitArgument,
})

const rgText = Schema.Union([
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ bytes: Schema.StringFromBase64 }),
])

const lineRecord = Schema.Struct({
  type: Schema.Literals(['match', 'context']),
  data: Schema.Struct({ path: rgText, lines: rgText, line_number: Schema.Int }),
})

const decodeRecord = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Union([
      lineRecord,
      Schema.Struct({ type: Schema.Literals(['begin', 'end', 'summary']) }),
    ]),
  ),
)

const textOf = (value: typeof rgText.Type) => ('text' in value ? value.text : value.bytes)

type SearchLine = {
  readonly path: string
  readonly number: number
  readonly text: string
}

const linePreview = (text: string) => {
  const line = text.replace(/\r?\n$/, '')

  return line.length <= 500
    ? line
    : `${line.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '')} [line truncated]`
}

const formatLine = ({ path, number, text }: SearchLine, separator: ':' | '-') =>
  `${formatRipgrepPath(path)}${separator}${number}${separator} ${text}`

class SearchWindow {
  private readonly rows: Array<string> = []
  private pending: Array<SearchLine> = []
  private lastMatch: SearchLine | undefined
  private matches = 0
  private shown = 0
  private bytes = 0
  private full = false

  constructor(
    private readonly limit: number,
    private readonly context: number,
  ) {}

  private append(rows: ReadonlyArray<string>) {
    const bytes = rows.reduce((total, row) => total + Buffer.byteLength(row) + 1, 0)

    if (this.full || this.bytes + bytes > toolOutputLimit - 200) {
      this.full = true

      return false
    }

    this.rows.push(...rows)

    this.bytes += bytes

    return true
  }

  addMatch(line: SearchLine) {
    this.matches += 1

    if (this.shown >= this.limit || this.full) {
      return
    }

    const leading = this.pending.filter(
      (row) => row.path === line.path && row.number >= line.number - this.context,
    )

    this.pending = []

    if (this.append([...leading.map((row) => formatLine(row, '-')), formatLine(line, ':')])) {
      this.shown += 1
      this.lastMatch = line
    }
  }

  addContext(line: SearchLine) {
    const last = this.lastMatch

    if (last && last.path === line.path && line.number - last.number <= this.context) {
      this.append([formatLine(line, '-')])
    } else if (this.shown < this.limit && !this.full) {
      this.pending.push(line)

      if (this.pending.length > this.context) {
        this.pending.shift()
      }
    }
  }

  render() {
    if (this.matches === 0) {
      return 'No matches found.'
    }

    const more = this.matches - this.shown

    if (more > 0) {
      this.rows.push(
        `[${more} more ${more === 1 ? 'matching line' : 'matching lines'}. Narrow pattern, path, or glob.]`,
      )
    } else if (this.full) {
      this.rows.push('[Context truncated. Reduce context or narrow the search.]')
    }

    return this.rows.join('\n')
  }
}

export const makeSearch = (ripgrep: Ripgrep): Tool =>
  defineTool({
    name: 'search',
    description:
      'Search file contents with a regex by default. Set literal for plain text. Use files to find names.',
    inputSchema: searchArguments,
    lockMode: 'shared',
    run: (
      { pattern, path, glob, ignoreCase, literal, context = 0, limit = 100 },
      { workingDirectory },
    ) =>
      Effect.gen(function* () {
        const target = yield* resolveRipgrepTarget(workingDirectory, path)

        const flags = [
          '--json',
          `--context=${context}`,
          `--regexp=${pattern}`,
          ...(ignoreCase ? ['--ignore-case'] : []),
          ...(literal ? ['--fixed-strings'] : []),
          ...ripgrepGlobFlags(glob),
        ]

        const window = new SearchWindow(limit, context)

        yield* ripgrep(target, flags, (stdout) =>
          stdout.pipe(
            Stream.splitLines,
            Stream.mapEffect((event) =>
              decodeRecord(event).pipe(
                Effect.mapError(
                  () => new ToolFailure({ message: 'Could not decode ripgrep search output.' }),
                ),
              ),
            ),
            Stream.runForEach((record) =>
              Effect.sync(() => {
                if (!('data' in record)) {
                  return
                }

                const line = {
                  path: relativeRipgrepPath(workingDirectory, target.cwd, textOf(record.data.path)),
                  number: record.data.line_number,
                  text: linePreview(textOf(record.data.lines)),
                }

                if (record.type === 'match') {
                  window.addMatch(line)
                } else {
                  window.addContext(line)
                }
              }),
            ),
          ),
        )

        return window.render()
      }),
  })
