import { expect, test } from 'bun:test'

import { savePost } from '@harness/agent-loop/room-posts'
import { roomBudget } from '@harness/agent-loop/room-wakes'
import { InputId, RunId } from '@harness/contracts/ids'
import type { QuestionReply } from '@harness/contracts/question'
import { RoomPostId } from '@harness/contracts/room'
import { Effect, Stream } from 'effect'

import {
  exec,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, approved, pendingQuestion, proposal } from './board-consent.fixture.ts'
import { deliveryRoom, released, timed } from './room-delivery.fixture.ts'
import { roomRunEnded, task } from './rooms.fixture.ts'
import { reply, tagged } from './scenario.test-utils.ts'
import { conversation, names, requestServer } from './thread-requests.fixture.ts'

const watch = () =>
  Stream.make(
    exec('listen', 'await tools.watch({action:"start",kind:"room",until:"mention",timeout:600})'),
    responseEnded('ToolUse'),
  )

const clarify = () =>
  Stream.make(
    toolCall('ask', 'ordinary', { questions: [{ question: 'Which file?' }] }),
    responseEnded('ToolUse'),
  )

const decisions = [
  { name: 'approval', decision: approved },
  {
    name: 'refusal',
    decision: { _tag: 'Answered', answers: [{ choices: ['Keep it unchanged'] }] },
  },
  { name: 'dismissal', decision: { _tag: 'Dismissed' } },
] satisfies ReadonlyArray<{ name: string; decision: QuestionReply }>

test.each(decisions)(
  'team $name keeps the Room paused until an ordinary answer releases the unread post',
  ({ name, decision }) =>
    timed(
      Effect.gen(function* () {
        const group = yield* deliveryRoom
        const { database, directory, room, sql, source, target, store } = group

        const provider = conversation(
          new Map([
            [source, [proposal, clarify, reply('Noted.')]],
            [target, [watch, reply('Listening.'), reply('Awake.')]],
          ]),
        )

        const server = yield* requestServer(
          database,
          directory,
          provider,
          undefined,
          undefined,
          undefined,
          { teamPlanning: true },
        )

        const { execution } = server

        yield* execution.submit(task(target))

        yield* released(server, target)

        yield* execution.submit(task(source))

        yield* released(server, source)

        const question = yield* pendingQuestion(group, { ...server, provider })

        yield* sql`
          WITH RECURSIVE previous(id) AS (
            SELECT 1 UNION ALL SELECT id + 1 FROM previous WHERE id < 32
          )
          INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
          SELECT ${source}, id, ${room}, ${target}, id, 0 FROM previous
        `

        const post = yield* savePost(sql, {
          threadId: source,
          runId: RunId.make('post'),
          post: RoomPostId.make('unread'),
          text: 'Ready',
          mention: [target],
        })

        expect(post).toMatchObject({ met: [], paused: true })

        const checks: Array<string> = []
        const watches = yield* Effect.fromNullishOr(execution.watches)

        yield* watches.rooms.subscribe((id) => checks.push(id))

        yield* execution.submit(answer(source, question, decision))

        yield* released(server, source)

        expect((yield* roomBudget(sql, room)).used).toBe(32)
        expect(tagged(yield* store.read(target), 'InputAccepted')).toHaveLength(1)
        expect(checks).toEqual([])
        expect(watches.list(target)).toMatchObject([{ name: 'Room: Build' }])
        expect(names(provider.requestAt(3)).includes('open_team')).toBe(name === 'approval')

        yield* execution.submit({ id: source, inputId: InputId.make('answer'), text: 'Parser' })

        const awake = yield* roomRunEnded(server, target, 2)

        expect(tagged(awake, 'InputAccepted')).toHaveLength(2)
        expect((yield* roomBudget(sql, room)).used).toBe(1)
      }),
    ),
)
