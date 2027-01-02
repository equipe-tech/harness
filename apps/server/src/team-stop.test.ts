import { expect, test } from 'bun:test'

import { savedWaits } from '@harness/agent-loop/background-waits'
import type { MemberStopAttempt } from '@harness/agent-loop/member-stop'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { storedThreadSettings } from '@harness/thread-runtime/thread-settings'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { directedBoard } from './team-board.fixture.ts'
import { openedTeam, resultsOf, waitingTeam } from './team-stop.fixture.ts'
import { makeTeamStop } from './team-stop.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ended, fails } from './thread-requests.events.fixture.ts'
import { names, runsEnded, viewOf, views } from './thread-requests.fixture.ts'
import { makeThreadStop } from './thread-stop.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test('members that only wait stay stopped when their checks pass after a restart', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingTeam
      const { pass, serve, source, sql, store, target } = team

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { stop } = yield* serve()

          expect(resultsOf(yield* stop())).toEqual({ [source]: 'Stopped', [target]: 'Stopped' })

          expect(resultsOf(yield* stop())).toEqual({
            [source]: 'AlreadyStopped',
            [target]: 'AlreadyStopped',
          })
        }),
      )

      yield* pass(source, 901)

      yield* pass(target, 902)

      const { provider } = yield* serve()

      for (const id of [source, target]) {
        yield* pollUntil(savedWaits(sql).read(id), (waits) => waits.length === 0)

        const events = yield* store.read(id)

        expect(tagged(events, 'InputQueued').filter(({ background }) => background)).toEqual([])
        expect(tagged(events, 'RunCancelled')).toHaveLength(1)
      }

      expect(provider.requests).toEqual([])
    }),
  ))

const message = (id: ThreadId, name: string) => ({
  id,
  inputId: InputId.make(name),
  text: 'Continue the work.',
})

test('two stops at once cancel the working members once, and no agent tool can stop a team', () =>
  run(
    Effect.gen(function* () {
      const { serve, source, store, target } = yield* waitingTeam
      const entered = yield* Deferred.make<void>()

      const { execution, provider, stop } = yield* serve(
        new Map([[target, [turn('stop_team', 'attempt', {}), () => hold(entered)]]]),
      )

      yield* execution.submit(message(target, 'work'))

      yield* Deferred.await(entered)

      const attempted = tagged(yield* store.read(target), 'ToolCallFinished').at(-1)

      expect(attempted).toMatchObject({ toolCallId: 'attempt', outcome: { _tag: 'Failed' } })
      expect(provider.requests.flatMap(names)).not.toContain('stop_team')
      expect(tagged(yield* store.read(source), 'RunCancelled')).toEqual([])

      for (const result of yield* Effect.all([stop(), stop()], { concurrency: 2 })) {
        expect(resultsOf(result)).toEqual({ [source]: 'Stopped', [target]: 'Stopped' })
      }

      expect(tagged(yield* store.read(source), 'RunCancelled')).toHaveLength(1)
      expect(tagged(yield* store.read(target), 'RunCancelled')).toHaveLength(1)
      expect(execution.agentBusy(target)).toBe(false)
    }),
  ))

test('stopping one member ends its Board wait and leaves the other member working', () =>
  run(
    Effect.gen(function* () {
      const { opened, serve, source, sql, store, target } = yield* waitingTeam

      const create = turn('plan_board', 'create', {
        revision: opened.revision,
        action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
      })

      const server = yield* serve(
        new Map([
          [target, [turn('wait_board', 'listen', { until: 'Ready' })]],
          [source, [create, reply('Planned.')]],
        ]),
      )

      const { execution, provider, stop } = server

      yield* execution.submit(message(target, 'listen'))

      yield* pollUntil(
        sql`SELECT state FROM board_waits`.values,
        ([wait]) => wait?.[0] === 'Waiting' && !execution.agentBusy(target),
      )

      expect(resultsOf(yield* stop(target))).toEqual({ [target]: 'Stopped' })

      yield* execution.submit(message(source, 'plan'))

      yield* runsEnded(server, source, 2)

      expect(yield* sql`SELECT COUNT(*) FROM board_tasks`.values).toEqual([[1]])
      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Cancelled']])
      expect(provider.requests.filter(({ threadId }) => threadId === target)).toHaveLength(1)
      expect(tagged(yield* store.read(source), 'RunCancelled')).toEqual([])
    }),
  ))

