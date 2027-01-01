import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Option } from 'effect'

import { accepted, queued } from './agent-delivery.fixture.ts'
import { git } from './git-checkout.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { createThread, reply, run, tagged } from './scenario.test-utils.ts'
import { directedBoard, goal } from './team-board.fixture.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { sent } from './thread-requests.events.fixture.ts'
import { projectPair, requestServer, scripted } from './thread-requests.fixture.ts'
import { commit } from './worktree-placement.fixture.ts'

const { inputId: request, text } = queued
const denied = { status: 'unavailable', reason: 'Unauthorized' } as const
const invalid = { status: 'failed', reason: 'InvalidSettings' } as const

test.each([
  { stage: 'before fetch', explicit: false, steps: [], outcome: denied, allocations: [] },
  { stage: 'during fetch', explicit: true, steps: ['fetch'], outcome: denied, allocations: [] },
  {
    stage: 'after fetch',
    explicit: false,
    steps: ['fetch', 'publish'],
    outcome: denied,
    allocations: [],
  },
  {
    stage: 'during placement',
    explicit: true,
    steps: ['fetch', 'publish', 'place'],
    outcome: denied,
    allocations: [],
  },
  {
    stage: 'no Board',
    explicit: false,
    steps: ['fetch', 'publish', 'place'],
    outcome: invalid,
    allocations: [['new']],
  },
])(
  'checks admission for a recorded start on replay: $stage',
  ({ stage, explicit, steps, outcome, allocations }) =>
    run(
      Effect.gen(function* () {
        const team = yield* directedBoard

        const { database, project, store, policy, group, asSource, board, plan, direction, sql } =
          team

        const { creation, execution, catalog } = yield* team.server()
        const source = explicit ? yield* createThread(database, project) : team.target
        const target = ThreadId.make('new')
        const start = sent(RunId.make('sending'), target, 'review', false)

        const intent = yield* store.append(source, {
          ...start,
          create: {
            inputId: start.request,
            project,
            checkout: { _tag: 'NewWorktree', base: 'origin/main', fromRemote: true },
            text: start.text,
            model: stage === 'no Board' ? 'unknown' : 'stub',
            thinking: 'low',
            speed: 'standard',
            ...(explicit && { group }),
          },
        })

        if (intent._tag !== 'ThreadRequested') {
          return yield* Effect.die('Missing request')
        }

        const entry = trackRequest(source, project, intent, true)
        const calls: Array<string> = []
        const record = (step: string) => Effect.sync(() => calls.push(step))

        const open = (at: string) =>
          stage === at
            ? asSource(board.open(plan('open'), goal, direction)).pipe(Effect.orDie)
            : Effect.void

        const { prefetch, reconcile } = makeRequestDelivery(store, policy, {
          ...execution,
          fetchBase: (_, __, publish = (update) => update) =>
            record('fetch').pipe(
              Effect.andThen(open('during fetch')),
              Effect.andThen(publish(record('publish'))),
              Effect.as(Option.none<string>()),
            ),
          place: (...args) =>
            record('place').pipe(
              Effect.andThen(open('during placement')),
              Effect.andThen(creation.placeAgent(...args)),
            ),
        })

        yield* open('before fetch')

        yield* prefetch(entry)

        yield* open('after fetch')

        yield* reconcile(entry)

        const closed = tagged(yield* store.read(source), 'ThreadRequestClosed').map(
          ({ status, reason }) => ({ status, reason }),
        )

        expect(calls).toEqual([...steps])
        expect(closed).toEqual([outcome])
        expect(yield* catalog.find(target)).toEqual(Option.none())
        expect(yield* store.read(target)).toEqual([])

        expect(yield* sql`SELECT id FROM agent_thread_starts`.values).toEqual([...allocations])
      }),
    ),
)

