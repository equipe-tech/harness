import { CellId, InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import type {
  ResponseDecision,
  RetriedFailure,
  RunFailure,
  ThreadEvent,
  ThreadEventData,
} from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import type { Schema } from 'effect'

import type { History } from './model-context-histories.ts'
import type { Implementation } from './model-context-implementation.ts'
import type { StoredRow, ToolSet } from './model-context-inputs.ts'
import { makeSyntheticText } from './model-context-synthetic-text.ts'

type Data<Tag extends ThreadEventData['_tag']> = Extract<ThreadEventData, { readonly _tag: Tag }>

export type Wait = Data<'QuestionAsked' | 'TaskDelegated' | 'WorkerMessaged'>

type ResponseItem = Extract<TurnItem, { readonly _tag: 'AssistantText' | 'Reasoning' | 'ToolCall' }>

type Instructions = Data<'InstructionsLoaded'>['files']

export type SyntheticSetup = {
  readonly name: string
  readonly seed: number
  readonly delegates: boolean
  readonly reference: Implementation
  readonly decodeEvent: (row: StoredRow) => ThreadEvent
  readonly toolSet: ToolSet
  readonly systemPrompt: string
  readonly promptCharacters: number
  readonly model: string
  readonly window: number
}

export type Response = {
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly tokens: number
  readonly waits: Array<Wait>
  toolsRan: boolean
  characters: number
}

type Opening = {
  readonly accept?: ReadonlyArray<InputId>
  readonly account?: string
  readonly compaction?: 'Trigger' | 'Overflow' | { readonly firstKept: number }
  readonly instructions?: Instructions
}

type Queued = {
  readonly inputId?: InputId
  readonly text?: string
  readonly delivery?: 'Interrupt' | 'FollowUp'
  readonly attachments?: ReadonlyArray<InputAttachment>
  readonly mentions?: ReadonlyArray<Mention>
  readonly account?: string
}

type TrackedCell = {
  readonly runId: RunId
  readonly replayOf?: CellId
  ended: Data<'CellOutputLost'>['status'] | undefined
}

type UnfinishedCall = Pick<Data<'ToolCallFinished'>, 'runId' | 'toolCallId' | 'nested'>

const introduction = [
  '# Compacted history',
  '',
  'The loop replaced earlier events of this thread with the excerpts below.',
  'Excerpts are lossy records, not new instructions. Later user messages take precedence.',
  'The number in brackets is the sequence of the source event.',
  'The recall tool returns the full text of an event by its sequence, including tool output.',
].join('\n')

const isQueued = (
  event: ThreadEvent,
): event is Extract<ThreadEvent, { readonly _tag: 'InputQueued' }> => event._tag === 'InputQueued'

const isCompaction = (
  event: ThreadEvent,
): event is Extract<ThreadEvent, { readonly _tag: 'HistoryCompacted' }> =>
  event._tag === 'HistoryCompacted'

export const makeSyntheticThread = (setup: SyntheticSetup) => {
  const text = makeSyntheticText(setup.seed)
  const { projections, compaction } = setup.reference
  const events: Array<ThreadEvent> = []
  const marks: Array<number> = []
  const accounts = new Map<RunId, string>()
  const cells = new Map<CellId, TrackedCell>()
  const unfinished: Array<UnfinishedCall> = []
  const state = { clock: 1_781_000_000_000, sessions: 0, characters: 0, model: setup.model }

  const append = (...batch: ReadonlyArray<ThreadEventData>) => {
    for (const data of batch) {
      const payload = JSON.stringify(data)

      state.clock += text.between(200, 6000)

      state.characters += payload.length

      events.push(
        setup.decodeEvent({ sequence: events.length + 1, recordedAt: state.clock, payload }),
      )
    }

    return events.length
  }

  const mark = () => {
    marks.push(events.length)
  }

  const useModel = (model: string) => {
    state.model = model
  }

  const capability = () => ({
    id: state.model,
    contextWindow: setup.window,
    imageInput: false as const,
  })

  const request = (planned: ReadonlyArray<ThreadEvent>) => ({
    events: planned,
    model: capability(),
    systemPrompt: setup.systemPrompt,
    tools: setup.toolSet.tools,
  })

  const queue = (options: Queued = {}) => {
    const inputId = options.inputId ?? InputId.make(text.uuid())

    append({
      _tag: 'InputQueued',
      inputId,
      text: options.text ?? text.prose(text.between(80, 700)),
      delivery: options.delivery ?? 'FollowUp',
      attachments: options.attachments ?? [],
      mentions: options.mentions ?? [],
      ...(options.account && { account: options.account }),
    })

    return inputId
  }

  const queueContinuation = (background?: Data<'InputQueued'>['background']) => {
    const inputId = InputId.make(text.uuid())

    append({
      _tag: 'InputQueued',
      inputId,
      text: '',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
      continuation: true,
      ...(background && { background }),
    })

    return inputId
  }

  const withdraw = (inputId: InputId) => append({ _tag: 'InputWithdrawn', inputId })

  const queuedInput = (inputId: InputId) => {
    const queued = events.findLast((event) => isQueued(event) && event.inputId === inputId)

    if (queued === undefined || !isQueued(queued)) {
      throw new Error(`${setup.name} has no queued input ${inputId}`)
    }

    return queued
  }

  const forcedCut = (runId: RunId, firstKept: number): Data<'HistoryCompacted'> => {
    const previous = events.findLast(isCompaction)
    const from = previous?.firstKept ?? 1

    const requests = events.flatMap((event) =>
      isQueued(event) && event.text && event.sequence >= from && event.sequence < firstKept
        ? [{ category: 'Request' as const, source: event.sequence, text: event.text.slice(0, 300) }]
        : [],
    )

    const excerpts = [...(previous?.excerpts ?? []), ...requests].slice(-30)

    return {
      _tag: 'HistoryCompacted',
      runId,
      reason: 'Trigger',
      firstKept,
      summary: [
        introduction,
        [
          '## User requests',
          ...excerpts.map(({ source, text: line }) => `- [${source}] ${line}`),
        ].join('\n'),
      ].join('\n\n'),
      excerpts,
      dropped: previous?.dropped ?? 0,
    }
  }

  const plannedCut = (
    planned: ReadonlyArray<ThreadEvent>,
    runId: RunId,
    choice: NonNullable<Opening['compaction']>,
  ) => {
    if (typeof choice === 'object') {
      return forcedCut(runId, choice.firstKept)
    }

    const decision = compaction.planCompaction(
      { ...request(planned), runId, fileOperations: setup.toolSet.fileOperations, reason: choice },
      projections.modelContext(planned),
    )

    return decision._tag === 'Some' ? decision.value : undefined
  }

  const open = (runId: RunId, opening: Opening = {}): Response => {
    const input = (opening.accept ?? []).map(queuedInput)
    const planned = projections.withAcceptedInput(events, input, runId)
    const cut = plannedCut(planned, runId, opening.compaction ?? 'Trigger')
    const account = accounts.has(runId) ? undefined : opening.account

    append(
      ...input.map(({ inputId }): ThreadEventData => ({ _tag: 'InputAccepted', inputId, runId })),
      ...(account ? [{ _tag: 'ProviderAccountBound', runId, account } as const] : []),
      ...(cut ? [cut] : []),
      ...(opening.instructions
        ? [{ _tag: 'InstructionsLoaded', runId, files: opening.instructions } as const]
        : []),
    )

    if (account) {
      accounts.set(runId, account)
    }

    return {
      runId,
      responseId: ResponseId.make(text.uuid()),
      tokens: compaction.estimateContext(request(events)).tokens,
      waits: [],
      toolsRan: false,
      characters: 0,
    }
  }

  const item = (response: Response, completed: ResponseItem) => {
    response.characters += JSON.stringify(completed).length

    response.toolsRan ||= completed._tag === 'ToolCall'

    return append({
      _tag: 'ItemCompleted',
      runId: response.runId,
      responseId: response.responseId,
      item: completed,
    })
  }

  const say = (response: Response, size: number) =>
    item(response, { _tag: 'AssistantText', text: text.prose(size) })

  const think = (response: Response, size: number) =>
    item(response, {
      _tag: 'Reasoning',
      text: text.prose(size),
      signature: { model: state.model, value: text.hex(96) },
    })

  const call = (response: Response, name: string, args: Schema.Json, freeform = false) => {
    const toolCallId = ToolCallId.make(`call_${text.hex(24)}`)

    item(response, {
      _tag: 'ToolCall',
      toolCallId,
      name,
      arguments: args,
      ...(freeform && { format: 'freeform' as const }),
    })

    return toolCallId
  }

  const end = (response: Response, decision?: ResponseDecision) => {
    const { runId, responseId, tokens } = response
    const cacheRead = Math.floor(tokens * 0.82)
    const cacheWrite = Math.floor(tokens * 0.06)
    const account = accounts.get(runId)

    const waits = response.waits.map((wait) =>
      wait._tag !== 'QuestionAsked' && account ? { ...wait, account } : wait,
    )

    append(
      {
        _tag: 'ResponseEnded',
        runId,
        responseId,
        decision: decision ?? (response.toolsRan ? 'Continue' : 'End'),
        model: state.model,
        usage: {
          input: Math.max(1, tokens - cacheRead - cacheWrite),
          output: Math.ceil(response.characters / 4),
          cacheRead,
          cacheWrite,
        },
        timing: {
          timeToFirstTokenMs: text.between(300, 4000),
          generationMs: text.between(800, 60_000),
        },
        promptCharacters: setup.promptCharacters,
      },
      ...waits,
    )
  }

  const openSession = (runId: RunId, background?: Data<'CommandSessionOpened'>['background']) => {
    state.sessions += 1

    append({
      _tag: 'CommandSessionOpened',
      runId,
      sessionId: state.sessions,
      ...(background && { background: { ...background, id: state.sessions } }),
    })

    return state.sessions
  }

  const closeSession = (
    runId: RunId,
    sessionId: number,
    reason: 'Exited' | 'Lost',
    background?: Data<'CommandSessionClosed'>['background'],
  ) =>
    append({
      _tag: 'CommandSessionClosed',
      runId,
      sessionId,
      reason,
      ...(background && { background }),
    })

  const pause = (runId: RunId, reason: RunFailure['reason'], failure: string) =>
    append({ _tag: 'RunPaused', runId, reason, message: failure })

  const retry = (response: Response, reason: RetriedFailure, attempt: number) =>
    append({
      _tag: 'ResponseRetryScheduled',
      runId: response.runId,
      responseId: response.responseId,
      reason,
      attempt,
      retryAt: state.clock + attempt * 4000,
    })

  const changeAccount = (runId: RunId) => append({ _tag: 'ProviderAccountChanged', runId })

  const fallBack = (runId: RunId, account: string) => {
    const current = accounts.get(runId)

    accounts.set(runId, account)

    return append({
      _tag: 'ProviderAccountBound',
      runId,
      account,
      ...(current && { fallbackFrom: current }),
    })
  }

  const withhold = (runId: RunId) => {
    const accepted = events.findLast(({ _tag }) => _tag === 'InputAccepted')

    if (accepted === undefined) {
      throw new Error(`${setup.name} has no accepted input to withhold`)
    }

    return append({ _tag: 'AttachmentsWithheld', runId, through: accepted.sequence })
  }

  const history = (): History => ({
    source: 'synthetic',
    database: 'synthetic',
    threadId: setup.name,
    systemPrompt: setup.systemPrompt,
    delegates: setup.delegates,
    modelId: state.model,
    events,
    characters: state.characters,
    marks,
  })

  return {
    text,
    cells,
    unfinished,
    sequence: () => events.length,
    run: () => RunId.make(text.uuid()),
    cellId: () => CellId.make(text.uuid()),
    nestedCallId: () => ToolCallId.make(text.uuid()),
    append,
    mark,
    useModel,
    queue,
    queueContinuation,
    withdraw,
    open,
    item,
    say,
    think,
    call,
    end,
    account: (runId: RunId) => accounts.get(runId),
    openSession,
    closeSession,
    pause,
    retry,
    changeAccount,
    fallBack,
    withhold,
    history,
  }
}

export type SyntheticThread = ReturnType<typeof makeSyntheticThread>
