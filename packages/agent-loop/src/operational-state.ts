import type { InputId, NoticeId, RunId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent } from '@harness/contracts/thread-event'
import { HashMap, HashSet, Option } from 'effect'

import { callRecoveryDraft, emptyCallRecovery } from './call-recovery.ts'
import type { CallRecovery } from './call-recovery.ts'
import { cellDraft, emptyCellBook } from './cell-collection.ts'
import type { CellBook } from './cell-collection.ts'
import { copyOnWrite } from './copy-on-write-map.ts'
import { nextQueueHold } from './queued-messages.ts'
import { advanceRunTasks, emptyRunTasks, isTaskEvent } from './run-tasks.ts'
import type { RunTasks } from './run-tasks.ts'

export const waitThreadName = 'wait_thread'

export type ThreadRun = {
  readonly runId?: RunId
  readonly lastRunId?: RunId
  readonly completedSequence?: number
  readonly failure?: RunFailure
}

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
  readonly threadRun: ThreadRun
  readonly latestResponse: HashMap.HashMap<RunId, number>
  readonly waitRuns: HashSet.HashSet<RunId>
  readonly submissions: HashMap.HashMap<InputId, QueuedInput | Answer>
  readonly queued: ReadonlyMap<InputId, QueuedInput>
  readonly queueHeld: boolean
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

const emptyThreadRun: ThreadRun = {}

