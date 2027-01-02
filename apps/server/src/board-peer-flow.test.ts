import { beforeAll, describe, expect, test } from 'bun:test'

import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { threadRequestsHeader } from '@harness/contracts/workspace-rpc'
import { ConfigProvider, Effect, Schema, Stream } from 'effect'

import { startQaServer } from '../../../dev/scripts/qa-server.ts'
import { ServerClient } from '../../cli/src/server-client.ts'
import { localServer } from './local-connection.ts'
import { qaPlatform } from './qa-workspace.fixture.ts'
import { tagged } from './scenario.test-utils.ts'
import { privateReference } from './team-board.fixture.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

const sender = ThreadId.make('member-1')
const peer = ThreadId.make('member-2')
const open = 'open_team ' + JSON.stringify({})
const invite = 'invite_peers ' + JSON.stringify({ members: [peer] })

const invitation =
  'You are invited to work on the shared Board of this group. Read it with board. Share only deliberate findings or tasks. Your reply stays private.'

const task = {
  action: {
    _tag: 'Create',
    tasks: [{ title: 'Review the fix', expected: 'Review findings', needs: [] }],
  },
}

const finding = 'Reproduced the import failure on an empty row.'
const privateReply = 'My private review notes are in draft-923.'

const invitationScript = [
  'script',
  'board {}',
  'plan_board ' + JSON.stringify(task),
  'board {}',
  'post_room ' + JSON.stringify({ text: finding }),
  'say ' + privateReply,
].join('\n')

const closed = Schema.is(ThreadEventData.cases.ThreadRequestClosed.fields.status)
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))

const history = (id: ThreadId) =>
  Effect.flatMap(ServerClient, (client) =>
    client.FollowThread({ id, after: 0, resume: false }).pipe(
      Stream.filter((frame) => frame._tag === 'EventAppended'),
      Stream.map(({ event }) => event),
      Stream.runCollect,
    ),
  )

const awaitClosure = Effect.gen(function* () {
  const { url, authorization } = yield* localServer
  const headers = { authorization, [threadRequestsHeader]: '1' }

  yield* workspaceStream(url, (live) => live.WatchThread({ id: sender }, { headers })).pipe(
    Stream.filter(
      (frame) =>
        frame._tag === 'Detail' &&
        frame.thread.timeline.some((row) => row._tag === 'ThreadRequest' && closed(row.status)),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  )
})

const read = Effect.gen(function* () {
  const client = yield* ServerClient
  const sent = yield* history(sender)
  const received = yield* history(peer)
  const { project, group } = yield* client.GetThread({ id: sender })
  const { timeline } = yield* client.GetThread({ id: peer })

  const posts = yield* client.ReadRoomPosts({
    project,
    group: (yield* Effect.fromNullishOr(group)).id,
    limit: 10,
  })

  return { sent, received, timeline, posts }
})

const prepare = Effect.gen(function* () {
  const client = yield* ServerClient
  const { project, group } = yield* client.GetThread({ id: sender })

  yield* client.ChangeRoom({
    project,
    group: (yield* Effect.fromNullishOr(group)).id,
    action: { _tag: 'TurnOn' },
  })

  yield* client.SubmitThreadInput({
    id: sender,
    inputId: InputId.make('team'),
    text: ['script', open, open, invite, 'say Invited for ' + privateReference].join('\n'),
  })

  yield* history(sender)

  const { pendingQuestion } = yield* client.GetThread({ id: sender })
  const { questions, toolCallId } = yield* Effect.fromNullishOr(pendingQuestion)
  const reply = { _tag: 'Answered' as const, answers: [{ choices: ['Use this group'] }] }

  yield* client.SubmitThreadInput({
    id: sender,
    inputId: InputId.make('decision'),
    text: replyText(questions, reply),
    answer: { toolCallId, reply },
  })

  const events = yield* history(sender)

  if (tagged(events, 'ThreadRequested').length) {
    yield* awaitClosure
  }

  return yield* read
})

const exercise = async () => {
  const server = await startQaServer({ members: 2, teamPlanning: true, invitationScript })

  const connect = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
      Effect.provide(ServerClient.layer),
      Effect.provide([
        qaPlatform,
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HARNESS_DATABASE: server.database })),
      ]),
    )

  try {
    return await Effect.gen(function* () {
      const before = yield* connect(prepare)

      yield* Effect.promise(server.restart)

      return { before, after: yield* connect(read) }
    }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)
  } finally {
    await server.close()
  }
}

