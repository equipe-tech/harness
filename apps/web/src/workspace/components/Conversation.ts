import { ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import { MentionTarget } from '@harness/contracts/mention'
import type { ThreadDetail, ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

import { fileName } from '../file-mentions.ts'
import { isGitHubUrl } from '../github-links.ts'
import type { messageLinkParts } from '../message-links.ts'
import { retryWait, runActivity } from '../run-activity.ts'
import { runStopText } from '../run-stop.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { turnScrollTop } from '../timeline-scroll.ts'
import { isMessage, isUserMessage, latestTurn, turnsOf } from '../turns.ts'
import { userMessageParts } from '../user-message-parts.ts'
import { answerCard } from './AnswerCard.ts'
import { CopyButton } from './CopyButton.ts'
import { externalLink } from './ExternalLink.ts'
import { GitHubLink } from './GitHubLink.ts'
import { mentionChip } from './MentionChip.ts'
import type { mentionParts } from './MentionChip.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { SentImageMention, SentImages } from './SentImages.ts'
import { workBlock } from './WorkBlock.ts'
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

export const scrollToTurn = (timeline: HTMLElement, sequence: number, behavior: ScrollBehavior) => {
  const turn =
    'querySelector' in timeline
      ? timeline.querySelector<HTMLElement>(`[data-turn="${sequence}"]`)
      : null

  if (turn === null) {
    return false
  }

  const top = turnScrollTop({
    scrollTop: timeline.scrollTop,
    timelineTop: timeline.getBoundingClientRect().top,
    turnTop: turn.getBoundingClientRect().top,
    scrollMargin: getComputedStyle(turn).scrollMarginBlockStart,
  })

  timeline.scrollTo({ top, behavior })

  return true
}

export const jumpBehavior = (): ScrollBehavior =>
  matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'

export const FollowLatestTurn = Mount.make(
  'FollowLatestTurn',
  { args: { turn: Schema.Natural } },
  (timeline: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, ({ turn }) =>
      Effect.sync(() => {
        if (!scrollToTurn(timeline, turn, 'instant')) {
          timeline.scrollTop = timeline.scrollHeight
        }
      }),
    ).pipe(Effect.as(Component.noop)),
)

const isActive = ({ status }: ThreadDetail) => status === 'Running' || status === 'Waiting'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

type Message = Extract<TimelineEntry, { _tag: 'Message' }>

const answeredInPlace = (step: Work['steps'][number]) =>
  step._tag === 'Tool' &&
  step.kind === 'Question' &&
  (step.status === 'Waiting' || step.status === 'Completed')

const workView = <M>(h: Html.H<M>, thread: ThreadDetail, work: Work) => {
  const worker = thread.coordinator !== undefined
  const steps = worker ? work.steps : work.steps.filter((step) => !answeredInPlace(step))

  return steps.length > 0 && workBlock(h, thread.id, { ...work, steps }, isActive(thread), worker)
}

type Workers = ReadonlyArray<ThreadSummary>

const workerIcon = <M>(h: Html.H<M>, workers: Workers, id: ThreadId) => {
  const worker = workers.find((candidate) => candidate.id === id)

  return worker === undefined ? icon(h, 'delegate') : providerIcon(h, worker.provider)
}

const linkView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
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
        ? { thread: thread.id, label: part.url, source: { _tag: 'Url', url: part.url } }
        : {
            thread: thread.id,
            label: part.label,
            source: { _tag: 'Reference', reference: part.reference },
          },
  })
}

type MentionPart = Exclude<ReturnType<typeof mentionParts>[number], string>

const mentionView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
  entry: Message,
  part: MentionPart,
) =>
  MentionTarget.match(part.mention.target, {
    Image: ({ attachmentId }) =>
      SentImageMention(h, {
        key: `mention-${thread.id}-${entry.sequence}-${part.mention.start}`,
        props: { thread: thread.id, attachmentId, label: part.label },
      }),
    File: ({ path }) => mentionChip(h, icon(h, 'fileCode'), fileName(path), path),
    Worker: ({ thread: worker }) =>
      mentionChip(h, workerIcon(h, workers, worker), part.label.slice(1)),
    Skill: ({ name }) => mentionChip(h, icon(h, 'package'), name),
  })

