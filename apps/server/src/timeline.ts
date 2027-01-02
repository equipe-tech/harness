import { waitedCell, waitToolName } from '@harness/agent-loop/cell-collection'
import { projectAttachmentWithholdings } from '@harness/agent-loop/thread-projections'
import type { CellId, RunId } from '@harness/contracts/ids'
import { chosenPreviews } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import type { RecordedAt, ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Function, Match, Option } from 'effect'
import type { Schema } from 'effect'

import { acceptedInputEntry, noticeEntry, queuedEntries } from './accepted-input-entry.ts'
import { backgroundFinished } from './background-finished.ts'
import { trackBoardReports } from './board-report-entry.ts'
import { trackQueuedInputs } from './queued-inputs.ts'
import type { RunBoundary } from './run-boundary.ts'
import { pauseSettled } from './run-pause.ts'
import { projectResponses } from './run-usage.ts'
import { threadStopEntry } from './thread-stop-entry.ts'
import { timelineRequests } from './timeline-requests.ts'
import { emptySeal } from './timeline-seal.ts'
import type { ProjectedWork, TimelineSeal } from './timeline-seal.ts'
import {
  cellStatuses,
  clipTarget,
  deliveredImages,
  describeToolCall,
  questionTarget,
  toolStatus,
} from './tool-step.ts'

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

const endedBadly = ({ status }: ToolStep) => status === 'Failed' || status === 'Interrupted'

const callKey = ({ runId, toolCallId }: Pick<CallEvent, 'runId' | 'toolCallId'>) =>
  `${runId}\0${toolCallId}`

const stepKey = (event: CallEvent) =>
  `${event.runId}\0${event.toolCallId}\0${'nested' in event ? (event.nested?.cellId ?? '') : ''}`

export { emptySeal }

export type { TimelineSeal }

