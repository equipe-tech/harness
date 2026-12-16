import { projectAttachmentWithholdings } from '@harness/agent-loop/thread-projections'
import { delegatedWorkers } from '@harness/agent-loop/thread-status'
import { CellId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import type { RecordedAt, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Match, Option, Schema } from 'effect'

import { heldPause } from './quota-pause.ts'
import { projectResponses } from './run-usage.ts'
import { clipTarget, describeToolCall, toolStatus } from './tool-step.ts'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

type ToolStep = Extract<WorkStep, { _tag: 'Tool' }>

type ToolDraft = { -readonly [Key in keyof ToolStep]: ToolStep[Key] }

type WorkDraft = { -readonly [Key in keyof Omit<Work, 'steps'>]: Work[Key] } & {
  readonly steps: Array<Exclude<WorkStep, ToolStep> | ToolDraft>
}

type At = typeof RecordedAt.Type

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

type CallEvent = Tagged<
  'ToolCallStarted' | 'ToolCallFinished' | 'QuestionAsked' | 'TaskDelegated' | 'WorkerMessaged'
>

type Call = { readonly name: string; readonly arguments: Schema.Json }

type CellState = Tagged<'CellEnded'>['status'] | 'Running'

const unknownCall: Call = { name: 'Tool call', arguments: null }

const cellStatuses: Record<Tagged<'CellEnded'>['status'], ToolStep['status']> = {
  Completed: 'Completed',
  Failed: 'Failed',
  Interrupted: 'Interrupted',
  InterruptedByRestart: 'Interrupted',
}

const decodeWait = Schema.decodeUnknownOption(Schema.Struct({ cell_id: CellId }))

const waitedCell = (args: Schema.Json) =>
  Option.getOrUndefined(decodeWait(args, { onExcessProperty: 'ignore' }))?.cell_id

const endedBadly = ({ status }: ToolStep) => status === 'Failed' || status === 'Interrupted'

const callKey = ({ runId, toolCallId }: Pick<CallEvent, 'runId' | 'toolCallId'>) =>
  `${runId}\0${toolCallId}`

const stepKey = (event: CallEvent) =>
  `${event.runId}\0${event.toolCallId}\0${'nested' in event ? (event.nested?.cellId ?? '') : ''}`

const questionTarget = ({ questions }: Tagged<'QuestionAsked' | 'TaskAsked'>) =>
  clipTarget(
    questions
      .map(({ question, options }) =>
        options.length === 0
          ? question
          : `${question} ${options.map(({ label }) => label).join(' / ')}`,
      )
      .join(' · '),
  )

const userMessage = ({ inputId, text, attachments, mentions }: Tagged<'InputQueued'>) => ({
  role: 'User' as const,
  inputId,
  text,
  ...(attachments.length > 0 && { attachments }),
  ...(mentions.length > 0 && { mentions }),
})

const timelineBuilder = (history: ReadonlyArray<ThreadEvent>) => {
  const entries: Array<Exclude<TimelineEntry, Work> | WorkDraft | Tagged<'InputQueued'>> = []
  const { answer, runUsage } = projectResponses(history)
  const withheld = projectAttachmentWithholdings(history)
  const held = new Set(heldPause(history)?.held)
  const queued = new Map<InputId, Tagged<'InputQueued'>>()
  const calls = new Map<string, Call>()
  const asked = new Map<string, ReadonlyArray<string>>()
  const tools = new Map<string, ToolDraft>()
  const scripts = new Map<CellId, ToolDraft>()
  const cells = new Map<ToolDraft, CellState>()
  const hidden = new Set<ToolDraft>()
  const collectors = new Set<ToolDraft>()
  let work: WorkDraft | undefined
  let boundaryAt: At = null
  let limitPause: Tagged<'RunPaused'> | undefined

  const closeWork = (at: At) => {
    if (work) {
      work.open = false

      work.finishedAt = at

      work = undefined
    }
  }

  const openWork = ({ sequence, recordedAt }: ThreadEvent) => {
    if (!work) {
      work = {
        _tag: 'Work',
        sequence,
        steps: [],
        open: true,
        startedAt: boundaryAt ?? recordedAt,
        finishedAt: null,
      }

      entries.push(work)
    }

    return work
  }

  const pushEntry = (entry: Exclude<TimelineEntry, Work>, at: At) => {
    closeWork(at)

    entries.push(entry)

    boundaryAt = at
  }

  const pushMessage = (
    event: ThreadEvent,
    message: Omit<Extract<TimelineEntry, { _tag: 'Message' }>, '_tag' | 'sequence' | 'sentAt'>,
  ) =>
    pushEntry(
      { _tag: 'Message', sequence: event.sequence, ...message, sentAt: event.recordedAt },
      event.recordedAt,
    )

  const stopRun = (event: ThreadEvent) => {
    closeWork(event.recordedAt)

    boundaryAt = null
  }

  const pushStop = (
    event: ThreadEvent,
    stop: Pick<Extract<TimelineEntry, { _tag: 'RunStopped' }>, 'cause' | 'reason'>,
  ) => {
    pushEntry(
      {
        _tag: 'RunStopped',
        sequence: event.sequence,
        ...stop,
        ...(event.recordedAt !== null && { at: event.recordedAt }),
      },
      event.recordedAt,
    )

    boundaryAt = null
  }

  const startTool = (event: CallEvent, { name, arguments: args }: Call, startedAt: At) => {
    const tool: ToolDraft = {
      _tag: 'Tool',
      sequence: event.sequence,
      name,
      ...describeToolCall(name, args),
      status: 'Running',
      startedAt,
      finishedAt: null,
    }

    openWork(event).steps.push(tool)

    tools.set(stepKey(event), tool)

    if (name === 'wait') {
      const cellId = waitedCell(args)

      const waits = cellId !== undefined && scripts.has(cellId) ? collectors : hidden

      waits.add(tool)
    }

    return tool
  }

  const toolOf = (event: CallEvent, startedAt: At) =>
    tools.get(stepKey(event)) ??
    startTool(event, calls.get(callKey(event)) ?? unknownCall, startedAt)

  const apply = Match.type<ThreadEvent>().pipe(
    Match.tagsExhaustive({
      InputQueued: (event) => {
        queued.set(event.inputId, event)

        if (held.has(event) || (event.delivery === 'Interrupt' && event.steerRunId !== undefined)) {
          entries.push(event)
        }
      },
      InputAccepted: (event) => {
        const input = queued.get(event.inputId)

        queued.delete(event.inputId)

        if (input?.continuation) {
          pushEntry(
            {
              _tag: 'RunContinued',
              sequence: event.sequence,
              ...(input.background && { background: true }),
              ...(event.recordedAt !== null && { at: event.recordedAt }),
              ...(input.model && { model: input.model }),
            },
            event.recordedAt,
          )
        } else if (input) {
          pushMessage(event, userMessage(input))
        }
      },
      InputWithdrawn: (event) => {
        queued.delete(event.inputId)
      },
      ItemCompleted: (event) => {
        const { item } = event

        if (item._tag === 'AssistantText') {
          pushMessage(event, {
            role: 'Assistant',
            text: item.text,
            ...answer(event),
          })
        }

        if (item._tag === 'Reasoning' && item.text.trim() !== '') {
          openWork(event).steps.push({
            _tag: 'Thought',
            sequence: event.sequence,
            text: item.text.trim(),
          })
        }

        if (item._tag === 'ToolCall') {
          calls.set(callKey({ runId: event.runId, toolCallId: item.toolCallId }), item)
        }
      },
      ResponseStarted: () => {},
      ResponseFailed: () => {},
      ResponseInterrupted: () => {},
      ResponseEnded: () => {},
      ResponseRetryScheduled: (event) => {
        const { sequence, reason, attempt, retryAt } = event

        openWork(event).steps.push({ _tag: 'Retry', sequence, reason, attempt, retryAt })
      },
      CellStarted: (event) => {
        const script = tools.get(`${event.runId}\0${event.toolCallId}\0`)

        if (script) {
          scripts.set(event.cellId, script)

          cells.set(script, 'Running')
        }
      },
      CellEnded: (event) => {
        const script = scripts.get(event.cellId)

        if (script) {
          cells.set(script, event.status)
        }

        if (script && (script.status === 'Running' || script.status === 'Completed')) {
          script.status = cellStatuses[event.status]

          script.finishedAt = event.recordedAt
        }
      },
      ToolCallStarted: (event) => {
        const script = event.nested && scripts.get(event.nested.cellId)

        if (script) {
          hidden.add(script)
        }

        startTool(event, event.nested ?? calls.get(callKey(event)) ?? unknownCall, event.recordedAt)
      },
      ToolCallFinished: (event) => {
        const tool = toolOf(event, null)
        const cell = cells.get(tool)

        if (event.outcome._tag === 'Completed' && cell !== undefined && cell !== 'Completed') {
          return
        }

        tool.status = toolStatus(tool.kind, event.outcome)

        tool.finishedAt = event.recordedAt
      },
      CommandSessionOpened: () => {},
      CommandSessionClosed: ({ sequence, background }) => {
        if (background && background.completion !== 'silent') {
          const { name, status, exitCode } = background

          entries.push({
            _tag: 'BackgroundFinished',
            sequence,
            name,
            status,
            ...(exitCode !== undefined && { exitCode }),
          })
        }
      },
      QuestionAsked: (event) => {
        const tool = toolOf(event, event.recordedAt)

        tool.kind = 'Question'

        tool.target = questionTarget(event)

        tool.status = 'Waiting'

        asked.set(
          callKey(event),
          event.questions.map(({ question }) => question),
        )
      },
      QuestionAnswered: (event) => {
        pushEntry(
          {
            _tag: 'Answer',
            sequence: event.sequence,
            inputId: event.inputId,
            questions: asked.get(callKey(event)) ?? [],
            reply: event.reply ?? { _tag: 'Text', text: event.text },
          },
          event.recordedAt,
        )
      },
      TaskDelegated: (event) => {
        const tool = toolOf(event, event.recordedAt)

        if (tool.kind !== 'WorkerMessage') {
          tool.kind = 'Task'

          tool.target = clipTarget(event.task)
        }
      },
      WorkerMessaged: (event) => {
        toolOf(event, event.recordedAt)
      },
      TaskAsked: (event) => {
        openWork(event).steps.push({
          _tag: 'WorkerQuestion',
          sequence: event.sequence,
          text: questionTarget(event),
        })
      },
      TaskFinished: () => {},
      ProviderAccountBound: () => {},
      ProviderAccountChanged: () => {},
      HistoryCompacted: (event) => {
        openWork(event).steps.push({ _tag: 'Compaction', sequence: event.sequence })
      },
      InstructionsLoaded: (event) => {
        openWork(event).steps.push({
          _tag: 'Instructions',
          sequence: event.sequence,
          paths: event.files.map(({ path }) => path),
        })
      },
      AttachmentsWithheld: (event) => {
        pushEntry(
          {
            _tag: 'AttachmentsWithheld',
            sequence: event.sequence,
            names: withheld.get(event.sequence) ?? [],
          },
          event.recordedAt,
        )
      },
      RunPaused: (event) => {
        pushStop(event, { cause: 'Paused', reason: event.reason })

        limitPause = event.reason === 'UsageLimitReached' ? event : undefined
      },
      RunCancelled: (event) => {
        const last = entries.findLast((entry) => entry._tag !== 'InputQueued')

        if (limitPause?.runId === event.runId && last?.sequence === limitPause.sequence) {
          stopRun(event)
        } else {
          pushStop(event, { cause: 'Cancelled' })
        }
      },
      RunEnded: (event) => {
        if (event.failure) {
          pushStop(event, { cause: 'Failed', reason: event.failure.reason })
        } else {
          stopRun(event)
        }
      },
    }),
  )

  const shown = (step: WorkDraft['steps'][number]) =>
    step._tag !== 'Tool' || (!collectors.has(step) && (!hidden.has(step) || endedBadly(step)))

  const finish = (entry: (typeof entries)[number]): ReadonlyArray<TimelineEntry> => {
    if (entry._tag === 'InputQueued') {
      const { sequence, recordedAt: sentAt } = entry

      return queued.get(entry.inputId) === entry
        ? [{ _tag: 'Message', sequence, sentAt, queued: true, ...userMessage(entry) }]
        : []
    }

    if (entry._tag !== 'Work') {
      return [entry]
    }

    const steps = entry.steps.filter(shown)

    return steps.length === 0 ? [] : [{ ...entry, steps }]
  }

  const runningTools = () =>
    entries.flatMap((entry) =>
      entry._tag === 'Work'
        ? entry.steps.flatMap((step) =>
            step._tag === 'Tool' && step.status === 'Running' ? [step.kind] : [],
          )
        : [],
    )

  return {
    apply,
    stopRun,
    result: () => ({
      timeline: entries.flatMap(finish),
      runningTools: runningTools(),
      ...(runUsage && { runUsage }),
    }),
  }
}

const pauseCleanup = new Set<ThreadEvent['_tag']>([
  'CommandSessionClosed',
  'CellEnded',
  'ToolCallFinished',
  'InputWithdrawn',
])

const pauseSettled = (
  history: ReadonlyArray<ThreadEvent>,
  index: number,
  pause: Tagged<'RunPaused'>,
) => {
  let cursor = index + 1
  let next = history[cursor]

  while (next && pauseCleanup.has(next._tag)) {
    cursor += 1

    next = history[cursor]
  }

  return (
    next?._tag === 'RunEnded' &&
    next.runId === pause.runId &&
    next.failure?.reason === pause.reason &&
    next.failure.message === pause.message
  )
}

export const projectWork = (
  history: ReadonlyArray<ThreadEvent>,
): Required<Pick<ThreadDetail, 'timeline' | 'runningTools'>> & Pick<ThreadDetail, 'runUsage'> => {
  const work = timelineBuilder(history)

  for (const [index, event] of history.entries()) {
    if (event._tag === 'RunPaused' && pauseSettled(history, index, event)) {
      work.stopRun(event)
    } else {
      work.apply(event)
    }
  }

  return work.result()
}

export const projectWorkers = (
  history: ReadonlyArray<ThreadEvent>,
): Pick<ThreadDetail, 'workers'> => {
  const workers = delegatedWorkers(history)

  return workers.length === 0 ? {} : { workers }
}