const userText = <M>(h: Html.H<M>, thread: ThreadDetail, workers: Workers, entry: Message) =>
  Array.from(userMessageParts(entry.text, entry.mentions ?? []), (part, index) => {
    if (typeof part === 'string') {
      return part
    }

    return 'mention' in part
      ? mentionView(h, thread, workers, entry, part)
      : linkView(h, thread, `${thread.id}-${entry.sequence}-link-${index}`, part)
  })

const userMessage = <M>(h: Html.H<M>, thread: ThreadDetail, workers: Workers, entry: Message) => {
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
        key: `sent-images-${thread.id}-${entry.sequence}`,
        props: { thread: thread.id, attachments },
      }),
      (entry.text.trim().length > 0 || (entry.mentions ?? []).length > 0) && bubble,
    )
}

const assistantMessage = <M>(h: Html.H<M>, thread: ThreadDetail, entry: Message) =>
  h.div
    .key(String(entry.sequence))
    .class('message message-assistant')
    .attrs({ 'aria-label': entry.role })
    .children(
      messageMarkdown(h, thread.id, String(entry.sequence), entry.text),
      h.div.class('message-actions').children(
        CopyButton(h, {
          key: `copy-${thread.id}-${entry.sequence}`,
          props: { text: entry.text, label: 'Copy message' },
        }),
      ),
    )

const entryView = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  workers: Workers,
  entry: TimelineEntry,
) => {
  switch (entry._tag) {
    case 'Work':
      return workView(h, thread, entry)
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
    case 'RunContinued':
      return h.p.key(String(entry.sequence)).class('run-continue').children('Run continued.')
    case 'Message':
      return entry.role === 'Assistant'
        ? assistantMessage(h, thread, entry)
        : userMessage(h, thread, workers, entry)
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
  entries: ReadonlyArray<TimelineEntry>,
) => {
  const first = thread.timeline.find(isMessage)

  return entries.flatMap((entry) => [
    entry === first && first.sentAt !== null && startTime(h, first.sentAt),
    entryView(h, thread, workers, entry),
  ])
}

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
    },
  })

const turnsView = <M>(h: Html.H<M>, thread: ThreadDetail, workers: Workers) => {
  const { lead, turns } = turnsOf(thread.timeline)

  return [
    lead.length > 0 &&
      h.div
        .key('lead')
        .class('turn')
        .children(entriesView(h, thread, workers, lead)),
    ...turns.map((turn, index) => {
      const latest = index === turns.length - 1

      return h.div
        .key(`turn-${turn[0]?.sequence}`)
        .class(latest ? 'turn turn-latest' : 'turn')
        .attr('data-turn', String(turn[0]?.sequence))
        .children(
          entriesView(h, thread, workers, turn),
          latest && streamingView(h, thread),
          latest && workingView(h, thread),
        )
    }),
  ]
}

const isEmpty = ({ timeline, streaming, status }: ThreadDetail) =>
  timeline.length === 0 && !streaming && status !== 'Running'

const contentView = <M>(h: Html.H<M>, thread: ThreadDetail, workers: Workers) => {
  const content = h.div.class('timeline-content')

  if (isEmpty(thread)) {
    return content.children(h.p.class('workspace-notice').children('No messages in this thread.'))
  }

  const turns = turnsView(h, thread, workers)
  const untold = !thread.timeline.some(isUserMessage)

  return content.children(
    turns,
    untold && streamingView(h, thread),
    untold && workingView(h, thread),
  )
}

export const conversation = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  markRead: boolean,
  workers: Workers,
  label = 'Conversation timeline',
) => {
  const content = contentView(h, thread, workers)

  return h.section
    .key(thread.id)
    .class('timeline')
    .attr('aria-label', label)
    .onMount(FollowLatestTurn({ turn: latestTurn(thread.timeline) }))
    .children(
      markRead && thread.sequence > 0
        ? content.onMount(AcknowledgeThreadRead({ id: thread.id, sequence: thread.sequence }))
        : content,
    )
}
