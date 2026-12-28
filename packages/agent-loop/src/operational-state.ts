import type { InputId, NoticeId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { HashMap, Option } from 'effect'

import { callRecoveryDraft, emptyCallRecovery } from './call-recovery.ts'
import type { CallRecovery } from './call-recovery.ts'
import { cellDraft, emptyCellBook } from './cell-collection.ts'
import type { CellBook } from './cell-collection.ts'
import { copyOnWrite } from './copy-on-write-map.ts'
import { advanceRunTasks, emptyRunTasks, isTaskEvent } from './run-tasks.ts'
import type { RunTasks } from './run-tasks.ts'

type QueuedInput = Extract<ThreadEvent, { _tag: 'InputQueued' }>

export type QueuedNotice = Extract<ThreadEvent, { _tag: 'ThreadNoticeQueued' }>

type QuestionEvent = Extract<ThreadEvent, { _tag: 'QuestionAsked' | 'QuestionAnswered' }>

type Answer = Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>

export type AcceptedInput = {
  readonly index: number
  readonly event: Extract<ThreadEvent, { _tag: 'InputAccepted' }>
}

type QueuedAccount = { readonly index: number; readonly account: string }

export type InheritedCompaction = Extract<ThreadEvent, { _tag: 'InheritedHistoryCompacted' }>

export const furthestInherited = (
  current: InheritedCompaction | undefined,
  event: ThreadEvent,
): InheritedCompaction | undefined =>
  event._tag === 'InheritedHistoryCompacted' && event.firstKept >= (current?.firstKept ?? 0)
    ? event
    : current

export type OperationalState = {
  readonly length: number
  readonly ordered: boolean
  readonly lastSequence: number
  readonly submissions: HashMap.HashMap<InputId, QueuedInput | Answer>
  readonly queued: ReadonlyMap<InputId, QueuedInput>
  readonly notices: ReadonlyMap<NoticeId, QueuedNotice>
  readonly accountChange: number
  readonly bindings: HashMap.HashMap<RunId, ReadonlyArray<string>>
  readonly accepted: HashMap.HashMap<RunId, ReadonlyArray<AcceptedInput>>
  readonly queuedAccounts: HashMap.HashMap<InputId, QueuedAccount>
  readonly tasks: HashMap.HashMap<RunId, RunTasks>
  readonly questions: HashMap.HashMap<RunId, QuestionEvent>
  readonly answers: HashMap.HashMap<RunId, ReadonlyArray<Answer>>
  readonly commands: ReadonlyMap<number, RunId>
  readonly cells: CellBook
  readonly calls: CallRecovery
  readonly withheld: { readonly input: number; readonly cell: number }
  readonly compaction: Extract<ThreadEvent, { _tag: 'HistoryCompacted' }> | undefined
  readonly inherited: InheritedCompaction | undefined
}

export const emptyOperationalState: OperationalState = {
  length: 0,
  ordered: true,
  lastSequence: Number.NEGATIVE_INFINITY,
  submissions: HashMap.empty(),
  queued: new Map(),
  notices: new Map(),
  accountChange: 0,
  bindings: HashMap.empty(),
  accepted: HashMap.empty(),
  queuedAccounts: HashMap.empty(),
  tasks: HashMap.empty(),
  questions: HashMap.empty(),
  answers: HashMap.empty(),
  commands: new Map(),
  cells: emptyCellBook,
  calls: emptyCallRecovery,
  withheld: { input: 0, cell: 0 },
  compaction: undefined,
  inherited: undefined,
}

const appended = <K, V>(map: HashMap.HashMap<K, ReadonlyArray<V>>, key: K, value: V) =>
  HashMap.set(map, key, [...Option.getOrElse(HashMap.get(map, key), () => []), value])

export const runTasksOf = (state: OperationalState, runId: RunId | undefined) =>
  runId === undefined
    ? emptyRunTasks
    : Option.getOrElse(HashMap.get(state.tasks, runId), () => emptyRunTasks)

type Draft = {
  -readonly [Key in keyof OperationalState]: OperationalState[Key]
}

const recordSubmission = (draft: Draft, event: QueuedInput | Answer) => {
  if (!HashMap.has(draft.submissions, event.inputId)) {
    draft.submissions = HashMap.set(draft.submissions, event.inputId, event)
  }
}

const queue =
  (draft: Draft, queued: ReturnType<typeof copyOnWrite<InputId, QueuedInput>>) =>
  (event: QueuedInput, index: number) => {
    recordSubmission(draft, event)

    queued.write().set(event.inputId, event)

    if (event.account !== undefined && !HashMap.has(draft.queuedAccounts, event.inputId)) {
      draft.queuedAccounts = HashMap.set(draft.queuedAccounts, event.inputId, {
        index,
        account: event.account,
      })
    }
  }

const inputSteps = (draft: Draft, queued: ReturnType<typeof copyOnWrite<InputId, QueuedInput>>) => {
  const dequeue = (inputId: InputId) => {
    if (queued.read().has(inputId)) {
      queued.write().delete(inputId)
    }
  }

  return {
    queue: queue(draft, queued),
    accept: (event: AcceptedInput['event'], index: number) => {
      dequeue(event.inputId)

      draft.accepted = appended(draft.accepted, event.runId, { index, event })
    },
    dequeue,
  }
}

const recordRun = (draft: Draft, event: ThreadEvent, index: number) => {
  if (isTaskEvent(event)) {
    const before = runTasksOf(draft, event.runId)
    const after = advanceRunTasks(before, event, index)

    if (after !== before) {
      draft.tasks = HashMap.set(draft.tasks, event.runId, after)
    }
  } else if (event._tag === 'QuestionAsked') {
    draft.questions = HashMap.set(draft.questions, event.runId, event)
  } else if (event._tag === 'QuestionAnswered') {
    recordSubmission(draft, event)

    draft.questions = HashMap.set(draft.questions, event.runId, event)

    draft.answers = appended(draft.answers, event.runId, event)
  }
}

const recordAccount = (draft: Draft, event: ThreadEvent) => {
  if (event._tag === 'ProviderAccountChanged') {
    draft.accountChange = event.sequence
  } else if (event._tag === 'ProviderAccountBound') {
    draft.bindings = appended(draft.bindings, event.runId, event.account)
  } else if (event._tag === 'AttachmentsWithheld') {
    draft.withheld = {
      input: Math.max(draft.withheld.input, event.through),
      cell: event.sequence,
    }
  } else if (event._tag === 'HistoryCompacted') {
    draft.compaction = event
  } else {
    draft.inherited = furthestInherited(draft.inherited, event)
  }
}

export const commandDraft = (source = emptyOperationalState.commands) => {
  const open = copyOnWrite(source)

  const advance = (event: ThreadEvent) => {
    if (event._tag === 'CommandSessionOpened') {
      open.write().set(event.sessionId, event.runId)
    } else if (event._tag === 'CommandSessionClosed' && open.read().has(event.sessionId)) {
      open.write().delete(event.sessionId)
    }
  }

  return { advance, read: open.read, write: open.write }
}

export const noticeDraft = (source = emptyOperationalState.notices) => {
  const unread = copyOnWrite(source)

  const advance = (event: ThreadEvent) => {
    if (event._tag === 'ThreadNoticeQueued') {
      unread.write().set(event.notice, event)
    } else if (event._tag === 'ThreadNoticeRead') {
      unread.write().delete(event.notice)
    }
  }

  return { advance, read: unread.read }
}

export const extendOperationalState = (
  state: OperationalState,
  events: ReadonlyArray<ThreadEvent>,
): OperationalState => {
  const draft: Draft = { ...state }
  const queued = copyOnWrite(state.queued)
  const inputs = inputSteps(draft, queued)
  const notices = noticeDraft(state.notices)
  const commands = commandDraft(state.commands)
  const cells = cellDraft(state.cells)
  const calls = callRecoveryDraft(state.calls)

  for (let index = state.length; index < events.length; index += 1) {
    const event = events[index]

    if (event === undefined) {
      draft.ordered = false

      continue
    }

    draft.ordered &&= event.sequence > draft.lastSequence
    draft.lastSequence = event.sequence

    if (event._tag === 'InputQueued') {
      inputs.queue(event, index)
    } else if (event._tag === 'InputAccepted') {
      inputs.accept(event, index)
    } else if (event._tag === 'InputWithdrawn') {
      inputs.dequeue(event.inputId)
    } else {
      recordRun(draft, event, index)

      recordAccount(draft, event)
    }

    notices.advance(event)

    commands.advance(event)

    cells.advance(event)

    calls.advance(event, index)
  }

  return {
    ...draft,
    length: events.length,
    queued: queued.read(),
    notices: notices.read(),
    commands: commands.read(),
    cells: cells.publish(),
    calls: calls.publish(),
  }
}
