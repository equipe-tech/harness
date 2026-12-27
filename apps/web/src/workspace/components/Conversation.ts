import { ThreadId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import type { ThreadDetail, ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { commandOutcome } from '../background-commands.ts'
import { conversationPages, pageEntries, visibleStep } from '../conversation-pages.ts'
import type { ConversationEntry } from '../conversation-pages.ts'
import { limitPause, quotaPaused } from '../quota-pause.ts'
import { retryWait, runActivity, runActivityMark } from '../run-activity.ts'
import { recordedStop, runStopText, unrecordedStopText } from '../run-stop.ts'
import { markThreadRead, viewedThreadRead } from '../thread-read.ts'
import { hasOpenRun, isRunning, waitText } from '../thread-summary.ts'
import { TimelineSelection, trackTimelinePosition } from '../timeline-position.ts'
import { continuationText, latestTurnEntry, replySlots } from '../turns.ts'
import { pendingBubble } from '../workspace-notice.ts'
import { zenTailNotice } from '../zen-timeline.ts'
import { agentMessage } from './AgentMessage.ts'
import { answerCard } from './AnswerCard.ts'
import { CodeWraps } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'
import { HistoryWindow } from './HistoryWindow.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { messageTime } from './MessageTime.ts'
import { ModelContinued } from './ModelContinued.ts'
import { RunFoldPause, runFoldRow, RunFolds, shownFolds } from './RunFold.ts'
import { runStopView, unrecordedStopView } from './RunStop.ts'
import type { StopRetry } from './RunStop.ts'
import { streamingReply } from './StreamingReply.ts'
import { threadTargets } from './ThreadLink.ts'
import type { PickThread, ThreadLinks } from './ThreadLink.ts'
import { usageSummary } from './UsageMeter.ts'
import { PromptFolds, userMessage } from './UserMessage.ts'
import { WorkBlock, WorkViews } from './WorkBlock.ts'
import { WorkingLine } from './WorkingLine.ts'

const AcknowledgeThreadRead = Mount.make(
  'AcknowledgeThreadRead',
  { args: { id: ThreadId, sequence: Schema.Natural } },
  (_node, _initial, changes) =>
    Stream.runForEach(changes, (request) =>
      markThreadRead(request).pipe(
        Effect.retry({
          times: 2,
          schedule: Schedule.spaced('400 millis'),
          while: ({ reason }) => reason === 'Unavailable',
        }),
        Effect.ignore,
      ),
    ).pipe(Effect.as(Component.noop)),
)

export const FollowLatestTurn = Mount.make(
  'FollowLatestTurn',
  { args: TimelineSelection.fields },
  (timeline: HTMLElement, initial, changes) =>
    trackTimelinePosition(timeline, initial, changes).pipe(Effect.as(Component.noop)),
)

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

type Message = Extract<TimelineEntry, { _tag: 'Message' }>

const workView = <M>(
  h: Html.H<M>,
  work: Work,
  thread: ThreadId,
  worker: boolean,
  active: boolean,
  display: WorkDisplay,
) => {
  const steps = worker ? work.steps : work.steps.filter(visibleStep)

  return WorkBlock(h, {
    key: `work-${thread}-${work.sequence}`,
    props: { thread, work: { ...work, steps }, active, worker, display },
  })
}

type Workers = ReadonlyArray<ThreadSummary>

type Participants<M> = {
  readonly workers: Workers
  readonly links: ThreadLinks<M> | undefined
}

const assistantMessage = <M>(
  h: Html.H<M>,
  entry: Message,
  thread: ThreadId,
  sentAt: number | null,
  slot: number,
  pick?: PickThread<M>,
) =>
  h.div
    .key(String(entry.sequence))
    .class('message message-assistant')
    .attrs({ 'aria-label': entry.role, 'data-entry': String(entry.sequence) })
    .children(
      messageMarkdown(h, thread, String(entry.sequence), entry.text, slot, 'Thread', pick),
      h.div.class('message-actions').children(
        entry.runUsage && usageSummary(h, entry.runUsage),
        sentAt !== null && messageTime(h, sentAt),
        CopyButton(h, {
          key: `copy-${thread}-${entry.sequence}`,
          props: { text: entry.text, label: 'Copy message' },
        }),
      ),
    )

const noWorkers: Workers = []

const queuedTime = (entry: Message, thread: ThreadDetail) =>
  entry.queued ? (thread.quotaResume?.schedule?.resetsAt ?? null) : undefined

const messageView = <M>(
  h: Html.H<M>,
  entry: Message | Extract<TimelineEntry, { _tag: 'ThreadRequest' }>,
  thread: ThreadDetail,
  participants: Participants<M>,
  first: Message | undefined,
) => {
  const sentAt = entry === first ? null : entry.sentAt

  if (entry._tag === 'ThreadRequest' || entry.role === 'Agent') {
    return agentMessage(h, entry, thread.id, sentAt, participants.links, entry === first)
  }

  if (entry.role === 'Assistant') {
    const slot = replySlots(thread.timeline).saved.get(entry.sequence) ?? entry.sequence

    return h.lazy(assistantMessage<M>, entry, thread.id, sentAt, slot, participants.links?.pick)
  }

  const mentionsWorker = entry.mentions?.some(({ target }) => target._tag === 'Worker')

  return h.lazy(
    userMessage<M>,
    entry,
    thread.id,
    mentionsWorker ? participants.workers : noWorkers,
    sentAt,
    queuedTime(entry, thread),
    participants.links?.pick,
  )
}

const runContinueView = <M>(
  h: Html.H<M>,
  entry: Extract<ConversationEntry, { _tag: 'RunContinued' }>,
  timeline: ThreadDetail['timeline'],
) => {
  const { at, model, sequence } = entry
  const previous = timeline[timeline.findIndex((candidate) => candidate.sequence === sequence) - 1]
  const line = h.p.key(String(sequence)).class('run-continue')

  if (at === undefined || !limitPause(previous)) {
    return line.children(continuationText(entry))
  }

  return line.children(
    model === undefined
      ? ['Resumed at ', messageTime(h, at)]
      : ModelContinued(h, { key: `continued-${sequence}`, props: { model, at } }),
  )
}

const backgroundMessage = <M>(
  h: Html.H<M>,
  entry: Extract<TimelineEntry, { _tag: 'BackgroundFinished' }>,
) =>
  h.p
    .key(String(entry.sequence))
    .class('background-finished')
    .attrs({
      role: 'note',
      'aria-label': 'Background command',
      'data-failed': entry.status === 'error' ? '' : undefined,
    })
    .children(icon(h, 'terminal'), `${entry.name} · ${commandOutcome(entry)}`)

const entryView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  participants: Participants<M>,
  entry: Exclude<ConversationEntry, { _tag: 'RunFold' }>,
  display: WorkDisplay,
  first: Message | undefined,
  retry: StopRetry<M> | undefined,
) => {
  switch (entry._tag) {
    case 'ZenNotice':
      return h.p.key(`step-notice-${entry.sequence}`).class('workspace-notice').children(entry.text)
    case 'Work':
      return h.lazy(
        workView<M>,
        entry,
        thread.id,
        thread.coordinator !== undefined,
        hasOpenRun(thread),
        display,
      )
    case 'Answer':
      return answerCard(h, entry, thread.coordinator !== undefined)
    case 'AttachmentsWithheld':
      return h.p
        .key(String(entry.sequence))
        .class('workspace-notice')
        .children(attachmentWithholdingNotice(entry.names))
    case 'RunStopped':
      return runStopView(h, entry, retry)
    case 'BackgroundFinished':
      return backgroundMessage(h, entry)
    case 'RunContinued':
      return runContinueView(h, entry, thread.timeline)
    case 'ThreadRequest':
    case 'Message':
      return messageView(h, entry, thread, participants, first)
  }
}

const entriesView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  participants: Participants<M>,
  entries: ReadonlyArray<ConversationEntry>,
  first: Message | undefined,
  display: WorkDisplay,
  retry: StopRetry<M> | undefined,
) =>
  entries.flatMap((entry) => {
    if (
      entry._tag === 'RunStopped' &&
      entry.sequence === thread.quotaResume?.stopSequence &&
      quotaPaused(thread)
    ) {
      return []
    }

    const row =
      entry._tag === 'RunFold'
        ? runFoldRow(h, entry, display)
        : entryView(h, thread, participants, entry, display, first, retry)

    if (entry === first && first.sentAt !== null) {
      return [messageTime(h, first.sentAt).key('started').class('timeline-time'), row]
    }

    return row
  })

