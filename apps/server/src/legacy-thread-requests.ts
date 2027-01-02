import { agentInputLabel, roomPostLine } from '@harness/agent-loop/event-text'
import { quotedText } from '@harness/contracts/quoted-text'
import { requestFailureText } from '@harness/contracts/request-failure'
import { sideChatsHeader } from '@harness/contracts/side-chat'
import { compactionsHeader } from '@harness/contracts/thread-compaction'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import {
  roomPostsHeader,
  threadNoticesHeader,
  threadRequestsHeader,
} from '@harness/contracts/workspace-rpc'
import type {
  ThreadDetail,
  ThreadFrame,
  ThreadOutput,
  TimelineEntry,
} from '@harness/contracts/workspace-rpc'

const requestEvents = new Set<ThreadEvent['_tag']>([
  'ThreadRequested',
  'ThreadRequestProgress',
  'ThreadNotificationSkipped',
  'ThreadRequestClosed',
])

const noticeEvents = new Set<ThreadEvent['_tag']>(['ThreadNoticeQueued', 'ThreadNoticeRead'])

const sideChatEvents = new Set<ThreadEvent['_tag']>(['ParentObserved', 'InheritedHistoryCompacted'])

const compactionNotes: Record<Extract<TimelineEntry, { _tag: 'Compaction' }>['status'], string> = {
  Queued: 'Context compaction starts when this run ends.',
  Compacted: 'Context compacted.',
  NothingToCompact: 'Nothing to compact yet.',
  Stopped: 'Context compaction stopped.',
  Failed: 'Context compaction failed.',
}

const withoutCompaction = (entry: TimelineEntry): TimelineEntry =>
  entry._tag === 'Compaction'
    ? {
        _tag: 'Message',
        sequence: entry.sequence,
        role: 'Assistant',
        text: compactionNotes[entry.status],
        sentAt: null,
      }
    : entry

const withoutNotice = (entry: TimelineEntry): TimelineEntry => {
  if (entry._tag !== 'ThreadNotice') {
    return entry
  }

  const { sequence, source, text, queued, sentAt } = entry

  return {
    _tag: 'Message',
    sequence,
    role: 'Assistant',
    text: `Notice from thread ${JSON.stringify(source)}, not user input${queued ? ', queued' : ''}:\n\n\`\`\`text\n${quotedText(text)}\n\`\`\``,
    sentAt,
  }
}

const withoutRoomPosts = (entry: TimelineEntry): TimelineEntry => {
  if (entry._tag !== 'RoomPosts') {
    return entry
  }

  const { sequence, posts, older } = entry
  const count = posts.length === 1 ? '1 post' : `${posts.length} posts`
  const skipped = older === 1 ? '1 older post is' : `${older} older posts are`

  return {
    _tag: 'Message',
    sequence,
    role: 'Assistant',
    text: [
      `Read ${count} in the room`,
      ...(older > 0 ? [`${skipped} not shown here.`] : []),
      '',
      '```text',
      ...posts.map(roomPostLine),
      '```',
    ].join('\n'),
    sentAt: posts.at(-1)?.postedAt ?? null,
  }
}

const legacyEntry = (entry: TimelineEntry): TimelineEntry => {
  if (entry._tag === 'ThreadRequest') {
    const { sequence, request, target, text, sentAt, status, reason, waitingFor } = entry
    const thread = JSON.stringify(target)
    const id = JSON.stringify(request)
    const waits = waitingFor === undefined ? '' : `, waiting for ${waitingFor.join(', ')}`
    const state = status.replace('_', ' ') + waits
    const outcome = reason === undefined ? state : `${state} - ${requestFailureText(reason)}`

    return {
      _tag: 'Message',
      sequence,
      role: 'Assistant',
      text: `Request to thread ${thread} (request ${id}), ${outcome}:\n\n${text}`,
      sentAt,
    }
  }

  if (entry._tag !== 'Message' || entry.role !== 'Agent') {
    return entry
  }

  const { sequence, origin, text, queued, sentAt } = entry
  const label = origin ? agentInputLabel(origin) : 'Agent message, not user input'

  return {
    _tag: 'Message',
    sequence,
    role: 'Assistant',
    text: `${label}${queued ? ', queued' : ''}:\n\n${text}`,
    final: true,
    sentAt,
  }
}

type Translation = {
  readonly detail: (thread: ThreadDetail) => ThreadDetail
  readonly frame: (frame: ThreadFrame) => ThreadFrame
  readonly shows: (output: ThreadOutput) => boolean
}

const translateDetail = (
  translate: (entry: TimelineEntry) => TimelineEntry,
  thread: ThreadDetail,
): ThreadDetail => ({ ...thread, timeline: thread.timeline.map(translate) })

const translateFrame = (
  translate: (entry: TimelineEntry) => TimelineEntry,
  frame: ThreadFrame,
): ThreadFrame => {
  switch (frame._tag) {
    case 'Detail':
      return { ...frame, thread: translateDetail(translate, frame.thread) }
    case 'Patch':
      return {
        ...frame,
        timeline: frame.timeline.map((edit) =>
          edit._tag === 'Entries' ? { ...edit, insert: edit.insert.map(translate) } : edit,
        ),
      }
    default:
      return frame
  }
}

const translation = (
  translate: (entry: TimelineEntry) => TimelineEntry,
  hidden: (event: ThreadEvent) => boolean,
): Translation => ({
  detail: (thread) => translateDetail(translate, thread),
  frame: (frame) => translateFrame(translate, frame),
  shows: (output) => output._tag !== 'EventAppended' || !hidden(output.event),
})

const beforeRequests = translation(
  legacyEntry,
  (event) =>
    requestEvents.has(event._tag) || (event._tag === 'InputQueued' && event.origin !== undefined),
)

const beforeNotices = translation(withoutNotice, ({ _tag }) => noticeEvents.has(_tag))

const beforeRoomPosts = translation(withoutRoomPosts, ({ _tag }) => _tag === 'RoomPostsRead')

const beforeSideChats: Translation = {
  detail: (thread) => thread,
  frame: (frame) => frame,
  shows: (output) => output._tag !== 'EventAppended' || !sideChatEvents.has(output.event._tag),
}

const beforeCompactions = translation(
  withoutCompaction,
  (event) =>
    event._tag === 'CompactionRequested' ||
    event._tag === 'CompactionEnded' ||
    (event._tag === 'HistoryCompacted' && event.reason === 'Requested'),
)

const both = (first: Translation, second: Translation): Translation => ({
  detail: (thread) => second.detail(first.detail(thread)),
  frame: (frame) => second.frame(first.frame(frame)),
  shows: (output) => first.shows(output) && second.shows(output),
})

const translations = [
  [threadNoticesHeader, beforeNotices],
  [threadRequestsHeader, beforeRequests],
  [sideChatsHeader, beforeSideChats],
  [roomPostsHeader, beforeRoomPosts],
  [compactionsHeader, beforeCompactions],
] as const

export const olderClient = (
  headers: Readonly<Record<string, string | undefined>>,
): Translation | undefined =>
  translations
    .flatMap(([header, translate]) => (headers[header] === '1' ? [] : [translate]))
    .reduce<Translation | undefined>(
      (older, next) => (older === undefined ? next : both(older, next)),
      undefined,
    )