export const emptyOperationalState: OperationalState = {
  length: 0,
  ordered: true,
  lastSequence: Number.NEGATIVE_INFINITY,
  threadRun: emptyThreadRun,
  latestResponse: HashMap.empty(),
  waitRuns: HashSet.empty(),
  submissions: HashMap.empty(),
  queued: new Map(),
  queueHeld: false,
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

type LazyDrafts = {
  queued: ReturnType<typeof copyOnWrite<InputId, QueuedInput>> | undefined
  notices: ReturnType<typeof noticeDraft> | undefined
  commands: ReturnType<typeof commandDraft> | undefined
  cells: ReturnType<typeof cellDraft> | undefined
  calls: ReturnType<typeof callRecoveryDraft> | undefined
  readonly state: OperationalState
}

const getQueued = (drafts: LazyDrafts) => (drafts.queued ??= copyOnWrite(drafts.state.queued))

const getNotices = (drafts: LazyDrafts) => (drafts.notices ??= noticeDraft(drafts.state.notices))

const getCommands = (drafts: LazyDrafts) =>
  (drafts.commands ??= commandDraft(drafts.state.commands))

const getCells = (drafts: LazyDrafts) => (drafts.cells ??= cellDraft(drafts.state.cells))

const getCalls = (drafts: LazyDrafts) => (drafts.calls ??= callRecoveryDraft(drafts.state.calls))

const recordSubmission = (draft: Draft, event: QueuedInput | Answer) => {
  if (!HashMap.has(draft.submissions, event.inputId)) {
    draft.submissions = HashMap.set(draft.submissions, event.inputId, event)
  }
}

const dequeueInput = (drafts: LazyDrafts, inputId: InputId) => {
  const queued = getQueued(drafts)

  if (queued.read().has(inputId)) {
    queued.write().delete(inputId)
  }
}

const recordInput = (draft: Draft, drafts: LazyDrafts, event: ThreadEvent, index: number) => {
  if (event._tag === 'InputQueued') {
    recordSubmission(draft, event)

    getQueued(drafts).write().set(event.inputId, event)

    if (event.account !== undefined && !HashMap.has(draft.queuedAccounts, event.inputId)) {
      draft.queuedAccounts = HashMap.set(draft.queuedAccounts, event.inputId, {
        index,
        account: event.account,
      })
    }

    return true
  }

  if (event._tag === 'InputAccepted') {
    dequeueInput(drafts, event.inputId)

    draft.accepted = appended(draft.accepted, event.runId, { index, event })
    draft.threadRun = { runId: event.runId, lastRunId: event.runId }

    return true
  }

  if (event._tag === 'InputWithdrawn') {
    dequeueInput(drafts, event.inputId)

    return true
  }

  return false
}

const recordItem = (draft: Draft, drafts: LazyDrafts, event: ThreadEvent, index: number) => {
  if (event._tag === 'ItemCompleted') {
    draft.latestResponse = HashMap.set(draft.latestResponse, event.runId, event.sequence)

    if (event.item._tag === 'ToolCall') {
      if (event.item.name === waitThreadName) {
        draft.waitRuns = HashSet.add(draft.waitRuns, event.runId)
      }

      getCells(drafts).advance(event)

      getCalls(drafts).advance(event, index)
    }

    return true
  }

  if (event._tag === 'ResponseEnded') {
    draft.latestResponse = HashMap.set(draft.latestResponse, event.runId, event.sequence)

    return true
  }

  if (event._tag === 'ToolCallStarted') {
    getCalls(drafts).advance(event, index)

    return true
  }

  if (event._tag === 'ToolCallFinished') {
    if (!event.nested) {
      getCells(drafts).advance(event)
    }

    getCalls(drafts).advance(event, index)

    return true
  }

  return false
}

const recordRunBoundary = (draft: Draft, drafts: LazyDrafts, event: ThreadEvent, index: number) => {
  if (event._tag === 'RunEnded') {
    draft.threadRun =
      event.failure === undefined
        ? { lastRunId: event.runId, completedSequence: event.sequence }
        : { lastRunId: event.runId, failure: event.failure }

    getCells(drafts).advance(event)

    getCalls(drafts).advance(event, index)

    return true
  }

  if (event._tag === 'RunCancelled') {
    draft.threadRun = { lastRunId: event.runId }

    getCells(drafts).advance(event)

    getCalls(drafts).advance(event, index)

    return true
  }

  if (event._tag === 'RunPaused') {
    draft.threadRun = {
      runId: event.runId,
      lastRunId: event.runId,
      failure: { reason: event.reason, message: event.message },
    }

    return true
  }

  return false
}

const recordRun = (draft: Draft, event: ThreadEvent, index: number) => {
  if (isTaskEvent(event)) {
    const before = runTasksOf(draft, event.runId)
    const after = advanceRunTasks(before, event, index)

    if (after !== before) {
      draft.tasks = HashMap.set(draft.tasks, event.runId, after)
    }

    draft.threadRun = { runId: event.runId, lastRunId: event.runId }

    return true
  }

  if (event._tag === 'QuestionAsked') {
    draft.questions = HashMap.set(draft.questions, event.runId, event)
    draft.threadRun = { runId: event.runId, lastRunId: event.runId }

    return true
  }

  if (event._tag === 'QuestionAnswered') {
    recordSubmission(draft, event)

    draft.questions = HashMap.set(draft.questions, event.runId, event)
    draft.answers = appended(draft.answers, event.runId, event)
    draft.threadRun = { runId: event.runId, lastRunId: event.runId }

    return true
  }

  return false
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

const recordSideChannel = (drafts: LazyDrafts, event: ThreadEvent) => {
  if (
    event._tag === 'CellStarted' ||
    event._tag === 'CellEnded' ||
    event._tag === 'CellOutputLost'
  ) {
    getCells(drafts).advance(event)
  } else if (event._tag === 'ThreadNoticeQueued' || event._tag === 'ThreadNoticeRead') {
    getNotices(drafts).advance(event)
  } else if (event._tag === 'CommandSessionOpened' || event._tag === 'CommandSessionClosed') {
    getCommands(drafts).advance(event)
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

const advanceEvent = (draft: Draft, drafts: LazyDrafts, event: ThreadEvent, index: number) => {
  if (
    recordItem(draft, drafts, event, index) ||
    recordInput(draft, drafts, event, index) ||
    recordRunBoundary(draft, drafts, event, index) ||
    recordRun(draft, event, index)
  ) {
    return
  }

  recordAccount(draft, event)

  recordSideChannel(drafts, event)
}

export const extendOperationalState = (
  state: OperationalState,
  events: ReadonlyArray<ThreadEvent>,
): OperationalState => {
  if (state.length >= events.length) {
    return state
  }

  const draft: Draft = { ...state }

  const drafts: LazyDrafts = {
    queued: undefined,
    notices: undefined,
    commands: undefined,
    cells: undefined,
    calls: undefined,
    state,
  }

  for (let index = state.length; index < events.length; index += 1) {
    const event = events[index]

    if (event === undefined) {
      draft.ordered = false

      continue
    }

    draft.ordered &&= event.sequence > draft.lastSequence
    draft.lastSequence = event.sequence

    advanceEvent(draft, drafts, event, index)

    draft.queueHeld = nextQueueHold(
      draft.queueHeld,
      event,
      getQueued(drafts).read(),
      draft.threadRun.runId !== undefined,
    )
  }

  return {
    ...draft,
    length: events.length,
    queued: drafts.queued ? drafts.queued.read() : state.queued,
    notices: drafts.notices ? drafts.notices.read() : state.notices,
    commands: drafts.commands ? drafts.commands.read() : state.commands,
    cells: drafts.cells ? drafts.cells.publish() : state.cells,
    calls: drafts.calls ? drafts.calls.publish() : state.calls,
  }
}
