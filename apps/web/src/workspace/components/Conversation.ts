import { ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import { MentionTarget } from '@harness/contracts/mention'
import type { ThreadDetail, ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { commandOutcome } from '../background-commands.ts'
import { conversationPages, visibleStep } from '../conversation-pages.ts'
import type { ConversationEntry } from '../conversation-pages.ts'
import { fileName } from '../file-mentions.ts'
import { isGitHubUrl } from '../github-links.ts'
import type { messageLinkParts } from '../message-links.ts'
import { retryWait, runActivity } from '../run-activity.ts'
import { runStopText } from '../run-stop.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { cancelTimelineGlide } from '../timeline-glide.ts'
import { turnScrollTop } from '../timeline-scroll.ts'
import { continuationText, latestTurn } from '../turns.ts'
import { userMessageParts } from '../user-message-parts.ts'
import { pendingBubble } from '../workspace-notice.ts'
import { zenTailNotice } from '../zen-timeline.ts'
import { answerCard } from './AnswerCard.ts'
import { CopyButton } from './CopyButton.ts'
import { externalLink } from './ExternalLink.ts'
import { GitHubLink } from './GitHubLink.ts'
import { HistoryWindow } from './HistoryWindow.ts'
import { mentionChip } from './MentionChip.ts'
import type { mentionParts } from './MentionChip.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { SentImageMention, SentImages } from './SentImages.ts'
import { usageSummary } from './UsageMeter.ts'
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
  { args: { turn: Schema.Natural } },
  (timeline: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, ({ turn }) =>
      Effect.sync(() => {
        cancelTimelineGlide(timeline)

        if (!scrollToTurn(timeline, turn, 'instant')) {
          timeline.scrollTop = timeline.scrollHeight
        }
      }),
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

const workerIcon = <M>(h: Html.H<M>, workers: Workers, id: ThreadId) => {
  const worker = workers.find((candidate) => candidate.id === id)

  return worker === undefined ? icon(h, 'delegate') : providerIcon(h, worker.provider)
}

const linkView = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  key: string,
  part: Exclude<ReturnType<typeof messageLinkParts>[number], string>,
) => {
  if (part._tag === 'Url' && !isGitHubUrl(part.url)) {
    return externalLink(h, part.url, part.url)
  }

  return GitHubLink(h, {
    key,
    props:
      part._tag === 'Url'
        ? { thread, label: part.url, source: { _tag: 'Url', url: part.url } }
        : {
            thread,
            label: part.label,
            source: { _tag: 'Reference', reference: part.reference },
          },
  })
}

type MentionPart = Exclude<ReturnType<typeof mentionParts>[number], string>

const mentionView = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  workers: Workers,
  entry: Message,
  part: MentionPart,
) =>
  MentionTarget.match(part.mention.target, {
    Image: ({ attachmentId }) =>
      SentImageMention(h, {
        key: `mention-${thread}-${entry.sequence}-${part.mention.start}`,
        props: { thread, attachmentId, label: part.label },
      }),
    File: ({ path }) => mentionChip(h, icon(h, 'fileCode'), fileName(path), path),
    Worker: ({ thread: worker }) =>
      mentionChip(h, workerIcon(h, workers, worker), part.label.slice(1)),
    Skill: ({ name }) => mentionChip(h, icon(h, 'package'), name),
  })

const userText = <M>(h: Html.H<M>, thread: ThreadId, workers: Workers, entry: Message) =>
  Array.from(userMessageParts(entry.text, entry.mentions ?? []), (part, index) => {
    if (typeof part === 'string') {
      return part
    }

    return 'mention' in part
      ? mentionView(h, thread, workers, entry, part)
      : linkView(h, thread, `${thread}-${entry.sequence}-link-${index}`, part)
  })

const userMessage = <M>(h: Html.H<M>, entry: Message, thread: ThreadId, workers: Workers) => {
  const bubble = h.p.class('message message-user').children(userText(h, thread, workers, entry))
  const attachments = entry.attachments ?? []

  if (attachments.length === 0) {
    return bubble.key(String(entry.sequence)).attrs({ 'aria-label': entry.role })
  }

  return h.div
    .key(String(entry.sequence))
    .class('message-sent')
    .attrs({ role: 'group', 'aria-label': entry.role })
    .children(
      SentImages(h, {
        key: `sent-images-${thread}-${entry.sequence}`,
        props: { thread, attachments },
      }),
      (entry.text.trim().length > 0 || (entry.mentions ?? []).length > 0) && bubble,
    )
}

const assistantMessage = <M>(h: Html.H<M>, entry: Message, thread: ThreadId) =>
  h.div
    .key(String(entry.sequence))
    .class('message message-assistant')
    .attrs({ 'aria-label': entry.role })
    .children(
      messageMarkdown(h, thread, String(entry.sequence), entry.text),
      h.div.class('message-actions').children(
        entry.runUsage && usageSummary(h, entry.runUsage),
        CopyButton(h, {
          key: `copy-${thread}-${entry.sequence}`,
          props: { text: entry.text, label: 'Copy message' },
        }),
      ),
    )

const noWorkers: Workers = []

const messageView = <M>(h: Html.H<M>, entry: Message, thread: ThreadId, workers: Workers) => {
  if (entry.role === 'Assistant') {
    return h.lazy(assistantMessage<M>, entry, thread)
  }

  const mentionsWorker = entry.mentions?.some(({ target }) => target._tag === 'Worker')

  return h.lazy(userMessage<M>, entry, thread, mentionsWorker ? workers : noWorkers)
}

const entryView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
  entry: ConversationEntry,
  display: WorkDisplay,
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
      return h.p
        .key(String(entry.sequence))
        .class('run-stop')
        .attr('data-cause', entry.cause)
        .children(runStopText(entry))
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
      return h.p.key(String(entry.sequence)).class('run-continue').children(continuationText(entry))
    case 'Message':
      return messageView(h, entry, thread.id, workers)
  }
}

const sentTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

const startTime = <M>(h: Html.H<M>, sentAt: number) =>
  h.time
    .key('started')
    .class('timeline-time')
    .attr('datetime', new Date(sentAt).toISOString())
    .children(sentTime.format(sentAt))

const entriesView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
  entries: ReadonlyArray<ConversationEntry>,
  first: Message | undefined,
  display: WorkDisplay,
) =>
  entries.flatMap((entry) => {
    const row = entryView(h, thread, workers, entry, display)

    if (entry === first && first.sentAt !== null) {
      return [startTime(h, first.sentAt), row]
    }

    return row
  })

const streamingView = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  thread.streaming &&
  messageMarkdown(h, thread.id, 'streaming', thread.streaming)
    .key('streaming')
    .class('message message-assistant')
    .attrs({ 'aria-label': 'Assistant', 'aria-busy': 'true' })

const workingView = <M>(h: Html.H<M>, thread: ThreadDetail) =>
  thread.status === 'Running' &&
  WorkingLine(h, {
    key: `working-${thread.id}`,
    props: {
      activity: runActivity(thread),
      retryAt: retryWait(thread),
      startedAt: thread.runStartedAt,
      ...(thread.runUsage && { runUsage: thread.runUsage }),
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
  { items, keys, candidates }: Pages['history'],
  first: Message | undefined,
  kind: 'History' | 'Latest',
) => {
  const pageView = ({ key, turn, continued, rows }: Pages['history']['items'][number]) =>
    h.div
      .key(`page-${key}`)
      .class('turn')
      .attrs({
        'data-turn': turn === undefined || continued ? undefined : String(turn),
        'data-continued': turn !== undefined && continued ? String(turn) : undefined,
      })
      .children(entriesView(h, thread, workers, rows, first, display))

  if (items.length <= 16) {
    return items.map(pageView)
  }

  return HistoryWindow(h, {
    key: `${kind}-${thread.id}`,
    props: { kind, count: items.length, keys, candidates },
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

const contentView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
  display: WorkDisplay,
  pending: Pending | undefined,
) => {
  const content = h.div.class('timeline-content')
  const { first, history, latest, sequence } = conversationPages(thread, display)
  const notice = display === 'Zen' ? zenTailNotice(thread) : undefined

  if (pending === undefined && notice === undefined && emptyThread(thread)) {
    return content.children(h.p.class('workspace-notice').children('No messages in this thread.'))
  }

  const tail = [
    display === 'Zen'
      ? notice !== undefined && h.p.key('run-notice').class('workspace-notice').children(notice)
      : [streamingView(h, thread), workingView(h, thread)],
    pending !== undefined && pendingBubble(h, pending.text),
  ].flat()

  return content.children(
    pageList(h, thread, workers, display, history, first, 'History'),
    sequence === undefined
      ? tail
      : h.div
          .key(`turn-${sequence}`)
          .class('turn turn-latest')
          .attr('data-turn', String(sequence))
          .children(pageList(h, thread, workers, display, latest, first, 'Latest'), tail),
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
) => {
  const content = contentView(h, thread, workers, workDisplay, pending)

  return h.section
    .key(thread.id)
    .class('timeline')
    .attr('aria-label', label)
    .attr('tabindex', '0')
    .onMount(FollowLatestTurn({ turn: latestTurn(thread.timeline) }))
    .children(
      WorkViews(h, {
        key: thread.id,
        view: () =>
          markRead && thread.sequence > 0
            ? content.onMount(AcknowledgeThreadRead({ id: thread.id, sequence: thread.sequence }))
            : content,
      }),
    )
}