const workingView = <M>(h: Html.H<M>, thread: ThreadDetail, display: WorkDisplay) =>
  thread.status === 'Running' &&
  WorkingLine(h, {
    key: `working-${thread.id}`,
    props: {
      mark: runActivityMark(thread),
      activity: waitText(thread) ?? runActivity(thread),
      retryAt: isRunning(thread) ? retryWait(thread) : null,
      startedAt: isRunning(thread) ? thread.runStartedAt : null,
      ...(display !== 'Zen' && thread.runUsage && { runUsage: thread.runUsage }),
    },
  })

const emptyThread = ({ timeline, streaming, status }: ThreadDetail) =>
  timeline.length === 0 && !streaming && status !== 'Running'

type Pages = ReturnType<typeof conversationPages>

const pageList = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  participants: Participants<M>,
  display: WorkDisplay,
  { items, keys, candidates, withRetry }: Pages['history'],
  first: Message | undefined,
  kind: 'History' | 'Latest',
  retry: StopRetry<M> | undefined,
) => {
  const pageView = ({ key, turn, continued, rows }: Pages['history']['items'][number]) =>
    h.div
      .key(`page-${key}`)
      .class('turn')
      .attrs({
        'data-page': key,
        'data-turn': turn === undefined || continued ? undefined : String(turn),
        'data-continued': turn !== undefined && continued ? String(turn) : undefined,
      })
      .children(entriesView(h, thread, participants, rows, first, display, retry))

  if (items.length <= 16) {
    return items.map(pageView)
  }

  return HistoryWindow(h, {
    key: `${kind}-${thread.id}`,
    props: {
      kind,
      count: items.length,
      keys,
      entries: pageEntries(items),
      candidates: retry ? withRetry(retry.stop) : candidates,
    },
    view: ({ list, indices }) =>
      list(h.div.class('turn').attrs({ role: 'list', 'data-history-window': kind })).children(
        indices.map((index) => {
          const page = items[index]

          return (
            page !== undefined &&
            pageView(page).attrs({
              role: 'listitem',
              'aria-posinset': String(index + 1),
              'aria-setsize': String(items.length),
            })
          )
        }),
      ),
  })
}

