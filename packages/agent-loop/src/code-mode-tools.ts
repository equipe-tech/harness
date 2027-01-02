import type { CaptainRole } from '@harness/contracts/captain'
import { CellId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option, Schema } from 'effect'

import { askTool, workerAskTool } from './ask-tool.ts'
import { captainAllows, captainRegistry } from './captain-role.ts'
import { waitToolName } from './cell-collection.ts'
import type { InvokeCellTool } from './cell-playback.ts'
import { cellTransportLimit } from './cell-protocol.ts'
import { durableTools, restartReceipts } from './cell-recovery.ts'
import type { CellObservation, CellOwner, CodeModeCells } from './code-mode-cells.ts'
import { accessor, cellCatalog } from './code-mode-declarations.ts'
import { coordinationNames, coordinationTools } from './coordination-tools.ts'
import { captainDelegateTool, delegateTool, delegateToolName } from './delegate-tool.ts'
import type { ModelCapability } from './model-provider.ts'
import type { CoordinationScope } from './run-authority.ts'
import { messageWorkerTool } from './task-delegation.ts'
import { retiredWaitError, waitThreadName } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { recallToolName } from './thread-recall.ts'
import type { ToolOutputSpill } from './tool-output.ts'
import type { ToolInvocation, ToolOutcomeProjection } from './tool-pipeline.ts'
import {
  catalogFileOperations,
  compileTool,
  readOnlyDefinitions,
  ToolFailure,
  ToolRegistry,
} from './tool-registry.ts'
import type { Tool, ToolCallIdentity, ToolDefinition, ToolStop } from './tool-registry.ts'
import { stopWorkerTool } from './worker-stop.ts'

const defaultMaxTokens = 10_000
const observationLimitMs = 300_000

const grammar = String.raw`
start: pragma_source | SOURCE
pragma_source: PRAGMA_LINE NEWLINE SOURCE

PRAGMA_LINE: /[ \t]*\/\/ @exec:[^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/
`

const maxTokens = Schema.optionalKey(Schema.NullOr(Schema.Natural))

const observationTime = (yieldMs: number | null | undefined) =>
  typeof yieldMs === 'number' ? Math.min(yieldMs, observationLimitMs) : undefined

const ExecInput = Schema.Struct({
  code: Schema.NonEmptyString.check(Schema.isMaxLength(cellTransportLimit)),
})

const WaitInput = Schema.Struct({
  cell_id: CellId.annotate({ description: 'Cell ID copied from a previous exec or wait result.' }),
  yield_time_ms: Schema.optionalKey(Schema.Natural),
  max_tokens: maxTokens,
  resume: Schema.optionalKey(Schema.Boolean),
  replay_code: Schema.optionalKey(ExecInput.fields.code),
  terminate: Schema.optionalKey(Schema.Boolean),
})

const decodeOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      yield_time_ms: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
      max_output_tokens: maxTokens,
      durable: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  { onExcessProperty: 'error' },
)

const defaultOptions = decodeOptions('{}')

const parseSource = (code: string) => {
  const pragma = /^[^\S\r\n]*\/\/ @exec:([^\r\n]*)(?:\r?\n|$)/.exec(code)
  const source = pragma ? '\n' + code.slice(pragma[0].length) : code

  if (!source.trim()) {
    return Effect.fail(
      new ToolFailure({ message: 'Provide non-empty JavaScript after any @exec pragma.' }),
    )
  }

  return Option.match(pragma ? decodeOptions(pragma[1]) : defaultOptions, {
    onNone: () =>
      Effect.fail(
        new ToolFailure({
          message:
            'First-line @exec accepts boolean durable and non-negative safe integers or null for yield_time_ms and max_output_tokens.',
        }),
      ),
    onSome: ({ yield_time_ms, max_output_tokens, durable = false }) =>
      Effect.succeed({
        source,
        yieldTimeMs: observationTime(yield_time_ms),
        maxTokens: max_output_tokens,
        durable,
      }),
  })
}

