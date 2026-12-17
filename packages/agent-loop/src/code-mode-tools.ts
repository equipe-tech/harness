import { CellId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option, Schema } from 'effect'

import { askTool } from './ask-tool.ts'
import { waitToolName } from './cell-collection.ts'
import type { InvokeCellTool } from './cell-playback.ts'
import { cellTransportLimit } from './cell-protocol.ts'
import { restartReceipts } from './cell-recovery.ts'
import type { CellObservation, CellOwner, CodeModeCells } from './code-mode-cells.ts'
import { accessor, cellCatalog } from './code-mode-declarations.ts'
import type { ModelCapability } from './model-provider.ts'
import { delegateTool, delegateToolName, messageWorkerTool } from './task-delegation.ts'
import type { ToolOutputSpill } from './tool-output.ts'
import type { ToolInvocation, ToolOutcomeProjection } from './tool-pipeline.ts'
import { compileTool, ToolFailure, ToolRegistry } from './tool-registry.ts'
import type { Tool, ToolCallIdentity, ToolDefinition, ToolStop } from './tool-registry.ts'

const defaultYieldMs = 10_000
const defaultMaxTokens = 10_000
const observationLimitMs = 300_000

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
  replay_code: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(cellTransportLimit)).annotate({
      description: 'After restart only: JS over recorded reads without live tools.',
    }),
  ),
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

const failureHeading = (line: number | undefined, origin: string, notices: string) => {
  const location = line === undefined ? '' : ` on line ${line}`

  return `Script failed${location}:${origin}${notices}${notices ? '\n' : ' '}`
}

const present = (
  render: ToolOutputSpill['Service']['render'],
  identity: ToolCallIdentity,
  stop: ToolStop | undefined,
  { cellId, state, output, images, imageNotices, truncated, replayOf }: CellObservation,
  maxTokens?: number | null,
) => {
  const delivered = Effect.sync(() =>
    stop?.deliverCell?.({
      cellId,
      status: state._tag === 'Yielded' ? 'Yielded' : 'Collected',
      ...(images && { images }),
    }),
  )

  const origin = replayOf ? ` Historical reads from cell ${replayOf}; no live tools ran.` : ''

  const notices = imageNotices ? '\n' + imageNotices : ''

  const lines = (heading: string, ...parts: ReadonlyArray<string | undefined>) => {
    const body = parts.filter(Boolean).join('\n')

    return render(identity, {
      prefix:
        heading +
        (state._tag === 'Yielded' && origin ? '\n' + origin.trim() : origin) +
        notices +
        (body ? '\n' : ''),
      body,
      maxTokens: maxTokens ?? defaultMaxTokens,
      truncated: truncated === true || ('truncated' in state && state.truncated === true),
    }).pipe(Effect.tap(delivered))
  }

  switch (state._tag) {
    case 'Yielded':
      return lines(`Script running with cell ID ${cellId}`, output)
    case 'Completed':
      return lines('Script completed.', output, state.value)
    case 'Interrupted': {
      const reasons = {
        Cancelled: 'the run was cancelled',
        RunEnded: 'the run ended',
        Terminated: 'a wait call requested termination',
        TimedOut: 'it reached the five-minute limit',
        Interrupted: 'execution was interrupted',
      }

      return lines(
        `Script stopped (cell ID ${cellId}) because ${reasons[state.reason]}.${replayOf ? '' : ' Its tools may have partly run.'}`,
        output,
      )
    }
    case 'Failed': {
      return render(identity, {
        prefix: failureHeading(state.line, origin, notices),
        body: [state.message, output].filter(Boolean).join('\n'),
        maxTokens: maxTokens ?? defaultMaxTokens,
        truncated: truncated === true || state.truncated === true,
      }).pipe(
        Effect.tap(delivered),
        Effect.flatMap((message) => new ToolFailure({ message })),
      )
    }
  }
}

const wait = compileTool({
  name: waitToolName,
  description:
    'Wait for new output and completion or the same ID on yield (yield_control() or 10000 ms). After restart, check recorded outcomes here before retrying.',
  inputSchema: WaitInput,
  lockMode: 'none',
  yieldOnStop: true,
  allowExtraArguments: true,
})

