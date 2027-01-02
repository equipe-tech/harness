import type { BoardTarget } from '@harness/contracts/board-view'
import { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId, RoomPostId } from '@harness/contracts/room'
import type { RoomAction, RoomBudget, RoomPost } from '@harness/contracts/room'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Clock, Deferred, Duration, Effect, Layer, Stream, SubscriptionRef } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { asking, target } from './App.room-questions.fixture.ts'
import { App } from './App.ts'
import { openPage, roomId } from './room-posts.fixture.ts'
import { applyTheme, defaultPreferences } from './settings/preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import {
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { boardTask, openedBoard, parserTask } from './workspace/board-page.fixture.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { BoardWatch } from './workspace/services/BoardWatch.ts'
import type { WatchedBoard } from './workspace/services/BoardWatch.ts'
import { RoomWatch } from './workspace/services/RoomWatch.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const options = document.body.dataset

const member = threadDetail({
  id: ThreadId.make('search'),
  title: 'Search',
  group: { id: 'group', name: 'Checkout', icon: 'bolt' },
  project: '/project',
  projectName: 'Project',
  status: 'Running',
  provider: 'Codex',
  lastActivityAt: null,
})

const waiting = asking('Fix login', 1)

const other = {
  ...member,
  id: ThreadId.make('Billing'),
  title: 'Billing',
  group: { id: 'other', name: 'Other' },
}

const mixed: ReadonlyArray<ThreadDetail['status']> = ['Idle', 'Failed', 'Idle']

const members = Array.from(
  { length: Number(options['members'] ?? 2) - 2 },
  (_, index): ThreadDetail => ({
    ...member,
    title: `Check ${index}`,
    id: ThreadId.make(`task-${index}`),
    ...(options['mixed'] === undefined
      ? { status: index < 4 ? 'Running' : 'Done' }
      : { status: mixed[index] ?? 'Done', unseenFailure: false }),
  }),
)

const search: ThreadDetail =
  options['listening'] === undefined
    ? member
    : {
        ...member,
        waitingFor: ['Room: Checkout'],
        listening: true,
        lastActivityAt: Date.now() - 180_000,
      }

const threads = [search, waiting, ...members, other]
const boardRoom = RoomId.make('board')

const team = {
  ...target,
  board: {
    room: boardRoom,
    member: waiting.id,
    attention: [{ thread: member.id, reason: 'Stopped' as const }, { reason: 'Reviewer' as const }],
  },
}

const rooms = [
  options['board'] === undefined ? target : team,
  { project: target.project, group: 'other' },
]

const channels = Effect.runSync(SubscriptionRef.make<Workspace>({ preview: false, threads, rooms }))

const boardPage = Effect.runSync(
  SubscriptionRef.make({ shown: 'Opened', tasks: Number(options['tasks'] ?? 1) }),
)

const boardFrame = (
  { task }: BoardTarget,
  { shown, tasks }: { readonly shown: string; readonly tasks: number },
): WatchedBoard => {
  if (shown === 'Off') {
    return { _tag: 'Off' }
  }

  const open = Array.from({ length: tasks }, (_, index) => {
    const title = index === 0 ? 'Port the parser' : `Task ${index}`
    const id = index === 0 ? parserTask : boardTask(`task:${index}`).id

    return boardTask(title, { _tag: 'Claimed', member: waiting.id }, { id })
  })

  const row = open.find(({ id }) => id === task)

  return openedBoard({
    room: boardRoom,
    open,
    ...(row && { detail: { ...row, expected: 'Empty rows import', needs: [] } }),
  })
}

const watchBoard = (board: BoardTarget) => {
  options['reader'] = board.member

  options['watches'] = String(Number(options['watches'] ?? 0) + 1)

  return SubscriptionRef.changes(boardPage).pipe(
    Stream.filter(({ shown }) => shown !== 'Held'),
    Stream.map((page) => boardFrame(board, page)),
    Stream.takeUntil(({ _tag }) => _tag === 'Off'),
  )
}

const total = Number(options['posts'] ?? 50)

