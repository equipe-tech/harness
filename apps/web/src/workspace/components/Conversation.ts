import { ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import type { ThreadDetail, ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Function, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { commandOutcome } from '../background-commands.ts'
import { conversationPages, pageEntries, visibleStep } from '../conversation-pages.ts'
import type { ConversationEntry } from '../conversation-pages.ts'
import { limitPause, quotaPaused } from '../quota-pause.ts'
import { followReadingPlace } from '../reading-place.ts'
import { retryWait, runActivity } from '../run-activity.ts'
import { recordedStop, runStopText, unrecordedStopText } from '../run-stop.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { cancelTimelineGlide } from '../timeline-glide.ts'
import { turnScrollTop } from '../timeline-scroll.ts'
import { continuationText, latestTurn } from '../turns.ts'
import { pendingBubble } from '../workspace-notice.ts'
import { zenTailNotice } from '../zen-timeline.ts'
import { answerCard } from './AnswerCard.ts'
import { CodeWraps } from './CodeBlock.ts'
import { CopyButton } from './CopyButton.ts'
import { HistoryWindow, renderedTurnsEvent, revealTurnEvent } from './HistoryWindow.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { messageTime } from './MessageTime.ts'
import { ModelContinued } from './ModelContinued.ts'
import { runFoldRow, RunFolds, RunFoldStates, shownFolds } from './RunFold.ts'
import { runStopView, unrecordedStopView } from './RunStop.ts'
import type { StopRetry } from './RunStop.ts'
import { usageSummary } from './UsageMeter.ts'
import { PromptFolds, userMessage } from './UserMessage.ts'
import { WorkBlock, WorkViews } from './WorkBlock.ts'
import { WorkingLine } from './WorkingLine.ts'

const AcknowledgeThreadRead = Mount.make(
  'AcknowledgeThreadRead',
  { args: { id: ThreadId, sequence: Schema.Natural } },
  (_node, _initial, changes) =>
    WorkspaceClient.use((client) =>
      Stream.runForEach(changes, (request) =>
        client.MarkThreadRead(request).pipe(
          Effect.mapError(workspaceFailure),
          Effect.retry({
            times: 2,
            schedule: Schedule.spaced('400 millis'),
            while: ({ reason }) => reason === 'Unavailable',
          }),
          Effect.ignore,
        ),
      ),
    ).pipe(Effect.as(Component.noop)),
)

export const turnAnchor = (timeline: HTMLElement, turn: HTMLElement) =>
  turnScrollTop({
    scrollTop: timeline.scrollTop,
    timelineTop: timeline.getBoundingClientRect().top,
    turnTop: turn.getBoundingClientRect().top,
    scrollMargin: getComputedStyle(turn).scrollMarginBlockStart,
  })

export const turnScrollTarget = (timeline: HTMLElement, sequence: number) => {
  const turn =
    'querySelector' in timeline
      ? timeline.querySelector<HTMLElement>(`[data-turn="${sequence}"]`)
      : null

  return turn === null ? undefined : turnAnchor(timeline, turn)
}

const scrollToTurn = (timeline: HTMLElement, sequence: number, behavior: ScrollBehavior) => {
  const top = turnScrollTarget(timeline, sequence)

  if (top === undefined) {
    return false
  }

  timeline.scrollTo({ top, behavior })

  return true
}

export const FollowLatestTurn = Mount.make(
  'FollowLatestTurn',
  { args: { turn: Schema.Natural, folds: Schema.optionalKey(RunFoldStates) } },
  (timeline: HTMLElement, _initial, changes) =>
    followReadingPlace(
      timeline,
      changes,
      { reveal: revealTurnEvent, rendered: renderedTurnsEvent },
      (turn) => {
        cancelTimelineGlide(timeline)

        if (!scrollToTurn(timeline, turn, 'instant')) {
          timeline.scrollTop = timeline.scrollHeight
        }
      },
    ).pipe(Effect.as(Component.noop)),
)

const isActive = ({ status }: ThreadDetail) => status === 'Running' || status === 'Waiting'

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

const replySlots = Function.memoize((timeline: ThreadDetail['timeline']) => {
  const saved = new Map<number, number>()
  let next = 0

  for (const entry of timeline) {
    if (entry._tag === 'Message' && entry.role === 'Assistant') {
      saved.set(entry.sequence, next)
    }

    if (entry._tag === 'Work') {
      next = entry.steps.findLast((step) => step._tag === 'Retry')?.sequence ?? next
    } else if (entry._tag !== 'BackgroundFinished') {
      next = entry.sequence
    }
  }

  return { saved, next }
})

const assistantMessage = <M>(
  h: Html.H<M>,
  entry: Message,
  thread: ThreadId,
  sentAt: number | null,
  slot: number,
) =>
  h.div
    .key(String(entry.sequence))
    .class('message message-assistant')
    .attrs({ 'aria-label': entry.role, 'data-entry': String(entry.sequence) })
    .children(
      messageMarkdown(h, thread, String(entry.sequence), entry.text, slot),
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

const messageView = <M>(
  h: Html.H<M>,
  entry: Message,
  thread: ThreadDetail,
  workers: Workers,
  first: Message | undefined,
) => {
  const sentAt = entry === first ? null : entry.sentAt

  if (entry.role === 'Assistant') {
    const slot = replySlots(thread.timeline).saved.get(entry.sequence) ?? entry.sequence

    return h.lazy(assistantMessage<M>, entry, thread.id, sentAt, slot)
  }

  const mentionsWorker = entry.mentions?.some(({ target }) => target._tag === 'Worker')

  const sendsAt = entry.queued ? (thread.quotaResume?.schedule?.resetsAt ?? null) : undefined

  return h.lazy(
    userMessage<M>,
    entry,
    thread.id,
    mentionsWorker ? workers : noWorkers,
    sentAt,
    sendsAt,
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

const entryView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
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
        isActive(thread),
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
      return h.p
        .key(String(entry.sequence))
        .class('background-finished')
        .attrs({
          role: 'note',
          'aria-label': 'Background command',
          'data-failed': entry.status === 'error' ? '' : undefined,
        })
        .children(icon(h, 'terminal'), `${entry.name} · ${commandOutcome(entry)}`)
    case 'RunContinued':
      return runContinueView(h, entry, thread.timeline)
    case 'Message':
      return messageView(h, entry, thread, workers, first)
  }
}

const entriesView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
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
        : entryView(h, thread, workers, entry, display, first, retry)

    if (entry === first && first.sentAt !== null) {
      return [messageTime(h, first.sentAt).key('started').class('timeline-time'), row]
    }

    return row
  })

const streamingView = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  thread.streaming &&
  messageMarkdown(h, thread.id, 'streaming', thread.streaming, replySlots(thread.timeline).next)
    .key('streaming')
    .class('message message-assistant')
    .attrs({ 'aria-label': 'Assistant', 'aria-busy': 'true' })

const workingView = <M>(h: Html.H<M>, thread: ThreadDetail, display: WorkDisplay) =>
  thread.status === 'Running' &&
  WorkingLine(h, {
    key: `working-${thread.id}`,
    props: {
      activity: runActivity(thread),
      retryAt: retryWait(thread),
      startedAt: thread.runStartedAt,
      ...(display !== 'Zen' && thread.runUsage && { runUsage: thread.runUsage }),
    },
  })

const emptyThread = ({ timeline, streaming, status }: ThreadDetail) =>
  timeline.length === 0 && !streaming && status !== 'Running'

type Pages = ReturnType<typeof conversationPages>

const pageList = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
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
      .children(entriesView(h, thread, workers, rows, first, display, retry))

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

type Pending = { readonly text: string }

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
) => [
  display === 'Zen'
    ? notice !== undefined && h.p.key('run-notice').class('workspace-notice').children(notice)
    : streamingView(h, thread),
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
  workers: Workers,
  display: WorkDisplay,
  pending: Pending | undefined,
  retry: StopRetry<M> | undefined,
  { first, history, latest, sequence }: Pages,
) => {
  const content = h.div.class('timeline-content')
  const notice = display === 'Zen' ? zenTailNotice(thread) : undefined
  const stopped = unrecordedStopText(thread)

  if (pending === undefined && (notice ?? stopped) === undefined && emptyThread(thread)) {
    return content.children(h.p.class('workspace-notice').children('No messages in this thread.'))
  }

  const tail = [
    ...tailView(h, thread, display, notice, stopped, retry),
    pending !== undefined && pendingBubble(h, pending.text),
  ]

  return content.children(
    h.span
      .key('failure-announcement')
      .class('visually-hidden')
      .attr('aria-live', 'assertive')
      .children(failureAnnouncement(thread, stopped)),
    pageList(h, thread, workers, display, history, first, 'History', retry),
    sequence === undefined
      ? tail
      : h.div
          .key(`turn-${sequence}`)
          .class('turn turn-latest')
          .attr('data-turn', String(sequence))
          .children(pageList(h, thread, workers, display, latest, first, 'Latest', retry), tail),
  )
}

export const conversation = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  markRead: boolean,
  workers: Workers,
  workDisplay: WorkDisplay,
  label = 'Conversation timeline',
  pending?: Pending,
  retry?: StopRetry<M>,
) =>
  RunFolds(h, {
    key: thread.id,
    view: ({ folds: { choices } }) => {
      const pages = conversationPages(thread, workDisplay, choices)
      const content = contentView(h, thread, workers, workDisplay, pending, retry, pages)

      const messages = PromptFolds(h, {
        key: thread.id,
        view: () =>
          markRead && thread.sequence > 0 && thread.status !== 'Running'
            ? content.onMount(AcknowledgeThreadRead({ id: thread.id, sequence: thread.sequence }))
            : content,
      })

      const blocks = CodeWraps(h, { key: thread.id, view: () => messages })

      return h.section
        .key(thread.id)
        .class('timeline')
        .attr('aria-label', label)
        .attr('tabindex', '0')
        .onMount(FollowLatestTurn({ turn: latestTurn(thread.timeline), ...shownFolds(pages) }))
        .children(WorkViews(h, { key: thread.id, view: () => blocks }))
    },
  })
