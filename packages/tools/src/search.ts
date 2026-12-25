import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { Effect, Option, Schema, Stream } from 'effect'

import {
  formatRipgrepPath,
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

const batchSize = 128

const decodeRecords = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Union([
      lineRecord,
      Schema.Struct({ type: Schema.Literals(['begin', 'end', 'summary']) }),
    ]),
  ),
)

const parseRecords = (lines: ReadonlyArray<string>) => {
  const { done, error, values } = Bun.JSONL.parseChunk(lines.join('\n'))

  return done && !error && values.length === lines.length ? decodeRecords(values) : Option.none()
}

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

type SearchRow = { readonly text: string; readonly bytes: number; readonly order: number }

const previewBudget = toolOutputLimit - 200

class SearchWindow {
  private readonly matches: Array<SearchRow> = []
  private readonly contexts: Array<SearchRow> = []
  private pending: Array<SearchLine> = []
  private lastMatch: SearchLine | undefined
  private totalMatches = 0
  private matchBytes = 0
  private contextBytes = 0
  private order = 0
  private matchesFull = false
  private contextTruncated = false
  scanned = false

  constructor(
    private readonly limit: number,
    private readonly context: number,
    private readonly display: (path: string) => string,
  ) {}

  private appendContext(line: SearchLine) {
    const text = formatLine(line, '-')
    const bytes = Buffer.byteLength(text) + 1

    if (this.matchBytes + this.contextBytes + bytes > previewBudget) {
      this.contextTruncated = true

      return
    }

    this.contextBytes += bytes

    this.contexts.push({ text, bytes, order: this.order++ })
  }

  private reserveMatch(bytes: number) {
    if (this.matchBytes + bytes > previewBudget) {
      this.matchesFull = true

      return false
    }

    this.matchBytes += bytes

    this.trimContext(previewBudget)

    return true
  }

  private trimContext(budget: number) {
    while (this.matchBytes + this.contextBytes > budget) {
      const removed = this.contexts.pop()

      if (removed === undefined) {
        return
      }

      this.contextBytes -= removed.bytes
      this.contextTruncated = true
    }
  }

  private fit(budget: number) {
    this.trimContext(budget)

    while (this.matchBytes > budget) {
      this.matchBytes -= this.matches.pop()?.bytes ?? this.matchBytes
    }
  }

  add(record: typeof lineRecord.Type) {
    if (record.type === 'match') {
      this.totalMatches++

      if (this.matches.length >= this.limit || this.matchesFull) {
        return
      }
    }

    const line = {
      path: this.display(textOf(record.data.path)),
      number: record.data.line_number,
      text: linePreview(textOf(record.data.lines)),
    }

    if (record.type === 'match') {
      this.addMatch(line)
    } else {
      this.addContext(line)
    }
  }

  private addMatch(line: SearchLine) {
    const text = formatLine(line, ':')
    const bytes = Buffer.byteLength(text) + 1

    if (!this.reserveMatch(bytes)) {
      return
    }

    for (const row of this.pending) {
      if (row.path === line.path && row.number >= line.number - this.context) {
        this.appendContext(row)
      }
    }

    this.pending = []

    this.matches.push({ text, bytes, order: this.order++ })

    this.lastMatch = line
  }

  private addContext(line: SearchLine) {
    const last = this.lastMatch

    if (last && last.path === line.path && line.number - last.number <= this.context) {
      this.appendContext(line)
    } else if (this.matches.length < this.limit && !this.matchesFull) {
      this.pending.push(line)

      if (this.pending.length > this.context) {
        this.pending.shift()
      }
    }
  }

  render(notes: ReadonlyArray<string>) {
    if (this.totalMatches === 0) {
      return ['No matches found.', ...notes].join('\n')
    }

    this.fit(previewBudget - Buffer.byteLength(notes.join('\n')))

    const rows = [...this.matches, ...this.contexts]
      .sort((a, b) => a.order - b.order)
      .map(({ text }) => text)

    const more = this.totalMatches - this.matches.length

    if (more > 0) {
      rows.push(
        `[${more} more ${more === 1 ? 'matching line' : 'matching lines'}. Narrow pattern, path, or glob.]`,
      )
    }

    if (this.contextTruncated) {
      rows.push('[Context truncated. Reduce context or narrow the search.]')
    }

    return [...rows, ...notes].join('\n')
  }
}

const collectRecords = Effect.fnUntraced(function* (
  window: SearchWindow,
  lines: ReadonlyArray<string>,
) {
  for (let index = 0; index < lines.length; index += batchSize) {
    if (index > 0) {
      yield* Effect.yieldNow
    }

    const batch = lines.length <= batchSize ? lines : lines.slice(index, index + batchSize)
    const records = parseRecords(batch)

    if (Option.isNone(records)) {
      return yield* new ToolFailure({ message: 'Could not decode ripgrep search output.' })
    }

    for (const record of records.value) {
      if ('data' in record) {
        window.add(record)
      } else if (record.type === 'summary') {
        window.scanned = true
      }
    }
  }
})

const searchTool = compileTool({
  name: 'search',
  description:
    'Search file contents with a regex by default. Set literal for plain text. Use files to find names.',
  inputSchema: searchArguments,
  outputSchema: Schema.String,
  lockMode: 'shared',
  readOnly: true,
})

export const makeSearch = ({ resolveTarget, run }: Ripgrep): Tool =>
  searchTool.bind(
    (
      { pattern, path, glob, ignoreCase, literal, context = 0, limit = 100 },
      { workingDirectory },
    ) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(workingDirectory, path)

        const flags = [
          '--json',
          '--sort=path',
          `--context=${context}`,
          `--regexp=${pattern}`,
          ...(ignoreCase ? ['--ignore-case'] : []),
          ...(literal ? ['--fixed-strings'] : []),
          ...ripgrepGlobFlags(glob),
        ]

        const window = new SearchWindow(limit, context, target.display)

        const { notes } = yield* run(target, flags, (stdout) =>
          stdout.pipe(
            Stream.splitLines,
            Stream.runForEachArray((lines) => collectRecords(window, lines)),
            Effect.map(() => ({ scanned: window.scanned })),
          ),
        )

        return window.render(notes)
      }),
  )