test('the stop leaves the result of a member that had finished as it was', () =>
  run(
    Effect.gen(function* () {
      const { database, plan, serve, source, sql, store, target } = yield* openedTeam
      const failed = RunId.make('failed')

      yield* store.append(source, ended(plan('open').runId))

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('help'), failed),
        fails(failed, 'OutputLimitReached'),
      ])

      const shown = (id: ThreadId) =>
        Effect.gen(function* () {
          const [summary, detail] = yield* views(database, id)

          return {
            run: yield* storedThreadSettings(sql).readRun(id),
            live: projectThreadRun(yield* store.read(id)),
            summary: { status: summary?.status, alert: summary?.alert },
            status: detail.status,
            alert: detail.alert,
            failure: detail.failure,
            timeline: detail.timeline,
          }
        })

      const preview = Effect.gen(function* () {
        const reader = yield* WorkspaceReader

        const sequence =
          (yield* store.read(source)).find((event) => event._tag === 'RunEnded')?.sequence ?? 0

        return yield* reader.GetThreadAlertPreviews({
          keys: [{ id: source, kind: 'Done', sequence }],
        })
      }).pipe(Effect.provide(localWorkspace(database, yield* makeThreadAuthority)))

      const done = yield* shown(source)
      const previewed = yield* preview
      const broken = yield* shown(target)
      const { stop } = yield* serve()

      expect(done).toMatchObject({ status: 'Done', summary: { status: 'Done' } })
      expect(broken).toMatchObject({ status: 'Failed', summary: { status: 'Failed' } })

      expect(resultsOf(yield* stop())).toEqual({ [source]: 'Stopped', [target]: 'Stopped' })

      const stopped = expect.objectContaining({ _tag: 'ThreadStopped' })

      expect(yield* shown(source)).toEqual({ ...done, timeline: [...done.timeline, stopped] })
      expect(previewed).toHaveLength(1)
      expect(yield* preview).toEqual(previewed)
      expect(yield* shown(target)).toEqual({ ...broken, timeline: [...broken.timeline, stopped] })
    }),
  ))

test('a stopped member that only waited shows its last answer instead of the wait', () =>
  run(
    Effect.gen(function* () {
      const { database, serve, source } = yield* waitingTeam
      const { stop } = yield* serve()

      const shown = Effect.map(views(database, source), (found) => found.map(viewOf))

      expect(yield* shown).toEqual([
        { status: 'Running', waitingFor: ['Checks'] },
        { status: 'Running', waitingFor: ['Checks'] },
      ])

      yield* stop(source)

      expect(yield* shown).toEqual([
        { status: 'Done', waitingFor: undefined },
        { status: 'Done', waitingFor: undefined },
      ])
    }),
  ))

test.each([
  ['a message', { text: 'Continue the work.' }],
  ['Continue', { text: '', continuation: true }],
] as const)('%s releases only its member, and the others refuse requests and checks', (_, input) =>
  run(
    Effect.gen(function* () {
      const { board, pass, serve, source, sql, store, target } = yield* waitingTeam

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* serve(new Map([[source, [reply('Back to work.')]]]))

          yield* server.stop()

          yield* server.execution.submit({ id: source, inputId: InputId.make('again'), ...input })

          yield* runsEnded(server, source, 2)
        }),
      )

      expect(yield* Effect.result(board.checkMemberStopped(source))).toMatchObject({
        _tag: 'Success',
      })

      expect(yield* Effect.flip(board.checkMemberStopped(target))).toMatchObject({
        reason: 'Stopped',
      })

      yield* pass(target, 902)

      const { provider } = yield* serve()

      yield* pollUntil(savedWaits(sql).read(target), (waits) => waits.length === 0)

      expect(tagged(yield* store.read(target), 'InputQueued')).toHaveLength(1)
      expect(provider.requests.filter(({ threadId }) => threadId === target)).toEqual([])
    }),
  ),
)

test('the stop cancels the run that it observed, not one that the user starts meanwhile', () =>
  run(
    Effect.gen(function* () {
      const observed = RunId.make('observed')
      const cancelled: Array<RunId> = []
      const attempts: Array<MemberStopAttempt> = [{ running: observed }, 'Busy', 'Continued']

      const { stopMember } = makeThreadStop({
        catalog: { openRun: () => Effect.succeed(RunId.make('later')) },
        authority: yield* makeThreadAuthority,
        isRunning: () => true,
        cancel: (_, runId) => Effect.sync(() => cancelled.push(runId)),
        stopMember: () => Effect.sync(() => attempts.shift() ?? 'Busy'),
      })

      expect(yield* stopMember(ThreadId.make('member'), 1)).toBe('Continued')
      expect(cancelled).toEqual([observed])
    }),
  ))

