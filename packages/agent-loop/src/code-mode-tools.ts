import { CellId } from '@harness/contracts/ids'
import { Effect, Option, Schema } from 'effect'

import { cellTransportLimit } from './cell-protocol.ts'
import type { CellObservation, CellOwner, CodeModeCells } from './code-mode-cells.ts'
import { defineTool, ToolFailure } from './tool-registry.ts'
import type { Tool, ToolDefinition } from './tool-registry.ts'

const defaultYieldMs = 10_000
const YieldTime = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: defaultYieldMs }))

const yieldTime = Schema.optionalKey(
  YieldTime.annotate({
    description: 'Milliseconds to wait before yielding again. Defaults to 10000.',
  }),
)

const ExecInput = Schema.Struct({
  code: Schema.NonEmptyString.check(Schema.isMaxLength(cellTransportLimit)).annotate({
    description: 'JavaScript source without Markdown fences.',
  }),
})

const WaitInput = Schema.Struct({
  cell_id: CellId.annotate({ description: 'Cell ID returned by exec or wait.' }),
  yield_time_ms: yieldTime,
  terminate: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'Stop the cell and cancel its pending tool calls.' }),
  ),
})

const decodeOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ yield_time_ms: yieldTime })),
  { onExcessProperty: 'error' },
)

const parseSource = (code: string) => {
  const pragma = /^[ \t]*\/\/ @exec:([^\r\n]*)/.exec(code)

  if (pragma === null) {
    return Effect.succeed({ source: code, yieldTimeMs: defaultYieldMs })
  }

  return Option.match(decodeOptions(pragma[1]), {
    onNone: () =>
      Effect.fail(
        new ToolFailure({
          message:
            'The first-line @exec options must be JSON with an optional yield_time_ms from 0 to 10000.',
        }),
      ),
    onSome: ({ yield_time_ms }) =>
      Effect.succeed({
        source: code.slice(pragma[0].length),
        yieldTimeMs: yield_time_ms ?? defaultYieldMs,
      }),
  })
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const object = Schema.decodeUnknownOption(JsonObject)

const JsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))

const describe = (
  value: Schema.Json,
  definitions?: Readonly<Record<string, Schema.Json>>,
  depth = 0,
): string => {
  const schema = object(value)

  if (Option.isNone(schema)) {
    return 'unknown'
  }

  const {
    type,
    properties,
    required,
    items,
    anyOf,
    enum: values,
    const: literal,
    $ref,
  } = schema.value

  if (typeof $ref === 'string') {
    return describe(
      depth < 8 ? (definitions?.[$ref.slice(8)] ?? null) : null,
      definitions,
      depth + 1,
    )
  }

  if (literal !== undefined) {
    return JSON.stringify(literal)
  }

  if (Array.isArray(values)) {
    return values.map((entry) => JSON.stringify(entry)).join(' | ')
  }

  const options = Option.getOrUndefined(JsonArray(anyOf))

  if (options) {
    return options.map((entry) => describe(entry, definitions, depth + 1)).join(' | ')
  }

  return describeType(
    type,
    properties,
    required,
    (entry) => (depth < 8 ? describe(entry, definitions, depth + 1) : 'unknown'),
    items,
  )
}

const describeType = (
  type: Schema.Json | undefined,
  properties: Schema.Json | undefined,
  required: Schema.Json | undefined,
  describe: (entry: Schema.Json) => string,
  items: Schema.Json | undefined,
) => {
  switch (type) {
    case 'array':
      return `Array<${describe(items ?? null)}>`
    case 'object': {
      const fields = Object.entries(Option.getOrElse(object(properties), () => ({})))

      if (fields.length === 0) {
        return 'Record<string, unknown>'
      }

      const keys = new Set(Array.isArray(required) ? required : [])

      return `{ ${fields.map(([key, field]) => `${JSON.stringify(key)}${keys.has(key) ? '' : '?'}: ${describe(field)}`).join('; ')} }`
    }
    case 'integer':
      return 'number'
    default:
      return typeof type === 'string' && ['number', 'string', 'boolean', 'null'].includes(type)
        ? type
        : 'unknown'
  }
}