const completionHeading = (cellId: CellId, checkpoint?: string) =>
  checkpoint
    ? `Script suspended. Resume with wait({cell_id:"${cellId}",resume:true}). No live tools after suspension.`
    : 'Script completed.'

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
      return lines(completionHeading(cellId, state.checkpoint), output, state.value)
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
    'Continue a script that a previous exec result reported as still running or suspended, using the cell ID in that result. Never call it in the same response as its exec: a script that finishes without suspending has no cell. Returns new output, or the same ID on yield (default 10s, extended while a nested command waits: up to 4 min, or 30s once output is unread; 10000 tokens). terminate stops the cell and pending calls, returning remaining output. Offline: resume suspension or replay_code over saved reads after restart. Check outcomes before retrying.',
  inputSchema: WaitInput,
  lockMode: 'none',
  yieldOnStop: true,
  allowExtraArguments: true,
})

const threadToolNames = new Set([
  ...coordinationNames,
  askTool.name,
  delegateToolName,
  messageWorkerTool.name,
  stopWorkerTool.name,
])

export const codeModeCatalog = (
  definitions: ReadonlyArray<ToolDefinition>,
  models?: ReadonlyArray<ModelCapability>,
  coordination?: ThreadCoordination['Service'],
  scope: CoordinationScope = 'Full',
  member?: boolean,
  captain?: CaptainRole,
) => {
  const permitted = ({ name }: Pick<ToolDefinition, 'name'>) => captainAllows(captain, name)
  const extra = models && coordination ? coordinationTools(coordination, scope, member) : undefined
  const direct = (extra?.direct ?? []).filter(({ definition }) => permitted(definition))

  const nested = ToolRegistry.make(
    (extra?.nested ?? []).filter(({ definition }) => permitted(definition)),
  )

  const work = [
    ...definitions.filter(
      (definition) => !threadToolNames.has(definition.name) && permitted(definition),
    ),
    ...nested.definitions,
  ]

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

  const cells = [exec.definition, wait.definition]
  const worker: ReadonlyArray<ToolDefinition> = [...cells, workerAskTool]

  const coordinator: ReadonlyArray<ToolDefinition> = models
    ? [
        ...cells,
        askTool,
        captain ? captainDelegateTool(models) : delegateTool(models),
        messageWorkerTool,
        stopWorkerTool,
        ...direct.map(({ definition }) => definition),
      ]
    : worker

  const operations = catalogFileOperations(names)

  const workTools = (registry: ToolRegistry['Service']) =>
    ({
      definitions: work,
      fileOperations: operations(registry),
      get: (name) => {
        if (!names.has(name)) {
          return Option.none()
        }

        return coordinationNames.has(name) ? nested.get(name) : registry.get(name)
      },
    }) satisfies ToolRegistry['Service']

  const directCallError = (name: string) => {
    if (names.has(name)) {
      return `Use exec with await ${accessor(name)}(args). For details, call api(${JSON.stringify(name)}) inside exec.`
    }

    return name === waitThreadName ? retiredWaitError : undefined
  }

  return {
    worker,
    coordinator,
    hasRecall: names.has(recallToolName),
    cellTools: catalog,
    readTools: durableTools(catalog),
    exec,
    workTools,
    directCallError,
    directTools: direct,
  }
}

export type LoopCatalog = (delegates: boolean) => ReturnType<typeof codeModeCatalog>

