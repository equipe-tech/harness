import { savePost } from '@harness/agent-loop/room-posts'
import type { BoardAction, BoardRecover, BoardTaskId, BoardWait } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import { RoomPostId } from '@harness/contracts/room'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { Scope } from 'effect'

import { admitBoardSignal, offerBoardSignals } from './board-signals.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { userStops } from './thread-requests.events.fixture.ts'

type Team = Effect.Success<typeof reservedBoard>

const approval = { _tag: 'Answered', answers: [{ choices: ['Reopen this task'] }] } as const

export const suspendedWork = Effect.fnUntraced(function* (
  history: (runId: RunId) => ReadonlyArray<ThreadEventData> = (id) => [userStops(id)],
) {
  const build = { title: 'Build', expected: 'Artifact', needs: [] }
  const team = yield* reservedBoard
  const { reservation, source, target, plan, review, store, board, asSource, asTarget } = team
  const { objective } = reservation
  const { runId } = review('claim')

  yield* team.accept()

  yield* asSource(board.mutate(plan('create'), { action: { _tag: 'Create', tasks: [build] } }))

  const claimed = yield* asTarget(
    board.mutate(review('claim'), {
      action: { _tag: 'Claim' },
    }),
  )

  const task = yield* Effect.fromNullishOr(claimed.task)
  const attempt = yield* Effect.fromNullishOr(claimed.attempt)

  yield* asSource(
    board.mutate(plan('dependent'), {
      action: { _tag: 'Create', tasks: [{ ...build, title: 'Deploy', needs: [task] }] },
    }),
  )

  yield* store.appendBatch(target, history(runId))

  const read = asSource(board.read(plan('inspect'), objective))
  const command: BoardRecover = { action: { _tag: 'Recover', task, attempt } }

  const recover = (input = command, id = 'recover') =>
    asSource(board.recoverAttempt(plan(id), input))

  const answer = Effect.fnUntraced(function* (
    reply: QuestionReply = approval,
    id: string = 'answer',
  ) {
    const { runId: planning, toolCallId } = plan('ask-' + id)
    const proposal = yield* recover(command, toolCallId)

    if (proposal._tag !== 'Confirm') {
      return yield* Effect.die('Expected a confirmation question')
    }

    const questions = [proposal.question]

    const asked = yield* store.append(source, {
      _tag: 'QuestionAsked',
      runId: planning,
      toolCallId,
      questions,
      team: proposal.proposal,
    })

    return yield* store.append(source, {
      _tag: 'QuestionAnswered',
      runId: planning,
      toolCallId,
      inputId: InputId.make(id),
      teamQuestionSequence: asked.sequence,
      text: replyText(questions, reply),
      reply,
    })
  })

  return { ...signals(team), answer, command, read, recover, attempt, runId, task }
})

const signals = (team: Team) => {
  const { board, sql, plan, review, reservation } = team
  const { objective } = reservation

  const register = (sequence: number, wait: BoardWait, listener = review) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const operation = 'wait-' + sequence
        const identity = listener(operation)
        const { threadId, runId, toolCallId } = identity

        yield* sql`
          INSERT INTO board_waits
            (operation, thread_id, run_id, tool_call_id, objective, until, task, sequence, state)
          VALUES (${operation}, ${threadId}, ${runId}, ${toolCallId}, ${objective}, ${wait.until},
            ${wait.task ?? null}, ${sequence}, 'Waiting')
        `

        yield* offerBoardSignals(sql, objective)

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

  let count = 0

  const mutate = (action: BoardAction, author = plan) => {
    count += 1

    return board.mutate(author(action._tag + count), { action })
  }

  const create = (needs: ReadonlyArray<BoardTaskId> = [], author = plan) =>
    mutate(
      { _tag: 'Create', tasks: [{ title: 'Compile', expected: 'Build', needs }] },
      author,
    ).pipe(Effect.flatMap(({ created }) => Effect.fromNullishOr(created?.[0])))

  const claim = (task: BoardTaskId, owner = plan) =>
    mutate({ _tag: 'Claim', task }, owner).pipe(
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
