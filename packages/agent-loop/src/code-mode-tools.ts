import { CellId, ToolCallId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option, Schema } from 'effect'

import { askTool } from './ask-tool.ts'
import { waitToolName } from './cell-collection.ts'
import { cellOutputLimit, cellTransportLimit, clipCellText } from './cell-protocol.ts'
import type { CellObservation, CellOwner, CodeModeCells } from './code-mode-cells.ts'
import type { ModelCapability } from './model-provider.ts'
import { delegateTool, delegateToolName, messageWorkerTool } from './task-delegation.ts'
import type { ToolInvocation, ToolOutcomeProjection } from './tool-pipeline.ts'
import { defineTool, toolDefinition, ToolFailure } from './tool-registry.ts'
import type { Tool, ToolDefinition } from './tool-registry.ts'

const defaultYieldMs = 10_000
const defaultMaxTokens = 10_000
const observationLimitMs = 300_000
const bytesPerToken = 4

const SafeNatural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))

const grammar = String.raw`
start: pragma_source | plain_source
pragma_source: PRAGMA_LINE NEWLINE SOURCE
plain_source: SOURCE

PRAGMA_LINE: /[ \t]*\/\/ @exec:[^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/
`

const yieldTime = Schema.optionalKey(
  SafeNatural.annotate({
    description: 'Milliseconds to wait before yielding again. Defaults to 10000.',
  }),
)

const maxTokens = Schema.optionalKey(
  Schema.NullOr(SafeNatural).annotate({
    description: 'Output token budget for this observation. Defaults to 10000.',
  }),
)

const observationTime = (yieldMs: number | null | undefined) =>
  Math.min(yieldMs ?? defaultYieldMs, observationLimitMs)

const ExecInput = Schema.Struct({
  code: Schema.NonEmptyString.check(Schema.isMaxLength(cellTransportLimit)).annotate({
    description: 'JavaScript source without Markdown fences.',
  }),
})

const WaitInput = Schema.Struct({
  cell_id: CellId.annotate({ description: 'Cell ID returned by exec or wait.' }),
  yield_time_ms: yieldTime,
  max_tokens: maxTokens,
  terminate: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'Stop the cell and cancel its pending tool calls.' }),
  ),
})

const decodeOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      yield_time_ms: Schema.optionalKey(Schema.NullOr(SafeNatural)),
      max_output_tokens: maxTokens,
    }),
  ),
  { onExcessProperty: 'error' },
)

