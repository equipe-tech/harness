import { expect, test } from 'bun:test'

import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { timed } from './room-delivery.fixture.ts'
import { startedInput } from './scenario.test-utils.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'

type Team = Effect.Success<typeof reservedBoard>

const claimed = Effect.fnUntraced(function* (
  { board, review, reservation }: Team,
  owner: Team['review'] = review,
) {
  const { revision } = reservation

  yield* board.mutate(review('create'), {
    revision,
    action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
  })

  const receipt = yield* board.mutate(owner('claim'), { revision: 3, action: { _tag: 'Claim' } })
  const task = yield* Effect.fromNullishOr(receipt.task)
  const attempt = yield* Effect.fromNullishOr(receipt.attempt)

  return { task, attempt }
})

const result = { result: 'Done', evidence: 'Output' }

test.each(['command lost', 'run cancelled'])(
  'after %s only the owner takes the suspended task again, with a new attempt',
  (reason) =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { board, review, plan, target, store } = team
        const { task, attempt } = yield* claimed(team)
        const { runId } = review('claim')
        const resumed = reason === 'command lost' ? runId : RunId.make('resumed')
        const owner = (name: string) => ({ ...review(name), runId: resumed })

        yield* store.appendBatch(
          target,
          reason === 'command lost'
            ? [
                { _tag: 'CommandSessionOpened', sessionId: 10, runId },
                { _tag: 'CommandSessionClosed', sessionId: 10, runId, reason: 'Lost' },
              ]
            : [userStops(runId), ...startedInput(InputId.make('resume'), resumed)],
        )

        expect(yield* board.read(plan('read'))).toMatchObject({
          revision: 5,
          ready: [],
          tasks: [{ id: task, state: { _tag: 'Suspended', member: target, attempt, run: runId } }],
        })

        const complete = { _tag: 'Complete', task, attempt, ...result } as const
        const claim = { _tag: 'Claim', task } as const

        expect(
          yield* Effect.flip(board.mutate(owner('late'), { revision: 5, action: complete })),
        ).toMatchObject({ reason: 'Uncertain' })

        expect(
          yield* Effect.flip(board.mutate(plan('take'), { revision: 5, action: claim })),
        ).toMatchObject({ reason: 'NotReady' })

        const again = yield* board.mutate(owner('again'), { revision: 5, action: claim })
        const fresh = yield* Effect.fromNullishOr(again.attempt)

        expect(fresh).not.toBe(attempt)

        expect(
          yield* board.mutate(owner('finish'), {
            revision: 6,
            action: { ...complete, attempt: fresh },
          }),
        ).toMatchObject({ revision: 7, task })
      }),
    ),
)

test('a peer that the user writes to can ask to reopen the task of the stopped origin', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { board, plan, source, store, target, review, asSource, asTarget } = team

      yield* team.accept()

      const { task, attempt } = yield* claimed(team, plan).pipe(asSource, asTarget)
      const direct = RunId.make('direct')
      const call = { ...review('recover'), runId: direct }

      yield* store.append(source, ended(plan('claim').runId))

      yield* store.appendBatch(target, [
        ended(review('claim').runId),
        ...startedInput(InputId.make('direct'), direct, 'Take over the build.'),
      ])

      const command = { revision: 4, action: { _tag: 'Recover', task, attempt } } as const

      expect(yield* asTarget(board.recoverAttempt(call, command))).toMatchObject({
        _tag: 'Confirm',
        proposal: { _tag: 'Recover', task, attempt, member: source, uncertain: [] },
      })
    }),
  ))

test('a resumed run that waits on the Board after a pause still holds its task', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, review, store, target } = team

      yield* claimed(team)

      const { runId } = review('claim')
      const toolCallId = ToolCallId.make('listen')

      yield* store.appendBatch(target, [
        { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' },
        { _tag: 'ToolCallStarted', runId, toolCallId, boardWait: { until: 'Help' } },
      ])

      expect(yield* board.read(plan('read'))).toMatchObject({
        stopped: [],
        tasks: [{ state: { _tag: 'Claimed', member: target } }],
      })
    }),
  ))

test('an owner whose run died with the server can lose the task, but only if the user agrees', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { board, plan, asSource, asTarget } = team

      yield* team.accept()

      const { task, attempt } = yield* claimed(team).pipe(asSource, asTarget)

      const recover = asSource(
        board.recoverAttempt(plan('recover'), {
          revision: 4,
          action: { _tag: 'Recover', task, attempt },
        }),
      )

      expect(yield* Effect.flip(asTarget(recover))).toMatchObject({ reason: 'Busy' })

      expect(yield* recover).toMatchObject({
        _tag: 'Confirm',
        proposal: { uncertain: ['a run that stopped when the server did'] },
      })
    }),
  ))

test('a peer can settle its work and take more after the origin leaves', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, source, target, review, policy, project } = team
      const { task, attempt } = yield* claimed(team)

      yield* policy.group({ action: 'remove', project, threads: [source] })

      const { revision } = yield* board.read(review('refresh'))

      const release = board.mutate(review('release'), {
        revision,
        action: { _tag: 'Release', task, attempt },
      })

      const released = yield* release

      expect(released).toMatchObject({ task })
      expect(yield* release).toEqual(released)

      yield* board.mutate(review('more'), {
        revision: released.revision,
        action: { _tag: 'Claim' },
      })

      expect(yield* board.read(review('check'))).toMatchObject({
        ready: [],
        tasks: [{ id: task, state: { _tag: 'Claimed', member: target } }],
      })
    }),
  ))