type Pending = { readonly text: string; readonly inputId?: InputId }

const missingCancellation = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  retry: StopRetry<M> | undefined,
) => {
  if (thread.status !== 'Idle' || thread.stopSequence === undefined || recordedStop(thread)) {
    return undefined
  }

  return runStopView(
    h,
    { _tag: 'RunStopped', sequence: thread.stopSequence, cause: 'Cancelled' },
    retry,
  )
}

const tailView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  display: WorkDisplay,
  notice: string | undefined,
  stopped: string | undefined,
  retry: StopRetry<M> | undefined,
  reply: ReturnType<typeof streamingReply<M>> | undefined,
) => [
  display === 'Zen'
    ? notice !== undefined && h.p.key('run-notice').class('workspace-notice').children(notice)
    : reply,
  workingView(h, thread, display),
  stopped !== undefined && unrecordedStopView(h, stopped, retry),
  missingCancellation(h, thread, retry),
]

const failureAnnouncement = (thread: ThreadDetail, fallback: string | undefined) => {
  if (thread.status !== 'Failed' || quotaPaused(thread)) {
    return undefined
  }

  const stop = recordedStop(thread)

  return stop ? runStopText(stop) : fallback
}

const contentView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  participants: Participants<M>,
  display: WorkDisplay,
  pending: Pending | undefined,
  retry: StopRetry<M> | undefined,
  reply: ReturnType<typeof streamingReply<M>> | undefined,
  { first, history, latest, sequence }: Pages,
) => {
  const content = h.div.class('timeline-content')
  const notice = display === 'Zen' ? zenTailNotice(thread) : undefined
  const stopped = unrecordedStopText(thread)

  if (pending === undefined && (notice ?? stopped) === undefined && emptyThread(thread)) {
    return content.children(h.p.class('workspace-notice').children('No messages in this thread.'))
  }

  const tail = [
    ...tailView(h, thread, display, notice, stopped, retry, reply),
    pending !== undefined && pendingBubble(h, pending.text),
  ]

  return content.children(
    h.span
      .key('failure-announcement')
      .class('visually-hidden')
      .attr('aria-live', 'assertive')
      .children(failureAnnouncement(thread, stopped)),
    pageList(h, thread, participants, display, history, first, 'History', retry),
    sequence === undefined
      ? tail
      : h.div
          .key(`turn-${sequence}`)
          .class('turn turn-latest')
          .attr('data-turn', String(sequence))
          .children(
            pageList(h, thread, participants, display, latest, first, 'Latest', retry),
            tail,
          ),
  )
}