const postAt = (index: number): RoomPost => ({
  id: RoomPostId.make(String(index + 1)),
  sequence: index + 1,
  at: Date.UTC(2026, 11, 30, 14, index),
  author: { _tag: 'Thread', thread: index % 2 ? member.id : waiting.id },
  mentions: [],
  text:
    index % 2
      ? 'The retry lives in payment-queue.ts, not in the worker. It runs twice when the lease expires.'
      : 'I will take the lease. Leave the retry to me.',
})

const posts = Array.from({ length: total }, (_, index) => postAt(index))

const requests = workspaceRequests(
  'GetNewChat',
  'GetProviderUsage',
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'ListSkills',
  'MarkThreadRead',
  'GetThreadSession',
  'ChangeRoom',
  'EditThreadGroup',
  'PostToRoom',
  'ReadRoomPosts',
)

const watches = workspaceWatches(
  workspaceProtocol(SubscriptionRef.changes(channels), (id) =>
    Stream.fromIterable(threads.filter((thread) => thread.id === id)).pipe(
      Stream.concat(Stream.never),
    ),
  ),
  { token: () => undefined, lock: () => undefined },
)

const container = document.createElement('div')

container.id = 'app'

document.body.append(container)

Effect.gen(function* () {
  const interactive: RoomBudget = { preset: 'interactive', limit: 32, used: 12 }

  const page: Extract<WatchedRoom, { _tag: 'Opened' }> = {
    ...openPage({ room: roomId, posts, total, hasOlder: false }),
    settings: { collaboration: true, budget: interactive },
  }

  const room = yield* SubscriptionRef.make<WatchedRoom>(page)
  const reply = yield* Deferred.make<void>()
  const older = yield* Deferred.make<void>()
  let current = page
  let refusal = options['refusal']

  const publishBudget = (budget: RoomBudget) => {
    current = { ...current, settings: { ...current.settings, budget } }

    return SubscriptionRef.set(room, current)
  }

  const setBudget = ({ room: id, budget }: Extract<RoomAction, { _tag: 'SetBudget' }>) =>
    Effect.gen(function* () {
      const watched = yield* SubscriptionRef.get(room)

      if (watched._tag !== 'Opened' || watched.room !== id) {
        return yield* new RoomError({ reason: 'Changed' })
      }

      const now = yield* Clock.currentTimeMillis

      yield* publishBudget(
        budget.preset === 'interactive'
          ? { ...interactive, used: 0 }
          : {
              preset: 'autonomous',
              used: 0,
              limit: 512,
              deadline: now + Duration.toMillis(Duration.hours(budget.hours)),
            },
      )
    })

  const confirm = (sequence: number | undefined) =>
    Effect.gen(function* () {
      document.dispatchEvent(new CustomEvent('confirmed', { detail: sequence }))

      if (!refusal) {
        return
      }

      const failure = refusal

      refusal = undefined

      yield* Deferred.await(reply)

      if (failure === 'Unavailable') {
        return yield* unavailable()
      }

      current = openPage({
        room: roomId,
        posts: [...posts, postAt(total)],
        total: total + 1,
        hasOlder: false,
      })

      yield* SubscriptionRef.set(room, current)

      return yield* Effect.fail(new RoomError({ reason: 'Changed' }))
    })

  const http = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetNewChat: unavailable,
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetThreadAlertPreviews: ({ keys }) =>
          Effect.succeed(keys.map((key) => ({ ...key, text: 'Which engines for Fix login?' }))),
        GetThreadRules: () =>
          Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
        ListSkills: () => Effect.succeed([]),
        MarkThreadRead: () => Effect.void,
        GetThreadSession: () => Effect.succeed(waiting),
        PostToRoom: unavailable,
        ReadRoomPosts: ({ before, limit }) => {
          if (before === undefined) {
            return Effect.succeed(current)
          }

          options['before'] = String(before)

          const start = Math.max(0, before - 1 - limit)

          return Effect.as(Deferred.await(older), {
            room: current.room,
            total: current.total,
            hasOlder: start > 0,
            posts: Array.from({ length: before - 1 - start }, (_, index) => postAt(start + index)),
          })
        },
        EditThreadGroup: ({ project, deletesRooms }) =>
          confirm(deletesRooms?.[0].sequence).pipe(Effect.as({ project, groups: [] })),
        ChangeRoom: ({ action }) =>
          action._tag === 'TurnOn'
            ? SubscriptionRef.set(room, page)
            : action._tag === 'SetBudget'
              ? setBudget(action)
              : action._tag === 'SetLimit'
                ? Effect.void
                : confirm(action.sequence).pipe(
                    Effect.andThen(SubscriptionRef.set(room, { _tag: 'Off' })),
                  ),
      }),
    ),
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        http,
        watches,
        Layer.succeed(RoomWatch, () => SubscriptionRef.changes(room)),
        Layer.succeed(BoardWatch, watchBoard),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  const initialPreferences: Preferences = {
    ...defaultPreferences,
    theme: options['light'] === undefined ? 'Dark' : 'Light',
  }

  applyTheme(document.documentElement, initialPreferences)

  const root = yield* BrowserHost.mountEffect(
    app,
    {
      selected:
        options['waiting'] !== undefined
          ? waiting.id
          : options['outside'] === undefined
            ? member.id
            : other.id,
      initialPreferences,
    },
    container,
  )

  document.addEventListener('board-page', ({ detail }: CustomEventInit<object>) =>
    Effect.runSync(SubscriptionRef.update(boardPage, (page) => ({ ...page, ...detail }))),
  )

  document.addEventListener('board-reader', ({ detail }: CustomEventInit<string | null>) => {
    Effect.runSync(
      SubscriptionRef.update(channels, (workspace) => ({
        ...workspace,
        rooms: [
          detail ? { ...target, board: { ...team.board, member: ThreadId.make(detail) } } : target,
        ],
      })),
    )
  })

  document.addEventListener('show-question', () =>
    root.send(AppMessage.OpenedRoomQuestion({ thread: waiting.id, sequence: 4 })),
  )

  document.addEventListener('remove-billing', () =>
    root.send(AppMessage.PickedRowGroup({ id: other.id, action: 'Remove' })),
  )

  document.addEventListener('refuse', () => Effect.runSync(Deferred.succeed(reply, undefined)))

  document.addEventListener('pause-count', () =>
    Effect.runSync(publishBudget({ ...interactive, used: 32 })),
  )

  document.addEventListener('pause-deadline', () =>
    Effect.runSync(publishBudget({ preset: 'autonomous', used: 6, limit: 512, deadline: 1 })),
  )

  document.addEventListener('reset-count', () =>
    Effect.runSync(publishBudget({ ...interactive, used: 0 })),
  )

  document.addEventListener('stop-collaboration', () => {
    Effect.runSync(SubscriptionRef.set(room, { ...page, settings: { collaboration: false } }))
  })

  document.addEventListener('change-room', () => {
    Effect.runSync(
      SubscriptionRef.update(room, (current): WatchedRoom =>
        current._tag === 'Off' ? page : { _tag: 'Off' },
      ),
    )
  })

  document.addEventListener('reconnecting', () =>
    Effect.runSync(SubscriptionRef.set(room, { ...current, reconnecting: true })),
  )

  const refresh = (first: number, total: number, replace = false) => {
    const posts = Array.from({ length: total - first + 1 }, (_, index) => {
      const post = postAt(first - 1 + index)

      return replace
        ? { ...post, text: 'Fresh ' + post.sequence, id: RoomPostId.make('new-' + post.id) }
        : post
    })

    current = openPage({
      room: replace ? RoomId.make('replacement') : roomId,
      posts,
      total,
      hasOlder: first > 1,
    })

    Effect.runSync(SubscriptionRef.set(room, { ...current, generation: 1 }))
  }

  document.addEventListener('drop-prefix', () => refresh(21, 110))

  document.addEventListener('gap', () => refresh(151, 200))

  document.addEventListener('replace', () => refresh(1, 100, true))

  document.addEventListener('load-history', () =>
    Effect.runSync(Deferred.succeed(older, undefined)),
  )

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
