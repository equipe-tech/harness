import { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId, roomLimits, RoomPostId } from '@harness/contracts/room'
import type {
  ReadRoomPosts,
  RoomDelivery,
  RoomFrame,
  RoomPost,
  RoomSummary,
} from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'

import { Rooms } from './rooms.ts'

const quotes = { project: 'serra-corretora', group: 'quotes' }
const courts = { project: 'vetor-jurimetria', group: 'courts' }

const groups = [
  {
    ...quotes,
    name: 'Quote drafts',
    members: ['dossier-progress', 'plan-selection', 'emission-copy'],
  },
  { ...courts, name: 'Court search', members: ['court-numbers', 'court-index', 'party-names'] },
]

export const previewRoomSummaries = [quotes, courts]

export const previewRoomMember = (thread: ThreadSummary): ThreadSummary => {
  const found = groups.find(
    ({ project, members }) => project === thread.project && members.includes(thread.id),
  )

  return found
    ? {
        ...thread,
        group: { id: found.group, name: found.name },
        ...(thread.status === 'Waiting' && { alert: { kind: 'Waiting', sequence: 1, count: 1 } }),
      }
    : thread
}

type Entry = Omit<RoomPost, 'id' | 'sequence' | 'at'>

const finding = (author: string, text: string, ...mentions: Array<string>): Entry => ({
  author: { _tag: 'Thread', thread: ThreadId.make(author) },
  text,
  mentions: mentions.map((id) => ThreadId.make(id)),
})

const addressed = (name: string, request: string, result: Omit<RoomDelivery, 'thread'>): Entry => {
  const thread = ThreadId.make(name)
  const label = '@' + name

  return {
    author: { _tag: 'User' },
    text: label + ' ' + request,
    marks: [{ start: 0, end: label.length, target: { _tag: 'Thread', thread } }],
    mentions: [thread],
    deliveries: [{ ...result, thread }],
  }
}

const audit = (request: string, reason: NonNullable<RoomDelivery['reason']>) =>
  addressed('emission-copy', request, { state: 'Failed', reason })

const quotePosts = [
  finding(
    'dossier-progress',
    'The draft keeps the saved plan but drops the city on reopen.',
    'plan-selection',
  ),
  addressed('dossier-progress', 'Check the saved fields before changing the form.', {
    state: 'Sent',
  }),
  addressed('plan-selection', 'Compare plans for two cities.', { state: 'Question' }),
  addressed('invoice-backfill', 'Check how many invoices omit the city.', { state: 'Left' }),
  finding('emission-copy', 'The summary and the PDF both use the city from the plan.'),
  audit('Review the renewal flow first.', 'Stopped'),
  audit('List every affected invoice.', 'Withdrawn'),
  audit('Check the changes to the PDF template.', 'Checkout'),
  audit('Review the wording for missing fields.', 'Settings'),
  audit('Run the draft export tests.', 'Unavailable'),
  addressed('dossier-progress', 'Keep the old draft format readable.', { state: 'Sending' }),
]

const courtPosts: ReadonlyArray<Entry> = [
  finding(
    'party-names',
    'The index folds accents but preserves the original spelling for display.',
  ),
  {
    author: { _tag: 'User' },
    text: 'Keep the existing case numbers in the search results.',
    mentions: [],
  },
  finding(
    'court-index',
    'The court filter needs the four-digit origin code, including leading zeros.',
    'court-numbers',
  ),
]

const log = (target: RoomSummary, entries: ReadonlyArray<Entry>, now: number) => ({
  ...target,
  posts: entries.map((entry, index): RoomPost => ({
    ...entry,
    id: RoomPostId.make(target.group + '-' + (index + 1)),
    sequence: index + 1,
    at: now - (entries.length - index) * 60_000,
  })),
})

export const previewRooms = (now: number) => {
  const logs = [log(quotes, quotePosts, now), log(courts, courtPosts, now)]

  const page = ({ project, group, before, limit }: ReadRoomPosts) => {
    const room = logs.find((room) => room.project === project && room.group === group)

    if (!room) {
      return undefined
    }

    const total = room.posts.length
    const end = before === undefined ? total : Math.min(total, Math.max(0, before - 1))
    const start = Math.max(0, end - limit)

    return {
      room: RoomId.make(group),
      total,
      posts: room.posts.slice(start, end),
      hasOlder: start > 0,
    }
  }

  const watch = (target: RoomSummary) => {
    const latest = page({ ...target, limit: roomLimits.page })

    const frame: RoomFrame = latest
      ? {
          _tag: 'Opened',
          ...latest,
          settings: { collaboration: true, budget: { preset: 'interactive', limit: 32, used: 6 } },
        }
      : { _tag: 'Off' }

    return Stream.make(frame).pipe(Stream.concat(Stream.never))
  }

  return Layer.effect(
    Rooms,
    Effect.map(Rooms, (readOnly) => ({
      ...readOnly,
      summaries: previewRoomSummaries,
      watch,
      read: (request) => {
        const found = page(request)

        return found ? Effect.succeed(found) : Effect.fail(new RoomError({ reason: 'Off' }))
      },
    })),
  ).pipe(Layer.provide(Rooms.readOnly))
}