test('a member that the user writes to between two attempts of the stop is reported as working', () =>
  run(
    Effect.gen(function* () {
      const { serve, store, target } = yield* waitingTeam
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()

      const { execution } = yield* serve(
        new Map([[target, [() => hold(first), () => hold(second)]]]),
      )

      yield* execution.submit(message(target, 'before'))

      yield* Deferred.await(first)

      const since = (yield* store.read(target)).at(-1)?.sequence ?? 0

      const { runId } =
        (yield* store.read(target)).findLast((event) => event._tag === 'InputAccepted') ?? {}

      yield* execution.cancel(target, yield* Effect.fromNullishOr(runId))

      yield* execution.submit(message(target, 'again'))

      yield* Deferred.await(second)

      expect(yield* execution.stopMember(target, since)).toBe('Continued')
      expect(execution.agentBusy(target)).toBe(true)
      expect(tagged(yield* store.read(target), 'RunCancelled')).toHaveLength(1)
    }),
  ))

test('a user message that an earlier stop left queued is stopped again', () =>
  run(
    Effect.gen(function* () {
      const { serve, store, target } = yield* waitingTeam
      const { stop } = yield* serve()

      yield* stop(target)

      yield* store.append(target, {
        _tag: 'InputQueued',
        inputId: InputId.make('mention'),
        text: 'Look at this.',
        delivery: 'Interrupt',
        mentions: [],
        attachments: [],
      })

      expect(resultsOf(yield* stop(target))).toEqual({ [target]: 'Stopped' })
      expect((yield* store.read(target)).at(-1)).toMatchObject({ _tag: 'RunCancelled' })
      expect(resultsOf(yield* stop(target))).toEqual({ [target]: 'AlreadyStopped' })
    }),
  ))

test('a failed withdrawal still stops the members and marks the answer as incomplete', () =>
  timed(
    Effect.gen(function* () {
      const { early, source, sql, startPeer, target, teamStop } = yield* openedTeam

      yield* startPeer(early, 1)

      yield* sql`
        CREATE TRIGGER failing_withdrawal BEFORE UPDATE OF retired ON board_invitations
        BEGIN SELECT RAISE(ABORT, 'The database is busy'); END
      `

      const stop = yield* teamStop(() => Effect.succeed('Stopped'))
      const one = yield* teamStop(() => Effect.die('The agent has no thread'), early)
      const stopping = yield* Effect.forkChild(Effect.all([stop, one], { concurrency: 2 }))

      yield* TestClock.adjust('5 seconds')

      const [answer, unstarted] = yield* Fiber.join(stopping)

      expect(unstarted).toEqual({ members: [], complete: false })
      expect(answer.complete).toBe(false)
      expect(resultsOf(answer)).toEqual({ [source]: 'Stopped', [target]: 'Stopped' })
    }),
  ))

test('a message sent after the stop began keeps its new run', () =>
  run(
    Effect.gen(function* () {
      const { serve, store, target } = yield* waitingTeam
      const entered = yield* Deferred.make<void>()
      const { execution } = yield* serve(new Map([[target, [() => hold(entered)]]]))
      const since = (yield* store.read(target)).at(-1)?.sequence ?? 0

      yield* execution.submit(message(target, 'later'))

      yield* Deferred.await(entered)

      expect(yield* execution.stopMember(target, since)).toBe('Continued')
      expect(execution.agentBusy(target)).toBe(true)
      expect(tagged(yield* store.read(target), 'RunCancelled')).toEqual([])
    }),
  ))