test.each([
  { receipt: 'committed', inputs: [InputId.make('review')], outcomes: [] },
  { receipt: 'other origin', inputs: [], outcomes: [denied] },
  { receipt: 'other target', inputs: [], outcomes: [denied] },
  { receipt: 'other source', inputs: [], outcomes: [denied] },
  { receipt: 'archived', inputs: [], outcomes: [denied] },
])(
  'rechecks placement when a Board opens before delivery: $receipt',
  ({ receipt, inputs, outcomes }) =>
    run(
      Effect.gen(function* () {
        const team = yield* directedBoard

        const { database, directory, project, policy, board, asSource, plan, direction, store } =
          team

        const source = team.target
        const target = ThreadId.make('recipient')

        const { creation, execution, catalog } = yield* requestServer(
          database,
          directory,
          scripted(reply('Reviewed')),
          () => join(directory, 'worktrees'),
        )

        yield* git(project, ['init', '-q', '--initial-branch=main'])

        yield* git(project, [...commit, '--allow-empty', '-qm', 'Initial'])

        const start = sent(RunId.make('sending'), target, 'review', false)

        const create = {
          inputId: start.request,
          project,
          checkout: { _tag: 'NewWorktree', base: 'main', fromRemote: true } as const,
          text: start.text,
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }

        const intent = yield* store.append(source, { ...start, create })

        if (intent._tag !== 'ThreadRequested') {
          return yield* Effect.die('Missing request')
        }

        yield* creation.placeAgent(
          receipt === 'other target' ? ThreadId.make('unrelated') : target,
          receipt === 'other origin' ? { ...create, inputId: request } : create,
          undefined,
          receipt === 'other source' ? team.source : source,
          Effect.succeedNone,
        )

        const audience = yield* team.audience

        yield* asSource(board.open(plan('open'), goal, { ...direction, audience }))

        if (receipt === 'archived') {
          yield* catalog.archives.archive(target, 1)
        }

        const entry = trackRequest(source, project, intent, true)

        const { prefetch, reconcile } = makeRequestDelivery(store, policy, {
          ...execution,
          place: creation.placeAgent,
          fetchBase: () => Effect.die('Unexpected fetch for a protected start'),
        })

        yield* prefetch(entry)

        yield* reconcile(entry)

        expect(
          tagged(yield* store.read(target), 'InputQueued').map(({ inputId }) => inputId),
        ).toEqual([...inputs])

        expect(
          tagged(yield* store.read(source), 'ThreadRequestClosed').map(({ status, reason }) => ({
            status,
            reason,
          })),
        ).toEqual([...outcomes])
      }),
    ),
)

test.each([
  { state: 'queued', later: [], delivered: ['submit'] },
  { state: 'accepted', later: [accepted], delivered: ['resume'] },
])(
  'a restart keeps a start request open when its $state input predates a branch switch',
  ({ later, delivered }) =>
    run(
      Effect.gen(function* () {
        const { database, project, policy, source, target } = yield* projectPair
        const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
        const calls: Array<string> = []

        const intent = yield* store.append(source, {
          _tag: 'ThreadRequested',
          runId: RunId.make('sending'),
          toolCallId: ToolCallId.make('start'),
          target,
          request,
          text,
          notify: false,
          title: 'Review',
          create: {
            inputId: request,
            project,
            checkout: { _tag: 'NewWorktree', base: 'main' },
            text,
            model: 'stub',
            thinking: 'low',
            speed: 'standard',
          },
        })

        if (intent._tag !== 'ThreadRequested') {
          return yield* Effect.die('Missing request')
        }

        yield* store.appendBatch(target, [
          { ...queued, origin: { ...queued.origin, thread: source } },
          ...later,
        ])

        const record = (call: string, inputId: string) =>
          Effect.sync(() => {
            expect(inputId).toBe(request)

            calls.push(call)
          })

        const { reconcile } = makeRequestDelivery(store, policy, {
          changes: makeThreadChanges(),
          agentBusy: () => false,
          fetchBase: () => Effect.succeedNone,
          place: () => Effect.fail(new WorkspaceError({ reason: 'InvalidSettings' })),
          submitAgent: (_, [input]) => record('submit', input.inputId),
          resumeAcceptedAgent: (_, inputId) => record('resume', inputId),
          resumeAgent: () => Effect.die('Unexpected wake'),
          cancelAgent: () => Effect.die('Unexpected cancellation'),
        })

        expect(yield* reconcile(trackRequest(source, project, intent, true))).toBe(false)

        expect(calls).toEqual([...delivered])

        const history = yield* store.read(source)

        expect(history.filter((event) => event._tag === 'ThreadRequestClosed')).toEqual([])
      }),
    ),
)