const results = (events: ReadonlyArray<ThreadEvent>, name: string) => {
  const finished = tagged(events, 'ToolCallFinished')

  return tagged(events, 'ItemCompleted').flatMap(({ item }) => {
    if (item._tag !== 'ToolCall' || item.name !== name) {
      return []
    }

    const result = finished.find((event) => event.toolCallId === item.toolCallId)?.outcome

    return [result?._tag === 'Completed' ? result.content : result]
  })
}

describe.skipIf(process.platform !== 'darwin')(
  'peer invitations on the sandboxed QA server',
  () => {
    let observed: Awaited<ReturnType<typeof exercise>>

    beforeAll(async () => {
      observed = await exercise()
    }, 90_000)

    test('a confirmed invitation starts one peer as an agent and returns only status without waking the sender', () => {
      const { sent, received, timeline } = observed.before
      const opened = receipt(results(sent, 'open_team').at(-1))

      expect(tagged(sent, 'QuestionAnswered')).toHaveLength(1)
      expect(opened.revision).toBe(1)

      expect(tagged(sent, 'ThreadRequested')).toMatchObject([
        {
          request: expect.stringMatching(/^invitation:.+/u),
          target: peer,
          text: invitation,
          invitation: opened.objective,
          notify: false,
        },
      ])

      const request = tagged(sent, 'ThreadRequested')[0]?.request
      const origin = { kind: 'Request', thread: sender, request, invitation: opened.objective }

      expect(tagged(received, 'InputQueued')).toMatchObject([
        { inputId: request, origin, text: invitation },
      ])

      expect(timeline.filter((entry) => entry._tag === 'Message')).toMatchObject([
        { role: 'Agent', origin, text: invitation },
        { role: 'Assistant', text: expect.stringContaining(privateReply), final: true },
      ])

      expect(tagged(received, 'InputAccepted')).toMatchObject([{ inputId: request }])
      expect(tagged(received, 'RunEnded')).toHaveLength(1)

      const targetRun = tagged(received, 'InputAccepted')[0]?.runId
      const closures = tagged(sent, 'ThreadRequestClosed')

      expect(closures).toMatchObject([{ request, targetRun, status: 'completed' }])
      expect(closures[0]).not.toHaveProperty('answer')
      expect(tagged(sent, 'InputQueued')).toMatchObject([{ inputId: 'team' }])
      expect(tagged(sent, 'RunEnded')).toHaveLength(1)
      expect(JSON.stringify(sent)).not.toContain('draft-923')
    })

    test('the invited peer reads the Board, creates one ready task and shares only the deliberate Room post', () => {
      const { sent, received, posts } = observed.before
      const { objective } = receipt(results(sent, 'open_team').at(-1))
      const [before, after] = results(received, 'board')

      expect(tagged(received, 'InputAccepted')).toHaveLength(1)

      expect(snapshot(before)).toMatchObject({
        objective,
        origin: sender,
        revision: 2,
        tasks: [],
      })

      const planned = receipt(results(received, 'plan_board')[0])

      expect(planned).toMatchObject({ objective, revision: 3 })

      expect(snapshot(after)).toMatchObject({
        objective,
        revision: 3,
        tasks: [
          {
            id: planned.created?.[0],
            author: peer,
            title: 'Review the fix',
            state: { _tag: 'Open' },
          },
        ],
        ready: [planned.created?.[0]],
      })

      expect(posts).toMatchObject({
        total: 1,
        posts: [{ sequence: 1, author: { _tag: 'Thread', thread: peer }, text: finding }],
      })

      expect(JSON.stringify([received, posts])).not.toContain(privateReference)
      expect(JSON.stringify([before, after, posts])).not.toContain('draft-923')
    })

    test('a restart after settlement preserves both histories and the Room without duplicate receipts', () => {
      expect(tagged(observed.after.sent, 'ThreadRequestClosed')).toHaveLength(1)
      expect(observed.after).toEqual(observed.before)
    })
  },
)
