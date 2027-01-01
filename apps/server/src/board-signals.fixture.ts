import { savePost } from '@harness/agent-loop/room-posts'
import type {
  AttemptId,
  BoardAction,
  BoardRecover,
  BoardTaskId,
  BoardWait,
} from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import { RoomPostId } from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { Scope } from 'effect'

import { admitBoardSignal, refreshBoardSignals } from './board-signals.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { userStops } from './thread-requests.events.fixture.ts'

type Team = Effect.Success<typeof reservedBoard>

const approval = { _tag: 'Answered', answers: [{ choices: ['Reopen this task'] }] } as const

export const suspendedWork = Effect.fnUntraced(function* (
  history: (runId: RunId) => ReadonlyArray<ThreadEventData> = (id) => [userStops(id)],
) {
  const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] } as const
  const team = yield* reservedBoard
  const { reservation, source, target, plan, review, store, board, asSource, asTarget } = team
  const { objective, revision } = reservation
  const { runId } = review('claim')

  yield* team.accept()

  yield* asSource(board.mutate(plan('create'), { objective, revision, action: create }))

  const claimed = yield* asTarget(
    board.mutate(review('claim'), {
      objective,
      revision: 3,
      action: { _tag: 'Claim' },
    }),
  )

  const task = yield* Effect.fromNullishOr(claimed.task)
  const attempt = yield* Effect.fromNullishOr(claimed.attempt)

  yield* asSource(
    board.mutate(plan('dependent'), {
      objective,
      revision: 4,
      action: { ...create, title: 'Deploy', needs: [task] },
    }),
  )

  yield* store.appendBatch(target, history(runId))

  const command: BoardRecover = { revision: 6, action: { _tag: 'Recover', task, attempt } }
  const read = asSource(board.read(plan('inspect'), objective))
  const propose = plan('propose')
  const proposal = yield* asSource(board.recoverAttempt(propose, command))

  if (proposal._tag !== 'Confirm') {
    return yield* Effect.die('Expected a confirmation question')
  }

  const questions = [proposal.question]

  const asked = yield* store.append(source, {
    _tag: 'QuestionAsked',
    runId: propose.runId,
    toolCallId: propose.toolCallId,
    questions,
    team: proposal.proposal,
  })

  const answer = (reply: QuestionReply = approval) =>
    store.append(source, {
      _tag: 'QuestionAnswered',
      runId: propose.runId,
      toolCallId: propose.toolCallId,
      inputId: InputId.make('answer'),
      teamQuestionSequence: asked.sequence,
      text: replyText(questions, reply),
      reply,
    })

  const recover = (input = command, id = 'recover') =>
    asSource(board.recoverAttempt(plan(id), input))

  return { ...signals(team), answer, command, read, recover, attempt, runId, task }
})

const signals = (team: Team) => {
  const { board, sql, plan, review, reservation } = team
  const { objective } = reservation

  const register = (sequence: number, wait: BoardWait, listener = review, attempt?: AttemptId) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const operation = 'wait-' + sequence
        const identity = listener(operation)
        const { threadId, runId, toolCallId } = identity

        yield* sql`
          INSERT INTO board_waits
            (operation, thread_id, run_id, tool_call_id, objective, until, task, attempt, sequence, state)
          VALUES (${operation}, ${threadId}, ${runId}, ${toolCallId}, ${objective}, ${wait.until},
            ${wait.task ?? null}, ${attempt ?? null}, ${sequence}, 'Waiting')
        `

        yield* refreshBoardSignals(sql, objective)

        return { operation, threadId, runId, toolCallId }
      }),
    )

  const admit = (operation: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const signal = yield* admitBoardSignal(sql, operation)

        if (signal) {
          yield* sql`UPDATE board_waits SET state='Consumed' WHERE operation=${operation}`
        }

        return signal
      }),
    )

  const mutate = (revision: number, action: BoardAction, author = plan) =>
    board.mutate(author(action._tag + revision), { objective, revision, action })

  const create = (revision = 2, needs: ReadonlyArray<BoardTaskId> = [], author = plan) =>
    mutate(revision, { _tag: 'Create', title: 'Compile', expected: 'Build', needs }, author).pipe(
      Effect.flatMap(({ task }) => Effect.fromNullishOr(task)),
    )

  const claim = (revision: number, task: BoardTaskId, owner = plan) =>
    mutate(revision, { _tag: 'Claim', task }, owner).pipe(
      Effect.flatMap(({ attempt }) => Effect.fromNullishOr(attempt)),
    )

  const post = (text: string) =>
    savePost(sql, {
      threadId: team.source,
      runId: plan('post').runId,
      post: RoomPostId.make(text),
      text,
      mention: [team.target],
    })

  return { ...team, objective, register, admit, mutate, create, claim, post }
}

export const withSignals = <E>(
  scenario: (team: ReturnType<typeof signals>) => Effect.Effect<void, E, Scope.Scope>,
) => withTeam((team) => scenario(signals(team)))