const parkingToolNames = new Set([askTool.name, delegateToolName, messageWorkerTool.name])

export const codeModeCatalog = (
  definitions: ReadonlyArray<ToolDefinition>,
  models?: ReadonlyArray<ModelCapability>,
) => {
  const work = definitions.filter(({ name }) => !parkingToolNames.has(name))
  const { description, catalog } = cellCatalog(work)
  const names = new Set(catalog.map(({ name }) => name))

  const exec = compileTool({
    name: 'exec',
    description,
    inputSchema: ExecInput,
    format: { type: 'grammar', syntax: 'lark', definition: grammar },
    lockMode: 'none',
    yieldOnStop: true,
  })

  const worker: ReadonlyArray<ToolDefinition> = [exec.definition, wait.definition, askTool]

  const coordinator: ReadonlyArray<ToolDefinition> = models
    ? [...worker, delegateTool(models), messageWorkerTool]
    : worker

  const workTools = (registry: ToolRegistry['Service']) =>
    ToolRegistry.of({
      definitions: work,
      get: (name) => (names.has(name) ? registry.get(name) : Option.none()),
    })

  const directCallError = (name: string) =>
    names.has(name)
      ? `Use exec with await ${accessor(name)}(args). For details, call api(${JSON.stringify(name)}) inside exec.`
      : undefined

  return { worker, coordinator, cellTools: catalog, exec, workTools, directCallError }
}

export const codeModeTools = (
  cells: typeof CodeModeCells.Service,
  owner: CellOwner,
  history: ReadonlyArray<ThreadEvent>,
  catalog: ReturnType<typeof codeModeCatalog>,
  render: ToolOutputSpill['Service']['render'],
  dispatch: (
    call: ToolInvocation,
    project: ToolOutcomeProjection,
  ) => Effect.Effect<ToolOutcome, unknown>,
): ReadonlyArray<Tool> => {
  const lookup = restartReceipts(history, owner.runId, catalog.cellTools)

  const invoke: InvokeCellTool = (cellId, call, project) =>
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
    catalog.exec.bind(({ code }, context, stop) =>
      Effect.gen(function* () {
        const { source, yieldTimeMs, maxTokens } = yield* parseSource(code)

        const start = () =>
          cells.start({
            ...owner,
            toolCallId: context.toolCallId,
            source,
            tools: catalog.cellTools,
            invoke,
          })

        const cellId = yield* stop ? stop.commit(start) : start()
        const yieldRequested = stop?.requested.pipe(Effect.asVoid) ?? Effect.never
        const observation = yield* cells.observe(owner, cellId, { yieldTimeMs, yieldRequested })

        return yield* present(render, context, stop, observation, maxTokens)
      }),
    ),
    wait.bind(({ cell_id, yield_time_ms, max_tokens, terminate, replay_code }, context, stop) =>
      Effect.gen(function* () {
        const receipts = lookup(cell_id)

        const start = () =>
          Effect.gen(function* () {
            if (replay_code !== undefined) {
              if (terminate || !replay_code.trim()) {
                return yield* new ToolFailure({
                  message: 'Provide a historical script without terminate.',
                })
              }

              const mode = yield* receipts.replay

              return yield* cells.start({
                ...owner,
                toolCallId: context.toolCallId,
                source: replay_code,
                ...mode,
              })
            }

            if (receipts.report !== undefined) {
              const message = yield* render(context, {
                prefix:
                  'prefix' in receipts ? receipts.prefix : `Cell ${cell_id} recovery report.\n`,
                body: receipts.report,
                maxTokens: max_tokens ?? defaultMaxTokens,
                truncated: false,
              })

              return yield* new ToolFailure({ message })
            }

            return cell_id
          })

        const observedId = yield* stop ? stop.commit(start) : start()

        const observation = yield* cells.observe(owner, observedId, {
          yieldRequested: stop?.requested.pipe(Effect.asVoid) ?? Effect.never,
          yieldTimeMs: observationTime(yield_time_ms),
          terminate: terminate === true,
        })

        return yield* present(render, context, stop, observation, max_tokens)
      }),
    ),
  ]
}