const timelineBuilder = (history: ReadonlyArray<ThreadEvent>, sealed: TimelineSeal) => {
  const entries: Array<Exclude<TimelineEntry, Work> | WorkDraft> = []
  const { answer, runUsage } = projectResponses(history.slice(sealed.index))
  const withheld = Function.memoize(projectAttachmentWithholdings)
  const queued = trackQueuedInputs(sealed.queued)
  const notices = new Map(sealed.notices)
  const requests = timelineRequests()
  const reports = trackBoardReports()
  const calls = new Map<string, Call>()
  const asked = new Map<string, ReadonlyArray<Question>>()
  const tools = new Map<string, ToolDraft>()
  const scripts = new Map<CellId, ToolDraft>()
  const cells = new Map<ToolDraft, CellState>()
  const hidden = new Set<ToolDraft>()
  const collectors = new Set<ToolDraft>()
  const inputRuns = new Set<RunId>()
  let work: WorkDraft | undefined
  let boundaryAt = sealed.boundaryAt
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

  const addImages = (event: Tagged<'ToolCallFinished'>) => {
    const images = deliveredImages(event)

    if (images.length > 0) {
      const current = openWork(event)

      current.images = [...(current.images ?? []), ...images]
    }
  }

  const pushEntry = (entry: Exclude<TimelineEntry, Work>, at: At) => {
    closeWork(at)

    entries.push(entry)

    boundaryAt = at
  }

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

    if (name === waitToolName) {
      const collects = Option.exists(waitedCell({ name, arguments: args }), (id) => scripts.has(id))

      const waits = collects ? collectors : hidden

      waits.add(tool)
    }

    return tool
  }

  const toolOf = (event: CallEvent, startedAt: At) =>
    tools.get(stepKey(event)) ??
    startTool(event, calls.get(callKey(event)) ?? unknownCall, startedAt)

  const apply = Match.type<ThreadEvent>().pipe(
    Match.tagsExhaustive({
      InputQueued: queued.queue,
      InputAccepted: (event) => {
        const input = queued.accept(event)
        const joined = inputRuns.has(event.runId)

        inputRuns.add(event.runId)

        reports.startRun()

        if (input) {
          pushEntry(acceptedInputEntry(event, input, joined), event.recordedAt)
        }
      },
      InputWithdrawn: queued.withdraw,
      BoardReportDelivered: (event) => {
        entries.push(reports.deliver(event))
      },
      ItemCompleted: (event) => {
        const { item } = event

        if (item._tag === 'AssistantText') {
          pushEntry(
            {
              _tag: 'Message',
              sequence: event.sequence,
              role: 'Assistant',
              text: item.text,
              ...answer(event),
              sentAt: event.recordedAt,
            },
            event.recordedAt,
          )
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
      ResponseEnded: () => {},
      ResponseRetryScheduled: (event) => {
        const { sequence, reason, attempt, retryAt } = event

        openWork(event).steps.push({ _tag: 'Retry', sequence, reason, attempt, retryAt })
      },
      CellStarted: (event) => {
        const script = tools.get(`${event.runId}\0${event.toolCallId}\0`)

        if (script) {
          collectors.delete(script)

          hidden.delete(script)

          scripts.set(event.cellId, script)

          cells.set(script, 'Running')
        }
      },
      CellOutputLost: () => {},
      CellEnded: (event) => {
        const script = scripts.get(event.cellId)

        if (script && event.status === 'InterruptedByRestart' && cells.get(script) !== 'Running') {
          return
        }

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

        addImages(event)

        reports.submit(event, calls.get(callKey(event))?.name)

        if (event.outcome._tag === 'Completed' && cell !== undefined && cell !== 'Completed') {
          return
        }

        tool.status = toolStatus(tool.kind, event.outcome)

        tool.finishedAt = event.recordedAt
      },
      CommandSessionOpened: () => {},
      CommandSessionClosed: (event) => {
        entries.push(...backgroundFinished(event))
      },
      QuestionAsked: (event) => {
        const tool = toolOf(event, event.recordedAt)

        tool.kind = 'Question'

        tool.target = questionTarget(event)

        tool.status = 'Waiting'

        asked.set(callKey(event), event.questions)
      },
      QuestionAnswered: (event) => {
        const questions = asked.get(callKey(event)) ?? []
        const previews = event.reply === undefined ? [] : chosenPreviews(questions, event.reply)

        pushEntry(
          {
            _tag: 'Answer',
            sequence: event.sequence,
            inputId: event.inputId,
            questions: questions.map(({ question }) => question),
            ...(previews.some((chosen) => chosen.length > 0) && { previews }),
            reply: event.reply ?? { _tag: 'Text', text: event.text },
            ...(event.recordedAt !== null && { at: event.recordedAt }),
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
      ThreadRequested: ({ sequence, request, target, text, recordedAt: sentAt }) => {
        pushEntry(
          { _tag: 'ThreadRequest', sequence, request, target, text, sentAt, status: 'queued' },
          sentAt,
        )
      },
      ThreadNoticeQueued: (event) => {
        notices.set(event.notice, event)
      },
      ThreadNoticeRead: (event) => {
        notices.delete(event.notice)

        pushEntry(noticeEntry(event), event.recordedAt)
      },
      RoomPostsRead: ({ sequence, room, posts, older, recordedAt }) => {
        pushEntry({ _tag: 'RoomPosts', sequence, room, posts, older }, recordedAt)
      },
      ThreadNotificationSkipped: () => {},
      ParentObserved: () => {},
      ThreadRequestProgress: requests.update,
      ThreadRequestClosed: requests.update,
      ProviderAccountBound: () => {},
      ProviderAccountChanged: () => {},
      HistoryCompacted: (event) => {
        openWork(event).steps.push({ _tag: 'Compaction', sequence: event.sequence })
      },
      InheritedHistoryCompacted: () => {},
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
            names: withheld(history).get(event.sequence) ?? [],
          },
          event.recordedAt,
        )
      },
      RunPaused: (event) => {
        pushStop(event, { cause: 'Paused', reason: event.reason })

        limitPause = event.reason === 'UsageLimitReached' ? event : undefined
      },
      RunCancelled: (event) => {
        if (event.afterEnd) {
          entries.push(threadStopEntry(event))

          return
        }

        queued.closeRun()

        const last = entries.findLast((entry) => entry._tag !== 'Message' || !entry.report)

        if (limitPause?.runId === event.runId && last?.sequence === limitPause.sequence) {
          stopRun(event)
        } else {
          pushStop(event, { cause: 'Cancelled' })
        }
      },
      RunEnded: (event) => {
        queued.closeRun()

        reports.endRun(event)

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
    if (entry._tag !== 'Work') {
      return [entry]
    }

    const steps = entry.steps.filter(shown)

    return steps.length === 0 && !entry.images ? [] : [{ ...entry, steps }]
  }

  const runningTools = () => [
    ...sealed.runningTools,
    ...entries.flatMap((entry) =>
      entry._tag === 'Work'
        ? entry.steps.flatMap((step) =>
            step._tag === 'Tool' && step.status === 'Running' ? [step.kind] : [],
          )
        : [],
    ),
  ]

  const timeline = () => requests.project([...sealed.timeline, ...entries.flatMap(finish)])

  return {
    apply,
    stopRun,
    seal: (boundary: RunBoundary): TimelineSeal =>
      work
        ? sealed
        : {
            ...boundary,
            timeline: timeline(),
            runningTools: runningTools(),
            queued: queued.current(),
            notices: new Map(notices),
            boundaryAt,
          },
    result: (): ProjectedWork => ({
      timeline: [...timeline(), ...queuedEntries(history, queued.current(), notices)],
      runningTools: runningTools(),
      ...(runUsage && { runUsage }),
    }),
  }
}

export const projectTimeline = (
  history: ReadonlyArray<ThreadEvent>,
  start = emptySeal,
  boundary: RunBoundary = start,
) => {
  const builder = timelineBuilder(history, start)
  let sealed = start

  for (const [offset, event] of history.slice(start.index).entries()) {
    const index = start.index + offset

    if (index === boundary.index && index > start.index) {
      sealed = builder.seal(boundary)
    }

    if (event._tag === 'RunPaused' && pauseSettled(history, index, event)) {
      builder.stopRun(event)
    } else {
      builder.apply(event)
    }
  }

  return { work: builder.result(), sealed }
}

export const projectWork = (history: ReadonlyArray<ThreadEvent>) => projectTimeline(history).work
