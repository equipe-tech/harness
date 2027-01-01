import { beforeAll, describe, expect, test } from 'bun:test'

import { BoardSnapshot } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { ConfigProvider, Effect, Schema, Stream } from 'effect'

import { startQaServer } from '../../../dev/scripts/qa-server.ts'
import { ServerClient } from '../../cli/src/server-client.ts'
import { qaPlatform } from './qa-workspace.fixture.ts'
import { tagged } from './scenario.test-utils.ts'
import { goal } from './team-board.fixture.ts'

const solo = ThreadId.make('outside')
const grouped = ThreadId.make('member-1')
const open = 'open_team ' + JSON.stringify(goal)

const task = {
  revision: 1,
  action: { _tag: 'Create', title: 'Reproduce', expected: 'A failing fixture', needs: [] },
}

const follow = (client: ServerClient['Service'], id: ThreadId) =>
  client.FollowThread({ id, after: 0, resume: false }).pipe(
    Stream.filter((frame) => frame._tag === 'EventAppended'),
    Stream.map(({ event }) => event),
    Stream.runCollect,
  )

const readPosts = Effect.fnUntraced(function* (client: ServerClient['Service'], id: ThreadId) {
  const { project, group } = yield* client.GetThread({ id })

  return yield* client.ReadRoomPosts({
    project,
    group: (yield* Effect.fromNullishOr(group)).id,
    limit: 10,
  })
})

const prepare = Effect.gen(function* () {
  const client = yield* ServerClient

  yield* client.SubmitThreadInput({
    id: solo,
    inputId: InputId.make('private'),
    text: 'Investigate case-1975 privately.',
  })

  yield* follow(client, solo)

  yield* client.SubmitThreadInput({
    id: solo,
    inputId: InputId.make('plan'),
    text: ['script', open, 'plan_board ' + JSON.stringify(task), 'board {}', 'say Planned.'].join(
      '\n',
    ),
  })

  const planned = yield* follow(client, solo)
  const soloPosts = yield* readPosts(client, solo)

  yield* client.SubmitThreadInput({
    id: grouped,
    inputId: InputId.make('group'),
    text: ['script', open, open, 'board {}', 'say Confirmed.'].join('\n'),
  })

  yield* follow(client, grouped)

  const { pendingQuestion } = yield* client.GetThread({ id: grouped })

  return { planned, soloPosts, pendingQuestion: yield* Effect.fromNullishOr(pendingQuestion) }
})

const resume = (before: Effect.Success<typeof prepare>) =>
  Effect.gen(function* () {
    const client = yield* ServerClient
    const { pendingQuestion } = yield* client.GetThread({ id: grouped })
    const { questions, toolCallId } = before.pendingQuestion
    const reply = { _tag: 'Answered' as const, answers: [{ choices: ['Use this group'] }] }

    yield* client.SubmitThreadInput({
      id: grouped,
      inputId: InputId.make('decision'),
      text: replyText(questions, reply),
      answer: { toolCallId, reply },
    })

    const confirmed = yield* follow(client, grouped)
    const posts = yield* readPosts(client, grouped)

    return { before, pendingQuestion, confirmed, posts }
  })

const exercise = async () => {
  const server = await startQaServer({ members: 2, posts: 1, teamPlanning: true })

  const connect = <A, E>(work: Effect.Effect<A, E, ServerClient>) =>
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

      return yield* connect(resume(before))
    }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)
  } finally {
    await server.close()
  }
}

const readBoard = (events: Effect.Success<typeof prepare>['planned']) => {
  const last = tagged(events, 'ToolCallFinished').at(-1)?.outcome

  return Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))(
    last?._tag === 'Completed' ? last.content : last,
  )
}

describe.skipIf(process.platform !== 'darwin')(
  'planning through the sandboxed local server',
  () => {
    let observed: Awaited<ReturnType<typeof exercise>>

    beforeAll(async () => {
      observed = await exercise()
    }, 90_000)

    test('an existing DM keeps its history private and creates a ready task through the provider', () => {
      const { planned, soloPosts } = observed.before
      const board = readBoard(planned)

      expect(tagged(planned, 'RunEnded')).toHaveLength(2)

      expect(board).toMatchObject({
        ...goal,
        revision: 2,
        origin: solo,
        tasks: [{ author: solo, title: 'Reproduce', state: { _tag: 'Open' } }],
        ready: [board.tasks[0]?.id],
      })

      expect(JSON.stringify(board)).not.toContain('case-1975')
      expect(soloPosts).toMatchObject({ posts: [], total: 0 })
    })

    test('restarting the server preserves the pending confirmation and original Room history', () => {
      const { before, pendingQuestion, confirmed, posts } = observed

      expect(pendingQuestion).toEqual(before.pendingQuestion)
      expect(tagged(confirmed, 'QuestionAnswered')).toHaveLength(1)
      expect(tagged(confirmed, 'RunEnded')).toHaveLength(1)

      expect(readBoard(confirmed)).toMatchObject({
        ...goal,
        revision: 1,
        origin: grouped,
        tasks: [],
      })

      expect(posts.posts).toMatchObject([
        { sequence: 1, text: 'Checked export batch 1. All invoice totals match.' },
      ])
    })
  },
)
