import { savedWatches } from '@harness/agent-loop/background-waits'
import type { BoardStart } from '@harness/contracts/board'
import type { StoppedTeam } from '@harness/contracts/board-view'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { startedInput } from './scenario.test-utils.ts'
import { approveTeam, directedBoard } from './team-board.fixture.ts'
import { makeTeamStop } from './team-stop.ts'
import { makeThreadChanges } from './thread-changes.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

export const openedTeam = Effect.gen(function* () {
  const team = yield* directedBoard
  const { asSource, board, database, directory, group, plan, project, room, sql } = team
  const opened = yield* asSource(approveTeam(team, plan('open')))
  const watches = savedWatches(sql)

  const watch = (threadId: ThreadId, runId: RunId, id: number) =>
    watches.save({
      threadId,
      runId,
      id,
      name: 'Checks',
      watch: {
        target: { kind: 'check', command: 'false', interval: 60 },
        startedAt: 1,
        deadline: 4_000_000_000_000,
      },
    })

  const pass = (threadId: ThreadId, id: number) =>
    watches.settle(threadId, id, { result: 'met', output: '', exitCode: 0, finishedAt: 2 })

  const serve = Effect.fnUntraced(function* (
    turns: ReadonlyMap<ThreadId, ReadonlyArray<Turn>> = new Map(),
  ) {
    const provider = conversation(turns)

    const server = yield* requestServer(
      database,
      directory,
      provider,
      undefined,
      undefined,
      undefined,
      { teamPlanning: true },
    )

    const stop = (member?: ThreadId) =>
      server.teamStop.stop({ project, group, room, ...(member && { member }) })

    return { ...server, provider, stop }
  })

  const early = ThreadId.make('early')
  const late = ThreadId.make('late')

  const startPeer = (peer: ThreadId, revision: number) => {
    const title = 'Agent ' + peer
    const command: BoardStart = { revision, peers: [{ title, task: 'Help', checkout: 'current' }] }

    return asSource(
      board.startPeers(plan('start-' + peer), command, true, {
        command,
        placements: [
          {
            target: peer,
            title,
            create: {
              inputId: InputId.make('invitation:' + peer),
              project,
              group,
              text: 'Help',
              checkout: { _tag: 'Current' },
              model: 'stub',
              thinking: 'low',
              speed: 'standard',
            },
          },
        ],
      }),
    ).pipe(
      Effect.filterOrFail(
        ({ _tag }) => _tag === 'Saved',
        ({ _tag }) => new Error(_tag),
      ),
    )
  }

  const teamStop = (stopMember: ThreadExecution['Service']['stopMember'], member?: ThreadId) =>
    Effect.map(makeTeamStop(sql, { changes: makeThreadChanges(), stopMember }), ({ stop }) =>
      stop({ project, group, room, ...(member && { member }) }),
    )

  return { ...team, opened, watch, pass, serve, early, late, startPeer, teamStop }
})

export const waitingTeam = Effect.gen(function* () {
  const team = yield* openedTeam
  const { plan, source, store, target, watch } = team
  const { runId } = plan('wait')
  const helping = RunId.make('helping')

  yield* watch(source, runId, 901)

  yield* store.append(source, ended(runId))

  yield* store.appendBatch(target, startedInput(InputId.make('help'), helping))

  yield* watch(target, helping, 902)

  yield* store.append(target, ended(helping))

  return team
})

export const resultsOf = ({ members }: StoppedTeam) =>
  Object.fromEntries(members.map(({ thread, result }) => [thread, result]))