test('approved agents never start after the stop, also when a member starts them during it', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { early, late, serve, source, sql, startPeer, store, target, teamStop } = team

      yield* startPeer(early, 1)

      const stop = yield* teamStop((id) =>
        id === source
          ? startPeer(late, 2).pipe(Effect.orDie, Effect.as('Stopped'))
          : Effect.succeed('AlreadyStopped'),
      )

      expect(resultsOf(yield* stop)).toEqual({
        [early]: 'Stopped',
        [late]: 'Stopped',
        [source]: 'Stopped',
        [target]: 'AlreadyStopped',
      })

      const { provider } = yield* serve()

      const closed = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length === 2,
      )

      expect(tagged(closed, 'ThreadRequestClosed').map(({ status }) => status)).toEqual([
        'unavailable',
        'unavailable',
      ])

      expect(yield* sql`SELECT id FROM threads WHERE id IN (${early}, ${late})`).toEqual([])
      expect(provider.requests).toEqual([])
    }),
  ))

test.each([
  ['fails', Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))],
  ['breaks', Effect.die('broken')],
  ['never answers', Effect.never],
] as const)('a member whose stop %s is unconfirmed and hides no other result', (_, failure) =>
  timed(
    Effect.gen(function* () {
      const { source, target, teamStop } = yield* openedTeam
      const entered = yield* Deferred.make<void>()

      const stop = yield* teamStop((id) =>
        id === target
          ? Effect.andThen(Deferred.succeed(entered, undefined), failure)
          : Effect.succeed('Stopped'),
      )

      const stopping = yield* Effect.forkChild(stop)

      yield* Deferred.await(entered)

      yield* TestClock.adjust('15 seconds')

      expect(resultsOf(yield* Fiber.join(stopping))).toEqual({
        [source]: 'Stopped',
        [target]: 'Unconfirmed',
      })
    }),
  ),
)

test('a stopped owner keeps its task and shows as stopped, even with a scheduled resume', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { asSource, board, opened, plan, serve, source, sql, store } = team
      const { revision } = opened
      const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] } as const

      yield* asSource(board.mutate(plan('create'), { revision, action: create }))

      const { task } = yield* asSource(
        board.mutate(plan('claim'), { revision: revision + 1, action: { _tag: 'Claim' } }),
      )

      const paused = yield* store.append(source, {
        _tag: 'RunPaused',
        runId: plan('pause').runId,
        reason: 'UsageLimitReached',
        message: 'Limited.',
      })

      const job = JSON.stringify({ stopSequence: paused.sequence })
      const stopped = sql`SELECT task FROM board_stopped_tasks`.values

      yield* sql`INSERT INTO thread_quota_resumes (thread_id, job) VALUES (${source}, ${job})`

      expect(yield* stopped).toEqual([])

      const { stop } = yield* serve()

      yield* stop()

      expect(yield* stopped).toEqual([[task]])
      expect(yield* sql`SELECT owner FROM board_tasks`.values).toEqual([[source]])
    }),
  ))

test('an open Board shows an owner that only waited as soon as the stop ends its wait', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { asSource, board, group, opened, plan, project, room, serve, source, store } = team
      const { revision } = opened
      const { runId } = plan('watch')
      const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] } as const

      yield* asSource(board.mutate(plan('create'), { revision, action: create }))

      yield* asSource(
        board.mutate(plan('claim'), { revision: revision + 1, action: { _tag: 'Claim' } }),
      )

      yield* team.watch(source, runId, 901)

      yield* store.append(source, ended(runId))

      const { rooms, stop } = yield* serve()
      const reader = { project, group, room, member: team.target }
      const pull = yield* Stream.toPull(rooms.watchBoard(reader))

      expect(yield* pull).toMatchObject([{ open: [{ state: { _tag: 'Claimed' } }], attention: [] }])

      yield* stop(source)

      const last = yield* rooms.watchBoard(reader).pipe(
        Stream.filter((frame) => frame._tag === 'Opened' && frame.open[0]?.stopped !== undefined),
        Stream.runHead,
      )

      expect(yield* pull).toMatchObject([
        {
          open: [{ stopped: 'ByUser', state: { _tag: 'Suspended', member: source } }],
          attention: [],
        },
      ])

      expect(last).toMatchObject({ _tag: 'Some' })
      expect(rooms.summaries[0]?.board?.attention).toEqual([])
    }),
  ))

test('a group without a Board refuses the team stop', () =>
  run(
    Effect.gen(function* () {
      const { project, group, room, sql } = yield* directedBoard

      const { stop } = yield* makeTeamStop(sql, {
        changes: makeThreadChanges(),
        stopMember: () => Effect.die('No member may stop'),
      })

      expect(yield* Effect.flip(stop({ project, group, room }))).toMatchObject({ reason: 'Off' })
    }),
  ))
