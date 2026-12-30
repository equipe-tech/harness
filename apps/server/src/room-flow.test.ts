import { beforeAll, describe, expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { RoomFrame } from '@harness/contracts/room'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { ConfigProvider, Effect, Fiber, Option, Stream } from 'effect'

import { startQaServer } from '../../../dev/scripts/qa-server.ts'
import { ServerClient } from '../../cli/src/server-client.ts'
import { localServer } from './local-connection.ts'
import { qaPlatform } from './qa-workspace.fixture.ts'
import { tagged } from './scenario.test-utils.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

const author = ThreadId.make('member-1')
const working = ThreadId.make('member-2')
const recipient = ThreadId.make('member-3')
const post = RoomPostId.make('confirm')
const finding = 'The API returns 409.'

const events = (client: ServerClient['Service'], id: ThreadId) =>
  client.FollowThread({ id, after: 0, resume: false }).pipe(
    Stream.filter((frame) => frame._tag === 'EventAppended'),
    Stream.map(({ event }) => event),
  )

const answers = (history: ReadonlyArray<ThreadEvent>) =>
  history.flatMap((event) =>
    event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText' ? [event.item.text] : [],
  )

const delivered = (frame: RoomFrame) => {
  if (frame._tag === 'Delivered' && frame.post === post) {
    return frame.deliveries
  }

  if (frame._tag === 'Posted' || frame._tag === 'Opened') {
    return frame.posts.find(({ id }) => id === post)?.deliveries
  }
}

const command = (cmd: string) =>
  'exec ' +
  JSON.stringify({
    code: `text(await tools.exec_command({cmd:${JSON.stringify(cmd)},yield_time_ms:30000}))`,
  })

const scenario = Effect.gen(function* () {
  const client = yield* ServerClient
  const { authorization, url } = yield* localServer
  const { group, project } = yield* client.GetThread({ id: author })

  if (!group) {
    return yield* Effect.die('Missing QA group')
  }

  const target = { project, group: group.id }
  const enable = client.ChangeRoom({ ...target, action: { _tag: 'TurnOn' } })

  yield* enable

  yield* client.SubmitThreadInput({
    id: working,
    inputId: InputId.make('work'),
    text: ['script', command('mkfifo release'), command('cat release'), 'say Checked.'].join('\n'),
  })

  const started = yield* events(client, working).pipe(
    Stream.filter(
      (event) => event._tag === 'ToolCallStarted' && event.nested?.name === 'exec_command',
    ),
    Stream.take(2),
    Stream.runCollect,
  )

  const result = yield* Effect.forkChild(Stream.runCollect(events(client, working)))

  yield* client.SubmitThreadInput({
    id: author,
    inputId: InputId.make('publish'),
    text: [
      'script',
      'post_room ' + JSON.stringify({ text: finding, mention: [working] }),
      'say Posted.',
    ].join('\n'),
  })

  const wrote = yield* Stream.runCollect(events(client, author))
  const heard = yield* Fiber.join(result)

  const { room } = yield* client.ReadRoomPosts({ ...target, limit: 1 })

  const saved = yield* client.PostToRoom({
    room,
    ...target,
    post,
    text: '@Member-3 Confirm the return code.',
    mentions: [{ start: 0, end: 9, target: { _tag: 'Thread', thread: recipient } }],
  })

  const delivery = yield* workspaceStream(url, (live) =>
    live.WatchRoom(target, { headers: { authorization } }),
  ).pipe(
    Stream.map(delivered),
    Stream.filter((rows) => Boolean(rows?.some(({ state }) => state !== 'Sending'))),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

  const received = yield* Stream.runCollect(events(client, recipient))
  const read = client.ReadRoomPosts({ ...target, limit: 50 })
  const log = yield* read

  yield* client.ChangeRoom({ ...target, action: { _tag: 'TurnOff', room: log.room, sequence: 2 } })

  const closed = yield* Effect.flip(read)

  yield* enable

  return { started, wrote, heard, saved, delivery, received, log, closed, fresh: yield* read }
})

const exercise = async () => {
  const server = await startQaServer({ members: 3 })

  try {
    return await scenario.pipe(
      Effect.provide(ServerClient.layer),
      Effect.provide([
        qaPlatform,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { HARNESS_DATABASE: server.database } }),
        ),
      ]),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )
  } finally {
    await server.close()
  }
}

describe.skipIf(process.platform !== 'darwin')('room on the sandboxed QA server', () => {
  let observed: Awaited<ReturnType<typeof exercise>>

  beforeAll(async () => {
    observed = await exercise()
  }, 90_000)

  test('one agent posts during another run, a user starts a third, and closing erases the log', () => {
    const { started, wrote, heard, saved, delivery, received, log, closed, fresh } = observed

    expect(started).toHaveLength(2)
    expect(answers(wrote)).toEqual(['Posted.'])

    expect(tagged(heard, 'RoomPostsRead')).toMatchObject([
      { posts: [{ sequence: 1, text: finding, author, mentioned: true }] },
    ])

    expect(answers(heard)).toEqual([expect.stringContaining('Checked.\nRUN NOTE:')])
    expect(answers(heard)[0]).toContain('for you: "The API returns 409."')
    expect(saved.deliveries).toEqual([{ thread: recipient, state: 'Sending' }])
    expect(delivery).toEqual([{ thread: recipient, state: 'Sent' }])
    expect(tagged(received, 'InputAccepted')).toHaveLength(1)
    expect(tagged(received, 'RoomPostsRead')).toEqual([])

    expect(answers(received)).toEqual([
      expect.stringContaining('@Member-3 Confirm the return code.'),
    ])

    expect(log.posts).toMatchObject([
      { sequence: 1, author: { _tag: 'Thread', thread: author }, text: finding },
      { sequence: 2, author: { _tag: 'User' }, text: '@Member-3 Confirm the return code.' },
    ])

    expect(closed).toMatchObject({ reason: 'Off' })
    expect(fresh.room).not.toBe(log.room)
    expect(fresh).toMatchObject({ posts: [], total: 0, hasOlder: false })
  })
})