const declaration = ({ name, description, inputSchema }: ToolDefinition) => {
  const schema = Option.getOrUndefined(object(inputSchema))
  const definitions = Option.getOrUndefined(object(schema?.$defs))
  const fields = Option.getOrElse(object(schema?.properties), () => ({}))

  const notes = Object.entries(fields).flatMap(([key, field]) => {
    const note = Option.getOrUndefined(object(field))?.description

    return typeof note === 'string' ? [`- ${key}: ${note}`] : []
  })

  const accessor =
    /^[\w$]+$/.test(name) && !/^\d/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`

  return [
    `tools${accessor}(args: ${describe(inputSchema, definitions)}): Promise<unknown>`,
    description,
    ...notes,
  ].join('\n')
}

const execDescription = (tools: ReadonlyArray<ToolDefinition>) =>
  [
    'Run JavaScript to compose tool calls in a fresh isolated cell. Use raw JavaScript for free-form input or put the same source in the code field for JSON input. Do not use Markdown fences.',
    'Call tools as await tools.name(args). Tool failures reject the promise. Use Promise.all for independent calls. There is no filesystem, network, process, module loader, or timer in the cell.',
    'Use text(value) to print results you need. Only printed values and the last expression are returned. Await all tool calls you want to finish.',
    'If the cell is still running after 10000 ms, exec returns its cell ID. Use wait with that ID. An optional first line // @exec: {"yield_time_ms": 1000} changes the time before yielding.',
    '\nAvailable tools:',
    ...tools.map(declaration),
  ].join('\n\n')

const present = ({ cellId, state, output }: CellObservation) => {
  const lines = (heading: string, value?: string) =>
    [heading, output, value].filter((entry) => entry !== undefined && entry !== '').join('\n')

  switch (state._tag) {
    case 'Yielded':
      return Effect.succeed(lines(`Script running with cell ID ${cellId}`))
    case 'Completed':
      return Effect.succeed(lines('Script completed.', state.value))
    case 'Interrupted': {
      const reasons = {
        Cancelled: 'the run was cancelled',
        RunEnded: 'the run ended',
        Terminated: 'a wait call requested termination',
        TimedOut: 'it reached the five-minute limit',
        Interrupted: 'execution was interrupted',
      }

      return Effect.succeed(
        lines(
          `Script stopped (cell ID ${cellId}) because ${reasons[state.reason]}. Its tools may have partly run.`,
        ),
      )
    }
    case 'Failed': {
      const location = state.line === undefined ? '' : ` on line ${state.line}`

      return Effect.fail(
        new ToolFailure({ message: lines(`Script failed${location}: ${state.message}`) }),
      )
    }
  }
}

export const codeModeTools = (
  cells: typeof CodeModeCells.Service,
  owner: CellOwner,
  restarted: ReadonlySet<CellId>,
  definitions: ReadonlyArray<ToolDefinition>,
  invoke: Parameters<typeof CodeModeCells.Service.start>[0]['invoke'],
): ReadonlyArray<Tool> => [
  defineTool({
    name: 'exec',
    description: execDescription(definitions),
    inputSchema: ExecInput,
    lockMode: 'none',
    yieldOnStop: true,
    format: 'freeform',
    run: ({ code }, { toolCallId }, stop) =>
      Effect.gen(function* () {
        const { source, yieldTimeMs } = yield* parseSource(code)

        const start = () =>
          cells.start({
            ...owner,
            toolCallId,
            source,
            tools: definitions.map(({ name }) => name),
            invoke,
          })

        const cellId = yield* stop ? stop.commit(start) : start()
        const yieldRequested = stop?.requested.pipe(Effect.asVoid) ?? Effect.never
        const observation = yield* cells.observe(owner, cellId, { yieldTimeMs, yieldRequested })

        return yield* present(observation)
      }),
  }),
  defineTool({
    name: 'wait',
    description:
      'Wait for a yielded exec cell. Pass its cell_id. Returns new output and completion, or yields the same ID again after 10000 ms by default. Set terminate to stop the cell and cancel its pending calls.',
    inputSchema: WaitInput,
    lockMode: 'none',
    yieldOnStop: true,
    run: ({ cell_id, yield_time_ms, terminate }, _context, stop) =>
      Effect.gen(function* () {
        if (stop) {
          yield* stop.commit(() => Effect.void)
        }

        if (restarted.has(cell_id)) {
          return yield* new ToolFailure({
            message: `Restart interrupted cell ${cell_id}. Work may have partly run; the cell was not replayed.`,
          })
        }

        const observation = yield* cells.observe(owner, cell_id, {
          yieldRequested: stop?.requested.pipe(Effect.asVoid) ?? Effect.never,
          yieldTimeMs: yield_time_ms ?? defaultYieldMs,
          terminate: terminate === true,
        })

        return yield* present(observation)
      }),
  }),
]