const followSelection = (
  thread: ThreadDetail,
  pages: Pages,
  retained: boolean,
  pending?: Pending,
) => {
  const last = latestTurnEntry(thread.timeline)

  return FollowLatestTurn({
    id: thread.id,
    turn: last?.sequence ?? 0,
    ...shownFolds(pages),
    ...(retained && { retained }),
    ...(pending?.inputId && { pending: pending.inputId }),
    ...(last?._tag === 'Message' && last.inputId && { input: last.inputId }),
  })
}

export const conversation = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  markRead: boolean,
  workers: Workers,
  workDisplay: WorkDisplay,
  {
    label = 'Conversation timeline',
    summary,
    links,
    pending,
    retry,
    retained = false,
  }: {
    readonly label?: string
    readonly summary?: ThreadSummary | undefined
    readonly links?: ThreadLinks<M>
    readonly pending?: Pending | undefined
    readonly retry?: StopRetry<M> | undefined
    readonly retained?: boolean
  } = {},
) => {
  const reply = workDisplay === 'Zen' ? undefined : streamingReply(h, thread, links)

  return RunFolds(h, {
    key: thread.id,
    view: ({ folds: { choices, limit } }) => {
      const pages = conversationPages(thread, workDisplay, choices, limit)
      const through = shownFolds(pages).folds?.at(-1)?.through ?? 0

      const content = contentView(
        h,
        thread,
        { workers, links },
        workDisplay,
        pending,
        retry,
        reply,
        pages,
      )

      const request = markRead ? viewedThreadRead(thread, summary) : undefined

      const messages = PromptFolds(h, {
        key: thread.id,
        view: () => (request ? content.onMount(AcknowledgeThreadRead(request)) : content),
      })

      const targets = threadTargets(h, thread.id, links, messages)
      const blocks = CodeWraps(h, { key: thread.id, view: () => targets })

      return h.section
        .key(thread.id)
        .class('timeline')
        .attr('aria-label', label)
        .attr('tabindex', '0')
        .onMount(followSelection(thread, pages, retained, pending))
        .children(
          WorkViews(h, { key: thread.id, view: () => blocks }),
          RunFoldPause(h, { key: `fold-pause-${thread.id}`, props: { through } }),
        )
    },
  })
}