const parseSource = (code: string) => {
  const pragma = /^[^\S\r\n]*\/\/ @exec:([^\r\n]*)(?:\r?\n|$)/.exec(code)
  const source = pragma ? '\n' + code.slice(pragma[0].length) : code

  if (!source.trim()) {
    return Effect.fail(
      new ToolFailure({ message: 'Provide non-empty JavaScript after any @exec pragma.' }),
    )
  }

  if (!pragma) {
    return Effect.succeed({ source, yieldTimeMs: defaultYieldMs, maxTokens: undefined })
  }

  return Option.match(decodeOptions(pragma[1]), {
    onNone: () =>
      Effect.fail(
        new ToolFailure({
          message:
            'The first-line @exec options accept only yield_time_ms and max_output_tokens as non-negative safe integers or null.',
        }),
      ),
    onSome: ({ yield_time_ms, max_output_tokens }) =>
      Effect.succeed({
        source,
        yieldTimeMs: observationTime(yield_time_ms),
        maxTokens: max_output_tokens,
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

const isIdentifier = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name)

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

      return `{ ${fields.map(([key, field]) => `${isIdentifier(key) ? key : JSON.stringify(key)}${keys.has(key) ? '' : '?'}: ${describe(field)}`).join('; ')} }`
    }
    case 'integer':
      return 'number'
    default:
      return typeof type === 'string' && ['number', 'string', 'boolean', 'null'].includes(type)
        ? type
        : 'unknown'
  }
}

const signature = (schema: Schema.Json) =>
  describe(schema, Option.getOrUndefined(object(Option.getOrUndefined(object(schema))?.$defs)))

const declaration = ({
  name,
  description,
  inputSchema,
  outputSchema,
  scriptInputKey,
}: ToolDefinition) => {
  const accessor = isIdentifier(name) ? `.${name}` : `[${JSON.stringify(name)}]`

  return [
    `tools${accessor}(args: ${scriptInputKey ? 'string | ' : ''}${signature(inputSchema)}): Promise<${outputSchema === undefined ? 'unknown' : signature(outputSchema)}>`,
    description,
  ].join('\n')
}

const execDescription = (tools: ReadonlyArray<ToolDefinition>) =>
  [
    'Run JavaScript in a fresh isolated cell. Send raw source or use the JSON code field, without Markdown fences.',
    'Await tools.name(args). Failures reject the promise. Use Promise.all for independent calls. Only text(value) and the last expression return output. There are no timers or imports.',
    'After 10000 ms, an unfinished cell yields its ID. Use wait to collect it without rerunning the script. A first-line pragma such as // @exec: {"yield_time_ms": 1000, "max_output_tokens": 2000} sets the yield time and output budget.',
    '\nAvailable tools:',
    ...tools.map(declaration),
  ].join('\n\n')

const present = ({ cellId, state, output }: CellObservation, maxTokens?: number | null) => {
  const lines = (heading: string, value?: string) => {
    const body = [output, value].filter((entry) => entry !== undefined && entry !== '').join('\n')

    const budget =
      Math.min(maxTokens ?? defaultMaxTokens, cellOutputLimit / bytesPerToken) * bytesPerToken

    const preview = clipCellText(body, budget)
    const notice = preview.length < body.length ? '\n[Cell output truncated.]' : ''

    return heading + (preview ? '\n' + preview : '') + notice
  }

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

const buildExecSpec = (definitions: ReadonlyArray<ToolDefinition>) => ({
  name: 'exec',
  description: execDescription(definitions),
  inputSchema: ExecInput,
  format: { type: 'grammar', syntax: 'lark', definition: grammar } as const,
})

const execSpecCache = new WeakMap<ReadonlyArray<ToolDefinition>, ReturnType<typeof buildExecSpec>>()

const execSpec = (definitions: ReadonlyArray<ToolDefinition>) => {
  const cached = execSpecCache.get(definitions)

  if (cached !== undefined) {
    return cached
  }

  const built = buildExecSpec(definitions)

  execSpecCache.set(definitions, built)

  return built
}

const waitSpec = {
  name: waitToolName,
  description:
    'Wait for a yielded exec cell. Pass its cell_id. Returns new output and completion, or yields the same ID again after 10000 ms by default. Set terminate to stop the cell and cancel its pending calls.',
  inputSchema: WaitInput,
}

export const parkingToolNames: ReadonlySet<string> = new Set([
  askTool.name,
  delegateToolName,
  messageWorkerTool.name,
])

export const modelToolDefinitions = (
  definitions: ReadonlyArray<ToolDefinition>,
  delegation?: ReadonlyArray<ModelCapability>,
): ReadonlyArray<ToolDefinition> => {
  const work = definitions.filter(({ name }) => !parkingToolNames.has(name))

  return [
    toolDefinition(execSpec(work)),
    toolDefinition(waitSpec),
    askTool,
    ...(delegation ? [delegateTool(delegation), messageWorkerTool] : []),
  ]
}

export const codeModeTools = (
  cells: typeof CodeModeCells.Service,
  owner: CellOwner,
  restarted: ReadonlySet<CellId>,
  definitions: ReadonlyArray<ToolDefinition>,
  dispatch: (
    call: ToolInvocation,
    project: ToolOutcomeProjection,
  ) => Effect.Effect<ToolOutcome, unknown>,
): ReadonlyArray<Tool> => {
  const invoke: Parameters<typeof CodeModeCells.Service.start>[0]['invoke'] = (
    cellId,
    call,
    project,
  ) =>
    dispatch(
      {
        toolCallId: ToolCallId.make(crypto.randomUUID()),
        name: call.name,
        arguments: call.arguments,
        nested: { cellId, line: call.line },
      },
      project,
    ).pipe(
      Effect.mapError(() => new ToolFailure({ message: 'Could not record the nested tool call.' })),
    )

  return [
    defineTool({
      ...execSpec(definitions),
      outputSchema: Schema.String,
      lockMode: 'none',
      yieldOnStop: true,
      run: ({ code }, { toolCallId }, stop) =>
        Effect.gen(function* () {
          const { source, yieldTimeMs, maxTokens } = yield* parseSource(code)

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

          return yield* present(observation, maxTokens)
        }),
    }),
    defineTool({
      ...waitSpec,
      outputSchema: Schema.String,
      lockMode: 'none',
      yieldOnStop: true,
      allowExtraArguments: true,
      run: ({ cell_id, yield_time_ms, max_tokens, terminate }, _context, stop) =>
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
            yieldTimeMs: observationTime(yield_time_ms),
            terminate: terminate === true,
          })

          return yield* present(observation, max_tokens)
        }),
    }),
  ]
}