export const loopCatalog = (
  registry: ToolRegistry['Service'],
  {
    readOnlyTools,
    captain,
  }: { readonly readOnlyTools?: boolean | undefined; readonly captain?: CaptainRole | undefined },
  models: ReadonlyArray<ModelCapability> | undefined,
  provided: LoopCatalog | undefined,
) => {
  if (readOnlyTools) {
    return codeModeCatalog(readOnlyDefinitions(registry))
  }

  const cached = provided?.(models !== undefined)

  if (captain) {
    const { definitions } = captainRegistry(cached?.workTools(registry) ?? registry, captain)

    return codeModeCatalog(definitions, models, undefined, undefined, undefined, captain)
  }

  if (cached && cached.directTools.length === 0) {
    return cached
  }

  return codeModeCatalog((cached?.workTools(registry) ?? registry).definitions, models)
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

  const observe = Effect.fnUntraced(function* (
    context: ToolCallIdentity,
    stop: ToolStop | undefined,
    start: () => Effect.Effect<CellId, ToolFailure>,
    yieldTimeMs: number | undefined,
    maxTokens: number | null | undefined,
    terminate?: boolean,
  ) {
    const id = yield* stop ? stop.commit(start) : start()

    const observation = yield* cells.observe(owner, id, {
      yieldRequested: stop?.requested.pipe(Effect.asVoid) ?? Effect.never,
      noticed: stop?.noticed ?? Effect.never,
      yieldTimeMs,
      terminate: terminate === true,
    })

    return yield* present(render, context, stop, observation, maxTokens)
  })

  const resumeCell = Effect.fnUntraced(function* (
    { cell_id, terminate, replay_code }: typeof WaitInput.Type,
    toolCallId: ToolCallId,
  ) {
    const checkpoint =
      terminate || replay_code !== undefined
        ? undefined
        : yield* cells.checkpoint(owner, cell_id, catalog.readTools)

    if (!checkpoint || !Schema.is(ExecInput)(checkpoint.args)) {
      return yield* new ToolFailure({
        message:
          'Expected a durable suspension in this run without terminate or replay_code. No live tools ran.',
      })
    }

    const { source, durable } = yield* parseSource(checkpoint.args.code)

    if (!durable) {
      return yield* new ToolFailure({ message: 'The durable script changed. No live tools ran.' })
    }

    return yield* cells.start({
      ...owner,
      toolCallId,
      source,
      tools: catalog.readTools,
      replay: checkpoint.replay,
      checkpoint: checkpoint.checkpoint,
    })
  })

  const waitFor = Effect.fnUntraced(function* (
    input: typeof WaitInput.Type,
    context: ToolCallIdentity,
  ) {
    if (input.resume) {
      return yield* resumeCell(input, context.toolCallId)
    }

    const { cell_id, replay_code, terminate, max_tokens } = input
    const receipts = restartReceipts(history, owner.runId, cell_id, catalog.readTools)

    if (replay_code !== undefined) {
      if (terminate || !replay_code.trim()) {
        return yield* new ToolFailure({ message: 'Provide a historical script without terminate.' })
      }

      if (!receipts?.historical) {
        return yield* new ToolFailure({
          message: 'No eligible interrupted reads for this run. No live tools ran.',
        })
      }

      return yield* cells.start({
        ...owner,
        toolCallId: context.toolCallId,
        source: replay_code,
        ...receipts.historical,
      })
    }

    if (!receipts) {
      return cell_id
    }

    const message = yield* render(context, {
      prefix: receipts.prefix ?? `Cell ${cell_id} recovery report.\n`,
      body: receipts.report,
      maxTokens: max_tokens ?? defaultMaxTokens,
      truncated: false,
    })

    return yield* new ToolFailure({ message })
  })

  return [
    ...catalog.directTools,
    catalog.exec.bind(({ code }, context, stop) =>
      Effect.gen(function* () {
        const { source, yieldTimeMs, maxTokens, durable } = yield* parseSource(code)

        const start = () =>
          cells.start({
            ...owner,
            toolCallId: context.toolCallId,
            source,
            tools: durable ? catalog.readTools : catalog.cellTools,
            ...(durable && { durable: true as const }),
            invoke,
          })

        return yield* observe(context, stop, start, yieldTimeMs, maxTokens)
      }),
    ),
    wait.bind((input, context, stop) =>
      observe(
        context,
        stop,
        () => waitFor(input, context),
        observationTime(input.yield_time_ms),
        input.max_tokens,
        input.terminate,
      ),
    ),
  ]
}
