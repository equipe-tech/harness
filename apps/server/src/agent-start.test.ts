import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { TraceLine } from '@harness/contracts/server-trace'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Option,
  Schema,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'

import {
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { branchCandidates } from './branch-candidates.ts'
import { git, localBranches } from './git-checkout.ts'
import { remoteBranch } from './remote-base.ts'
import { trackRequest } from './request-delivery.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import { pollUntil, resultOf, run } from './scenario.test-utils.ts'
import { makeServerTrace } from './server-trace.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'
import { commit, placement, restart } from './worktree-placement.fixture.ts'

const start = (id: string, options: Record<string, string>) =>
  toolCall('start_thread', id, { title: id, task: 'Work on ' + id, checkout: 'new', ...options })

const receipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ request: InputId, thread: ThreadId, status: Schema.String }),
  ),
)

const completed = (request: ModelRequest, call: string) => {
  const outcome = resultOf(request, call)?.outcome

  return outcome?._tag === 'Completed' ? outcome.content : JSON.stringify(outcome)
}

const ended = (events: ReadonlyArray<ThreadEvent>) =>
  events.some((event) => event._tag === 'RunEnded')

const closed = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter((event) => event._tag === 'ThreadRequestClosed')

const unknown = (name: string) =>
  `No local or remote-tracking branch is named "${name}". Set base to an existing branch such as origin/next. If the branch is new on a remote, run git fetch first. No thread was started.`

const publishedProject = Effect.gen(function* () {
  const pair = yield* projectPair
  const { directory, project } = pair
  const origin = join(directory, 'origin.git')

  yield* git(project, ['init', '--quiet', '--initial-branch=next'])

  yield* git(project, [...commit, '--quiet', '--allow-empty', '-m', 'Seed'])

  yield* git(project, ['init', '--quiet', '--bare', origin])

  yield* git(project, ['remote', 'add', 'origin', origin])

  yield* git(project, ['push', '--quiet', 'origin', 'next', 'next:gone'])

  const local = yield* git(project, ['rev-parse', 'next'])

  const serve = (
    script: ReadonlyArray<(request: ModelRequest) => Stream.Stream<ProviderEvent>>,
    afterCheck?: Effect.Effect<void>,
  ) => {
    const provider = scriptedProvider(
      Array.from({ length: 12 }, () => (request: ModelRequest) => {
        const turn = provider.requests.filter(({ threadId }) => threadId === pair.source).length

        return request.threadId === pair.source ? (script[turn - 1] ?? stop)(request) : stop()
      }),
    )

    return requestServer(
      pair.database,
      directory,
      provider,
      () => join(directory, 'worktrees'),
      afterCheck,
    ).pipe(Effect.map((server) => ({ ...server, provider })))
  }

  return { ...pair, origin, local, serve }
})

test('starts threads from a remote branch that is ahead of the local and cached branches', () =>
  run(
    Effect.gen(function* () {
      const { source, project, local, serve } = yield* publishedProject

      yield* git(project, [...commit, '--quiet', '--allow-empty', '-m', 'Ahead'])

      const ahead = yield* git(project, ['rev-parse', 'next'])

      yield* git(project, ['push', '--quiet', 'origin', 'next'])

      yield* git(project, ['reset', '--quiet', '--hard', local])

      yield* git(project, ['update-ref', 'refs/remotes/origin/next', local])

      const { execution, store, catalog, provider } = yield* serve([
        () =>
          Stream.make(
            start('sync', { base: 'origin/next', branch: 'fix/sync' }),
            start('waits', { base: 'origin/next', branch: 'feat/waits' }),
            responseEnded('ToolUse'),
          ),
      ])

      yield* execution.submit({ id: source, inputId: InputId.make('ask'), text: 'Start both.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => ended(history) && closed(history).length === 2,
      )

      expect(closed(events)).toMatchObject([{ status: 'completed' }, { status: 'completed' }])

      const sent = provider.requests.filter(({ threadId }) => threadId === source)[1]

      for (const [call, branch] of [
        ['sync', 'fix/sync'],
        ['waits', 'feat/waits'],
      ] as const) {
        const { thread } = receipt(completed(sent ?? provider.requestAt(1), call))
        const { cwd } = Option.getOrThrow(yield* catalog.find(thread))

        expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(ahead)
        expect(yield* git(cwd, ['branch', '--show-current'])).toBe(branch)
      }

      expect(yield* git(project, ['rev-parse', 'next'])).toBe(local)
    }),
  ))

test('refuses a start that cannot work at the call and records no request', () =>
  run(
    Effect.gen(function* () {
      const { source, project, serve } = yield* publishedProject

      yield* git(project, ['branch', 'fix/taken'])

      yield* git(project, ['remote', 'set-head', 'origin', 'next'])

      const { execution, store, provider } = yield* serve([
        () =>
          Stream.make(
            start('base', { base: 'mian' }),
            start('remote-base', { base: 'origin/mian' }),
            start('invalid', { base: 'next', branch: 'fix/a..b' }),
            start('taken', { base: 'next', branch: 'fix/taken' }),
            start('nested', { base: 'next', branch: 'fix/taken/more' }),
            start('model', { base: 'next', model: 'missing' }),
            start('current-model', { checkout: 'current', model: 'missing' }),
            responseEnded('ToolUse'),
          ),
      ])

      yield* execution.submit({ id: source, inputId: InputId.make('ask'), text: 'Start.' })

      const events = yield* pollUntil(store.read(source), ended)
      const refusal = (call: string) => resultOf(provider.requestAt(1), call)?.outcome

      expect(refusal('base')).toMatchObject({ _tag: 'Failed', message: unknown('mian') })

      expect(refusal('remote-base')).toMatchObject({
        _tag: 'Failed',
        message: unknown('origin/mian'),
      })

      expect(refusal('invalid')).toMatchObject({
        _tag: 'Failed',
        message:
          '"fix/a..b" is not a valid branch name. Pass a name such as fix/login-form or omit branch. No thread was started.',
      })

      expect(refusal('taken')).toMatchObject({
        _tag: 'Failed',
        message:
          'Branch "fix/taken" conflicts with an existing branch. Pass another name or omit branch. No thread was started.',
      })

      expect(refusal('nested')).toMatchObject({ _tag: 'Failed' })

      for (const call of ['model', 'current-model']) {
        expect(refusal(call)).toMatchObject({
          _tag: 'Failed',
          message: 'No model has the ID missing. Set model to one of: stub. No thread was started.',
        })
      }

      expect(events.filter((event) => event._tag === 'ThreadRequested')).toEqual([])
    }),
  ))

test('a start that fails after its receipt tells the sender and the log why', () => {
  const logs: Array<unknown> = []
  const logger = Logger.make(({ message }) => logs.push(message))

  return run(
    Effect.gen(function* () {
      const { source, origin, project, policy, serve } = yield* publishedProject

      yield* git(origin, ['update-ref', '-d', 'refs/heads/gone'])

      const { execution, store, catalog, provider } = yield* serve([
        () =>
          Stream.make(
            start('late', { base: 'origin/gone', branch: 'fix/late' }),
            responseEnded('ToolUse'),
          ),
        (request) =>
          Stream.make(
            toolCall('wait_thread', 'join', {
              request: receipt(completed(request, 'late')).request,
            }),
            responseEnded('ToolUse'),
          ),
        (request) =>
          Stream.make(
            toolCall('exec', 'check', {
              code: `text(await tools.thread_status({threads:["${receipt(completed(request, 'late')).thread}"]}))`,
            }),
            responseEnded('ToolUse'),
          ),
      ])

      yield* execution.submit({ id: source, inputId: InputId.make('ask'), text: 'Start.' })

      const events = yield* pollUntil(store.read(source), ended)
      const { request, thread } = receipt(completed(provider.requestAt(1), 'late'))
      const reason = 'The base branch is not on its remote.'

      expect(completed(provider.requestAt(1), 'late')).toContain(
        'does not confirm that the thread started',
      )

      expect(closed(events)).toMatchObject([
        { request, status: 'failed', reason: 'RemoteBranchMissing' },
      ])

      expect(completed(provider.requestAt(2), 'join')).toBe(
        JSON.stringify({ thread, request, status: 'failed', reason }),
      )

      expect(completed(provider.requestAt(3), 'check')).toContain(
        JSON.stringify({
          threads: [
            {
              id: thread,
              status: 'Unavailable',
              requests: [{ request, status: 'failed', reason }],
            },
          ],
        }),
      )

      expect(logs).toContainEqual([
        'A thread request closed without a result.',
        {
          threadId: source,
          request,
          target: thread,
          status: 'failed',
          reason: 'RemoteBranchMissing',
        },
      ])

      expect(yield* catalog.find(thread)).toEqual(Option.none())
      expect((yield* policy.get(project)).groups).toEqual([])
      expect((yield* localBranches(project)).toSorted()).toEqual(['next'])
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
})

const remoteCheckout = {
  _tag: 'NewWorktree',
  base: 'origin/main',
  fromRemote: true,
  source: { remote: 'origin', branch: 'main' },
} as const

const decodeTrace = Schema.decodeUnknownSync(TraceLine)

type FetchBase = Parameters<typeof makeRequestTracker>[3]['fetchBase']

const trackedStarts = Effect.fnUntraced(function* (
  fetchBase: FetchBase,
  failure: WorkspaceError['reason'] = 'BranchMissing',
) {
  const { database, source, project, policy, allow } = yield* projectPair
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const placed: Array<ThreadId> = []

  const { active, register, cancel } = yield* makeRequestTracker(database, store, policy, {
    changes: makeThreadChanges(),
    agentBusy: () => false,
    fetchBase,
    place: (target) =>
      Effect.suspend(() => {
        placed.push(target)

        return Effect.fail(new WorkspaceError({ reason: failure }))
      }),
    cancelAgent: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
    submitAgent: () => Effect.die('Unexpected submission'),
    resumeAcceptedAgent: () => Effect.die('Unexpected input recovery'),
    resumeAgent: () => Effect.die('Unexpected wake'),
  })

  const submit = Effect.fnUntraced(function* (id: string) {
    const request = InputId.make(id)

    const intent = yield* store.append(source, {
      _tag: 'ThreadRequested',
      runId: RunId.make('sending'),
      toolCallId: ToolCallId.make(id),
      target: ThreadId.make('new-' + id),
      request,
      text: id,
      notify: false,
      title: id,
      create: {
        inputId: request,
        project,
        checkout: {
          ...remoteCheckout,
          base: 'origin/next',
          source: { remote: 'origin', branch: 'next' },
        },
        text: id,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      },
    })

    if (intent._tag !== 'ThreadRequested') {
      return yield* Effect.die('Missing request')
    }

    const entry = trackRequest(source, project, intent, false)

    register(entry)

    return entry
  })

  const settled = pollUntil(
    Effect.sync(() => active.size),
    (size) => size === 0,
  )

  const closures = Effect.map(store.read(source), closed)

  return { source, allow, placed, submit, cancel, settled, closures }
})

test('slow fetches block neither a cancellation nor another start', () =>
  run(
    Effect.gen(function* () {
      const { submit, cancel, closures } = yield* trackedStarts((_, { text }) =>
        text === 'fast' ? Effect.succeedNone : Effect.never,
      )

      const first = yield* submit('one')

      yield* Effect.forEach(['two', 'three', 'four'], submit)

      yield* submit('fast')

      yield* pollUntil(closures, (events) => events.length === 1)

      expect(yield* first.gate.withPermit(cancel(first))).toBe('withdrawn')

      expect(yield* closures).toMatchObject([
        { request: 'fast', status: 'failed', reason: 'BranchMissing' },
        { request: 'one', status: 'cancelled' },
      ])
    }),
  ))

test('a cancellation stops a fetch that never answers and settles the request once', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()

      const { submit, cancel, closures, settled, placed } = yield* trackedStarts(() =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
        ),
      )

      const entry = yield* submit('one')

      yield* Deferred.await(entered)

      expect(yield* entry.gate.withPermit(cancel(entry))).toBe('withdrawn')

      yield* Deferred.await(stopped)

      yield* settled

      expect(placed).toEqual([])

      const events = yield* closures

      expect(events).toMatchObject([{ request: 'one', status: 'cancelled' }])
      expect(events[0]).not.toHaveProperty('reason')
    }),
  ))

test('a fetch that succeeds after its request was cancelled places nothing', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const returned = yield* Deferred.make<void>()

      const { submit, cancel, closures, settled, placed } = yield* trackedStarts(() =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Deferred.succeed(returned, undefined)),
          Effect.as(Option.some('commit')),
          Effect.uninterruptible,
        ),
      )

      const entry = yield* submit('one')

      yield* Deferred.await(entered)

      expect(yield* entry.gate.withPermit(cancel(entry))).toBe('withdrawn')

      yield* Deferred.succeed(release, undefined)

      yield* Deferred.await(returned)

      yield* settled

      expect(placed).toEqual([])

      const events = yield* closures

      expect(events).toMatchObject([{ request: 'one', status: 'cancelled' }])
      expect(events[0]).not.toHaveProperty('reason')
    }),
  ))

test('a fetch that ends after coordination is turned off does not update the tracking branch', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const updates: Array<string> = []

      const { submit, allow, closures, settled, placed } = yield* trackedStarts(
        (target, _, publish = (update) => update) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(publish(Effect.sync(() => updates.push(target)))),
            Effect.as(Option.some('commit')),
          ),
      )

      yield* submit('one')

      yield* Deferred.await(entered)

      yield* allow(false)

      yield* Deferred.succeed(release, undefined)

      yield* settled

      expect(updates).toEqual([])
      expect(placed).toEqual([])

      expect(yield* closures).toMatchObject([
        { request: 'one', status: 'unavailable', reason: 'Unauthorized' },
      ])
    }),
  ))

test('runs at most eight fetches at once', () =>
  run(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      let running = 0
      let most = 0

      const { submit, settled, placed } = yield* trackedStarts(() =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            running++

            most = Math.max(most, running)
          }),
          () => Effect.as(Deferred.await(release), Option.some('commit')),
          () => Effect.sync(() => running--),
        ),
      )

      yield* Effect.forEach(
        Array.from({ length: 12 }, (_, index) => 'start-' + index),
        submit,
      )

      yield* pollUntil(
        Effect.sync(() => running),
        (count) => count === 8,
      )

      yield* Deferred.succeed(release, undefined)

      yield* settled

      expect(most).toBe(8)
      expect(placed).toHaveLength(12)
    }),
  ))

test('the server trace keeps a failed request that took no time', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = join(yield* fs.makeTempDirectoryScoped(), 'trace.ndjson')

      const source = yield* Effect.gen(function* () {
        const { tracer } = yield* makeServerTrace(file)

        const { submit, settled, source } = yield* trackedStarts(
          () => Effect.succeedNone,
          'RemoteMissing',
        ).pipe(Effect.withTracer(tracer))

        yield* submit('one')

        yield* TestClock.withLive(settled)

        return source
      }).pipe(Effect.scoped)

      const spans = (yield* fs.readFileString(file))
        .split('\n')
        .filter((line) => line.includes('"ThreadRequest.failed"'))
        .map((line) => decodeTrace(line))

      expect(spans).toMatchObject([
        {
          _tag: 'Span',
          status: 'Failed',
          durationMs: 0,
          attributes: {
            threadId: source,
            request: 'one',
            target: 'new-one',
            status: 'failed',
            reason: 'RemoteMissing',
          },
        },
      ])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a request is not saved when coordination is turned off during the check', () =>
  run(
    Effect.gen(function* () {
      const { source, allow, serve } = yield* publishedProject

      const { execution, store, provider } = yield* serve(
        [() => Stream.make(start('late', { base: 'next' }), responseEnded('ToolUse'))],
        allow(false),
      )

      yield* execution.submit({ id: source, inputId: InputId.make('ask'), text: 'Start.' })

      const events = yield* pollUntil(store.read(source), ended)

      expect(events.filter((event) => event._tag === 'ThreadRequested')).toEqual([])

      expect(
        events.filter((event) => event._tag === 'ToolCallFinished').map(({ outcome }) => outcome),
      ).toMatchObject([{ _tag: 'Failed' }])

      expect(provider.requests.every(({ threadId }) => threadId === source)).toBe(true)
    }),
  ))

test('a restart delivers a saved start without fetching its base again', () =>
  run(
    Effect.gen(function* () {
      const { source, origin, project, database, directory, serve } = yield* publishedProject
      const request = InputId.make('saved')
      const target = ThreadId.make('recipient')

      const create = {
        inputId: request,
        project,
        checkout: {
          ...remoteCheckout,
          base: 'origin/next',
          source: { remote: 'origin', branch: 'next' },
        },
        text: 'Continue.',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      } as const

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { creation } = yield* serve([])

          yield* creation.placeAgent(target, create, 'Saved', source)
        }),
      )

      yield* ThreadStore.use((store) =>
        store.append(source, {
          _tag: 'ThreadRequested',
          runId: RunId.make('sending'),
          toolCallId: ToolCallId.make('saved'),
          target,
          request,
          text: 'Continue.',
          notify: false,
          title: 'Saved',
          create,
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const tracked = git(project, ['rev-parse', 'refs/remotes/origin/next'])
      const before = yield* tracked
      const clone = join(directory, 'clone')

      yield* git(project, ['clone', '--quiet', '--branch', 'next', origin, clone])

      yield* git(clone, [...commit, '--quiet', '--allow-empty', '-m', 'Ahead'])

      yield* git(clone, ['push', '--quiet', 'origin', 'next'])

      const { store } = yield* serve([])

      const events = yield* pollUntil(store.read(source), (history) => closed(history).length > 0)

      expect(closed(events)).toMatchObject([{ request, status: 'completed' }])

      expect(
        (yield* store.read(target)).filter((event) => event._tag === 'InputAccepted'),
      ).toMatchObject([{ inputId: request }])

      expect(yield* tracked).toBe(before)
    }),
  ))

test('an offline restart recovers the worktree that a stopped start left behind', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, request, source, threads, root, fs } = scenario
      const target = ThreadId.make('recipient')

      const input = {
        ...request,
        checkout: { ...remoteCheckout, name: 'fix/late' },
      }

      const reserved = yield* threads.starts.reserveAgent(target, input)

      if (reserved._tag !== 'Start') {
        return yield* Effect.die('Expected a new reservation')
      }

      const token = 'harness-placement-' + reserved.allocation

      yield* git(project, ['remote', 'add', 'origin', join(project, 'offline.git')])

      yield* git(project, [
        'update-ref',
        '--create-reflog',
        '-m',
        token,
        'refs/heads/fix/late',
        yield* git(project, ['rev-parse', 'main']),
        '',
      ])

      yield* git(project, [
        'worktree',
        'add',
        '--quiet',
        '--lock',
        '--reason',
        token,
        join(yield* fs.realPath(root), reserved.allocation),
        'fix/late',
      ])

      const creation = yield* restart(scenario)
      const base = yield* Effect.exit(creation.fetchAgentBase(target, input))

      expect(base).toEqual(Exit.succeed(Option.none()))

      yield* creation.placeAgent(target, input, 'Review', source, base)

      const { cwd } = Option.getOrThrow(yield* threads.find(target))

      expect(yield* git(cwd, ['branch', '--show-current'])).toBe('fix/late')
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('locked')
    }),
  ))

test('keeps the remote branch of the call when a local branch with its name appears later', () =>
  run(
    Effect.gen(function* () {
      const { creation, project, request, source, threads } = yield* placement()
      const target = ThreadId.make('recipient')

      yield* git(project, ['remote', 'add', 'origin', project])

      yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'main'])

      const wanted = yield* git(project, ['rev-parse', 'main'])

      const checked = yield* creation.checkAgent({
        ...request,
        checkout: { _tag: 'NewWorktree', base: 'origin/main' },
      })

      yield* git(project, ['switch', '--quiet', '-c', 'other'])

      yield* git(project, [...commit, '--quiet', '--allow-empty', '-m', 'Other'])

      yield* git(project, ['update-ref', 'refs/remotes/origin/other', 'other'])

      yield* git(project, ['branch', '--quiet', 'origin/main', 'other'])

      yield* git(project, ['branch', '--quiet', '--set-upstream-to=origin/other', 'origin/main'])

      const base = yield* Effect.exit(creation.fetchAgentBase(target, checked))

      yield* creation.placeAgent(target, checked, 'Review', source, base)

      const { cwd } = Option.getOrThrow(yield* threads.find(target))

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(wanted)
    }),
  ))

test('keeps the remote of the call when another remote with a longer name appears later', () =>
  run(
    Effect.gen(function* () {
      const { creation, project, request } = yield* placement()
      const target = ThreadId.make('recipient')
      const other = join(project, 'other')

      yield* git(project, ['branch', 'fork/feature'])

      yield* git(project, ['remote', 'add', 'team', project])

      yield* git(project, ['update-ref', 'refs/remotes/team/fork/feature', 'main'])

      const checked = yield* creation.checkAgent({
        ...request,
        checkout: { _tag: 'NewWorktree', base: 'team/fork/feature' },
      })

      yield* git(project, ['init', '--quiet', '--initial-branch=feature', other])

      yield* git(other, [...commit, '--quiet', '--allow-empty', '-m', 'Other'])

      yield* git(project, ['config', 'remote.team/fork.url', other])

      yield* git(project, [
        'config',
        'remote.team/fork.fetch',
        '+refs/heads/*:refs/remotes/team/fork/*',
      ])

      expect((yield* git(project, ['remote'])).split('\n').toSorted()).toEqual([
        'team',
        'team/fork',
      ])

      expect(yield* creation.fetchAgentBase(target, checked)).toEqual(
        Option.some(yield* git(project, ['rev-parse', 'main'])),
      )

      yield* git(project, ['remote', 'remove', 'team'])

      expect((yield* creation.fetchAgentBase(target, checked).pipe(Effect.flip)).reason).toBe(
        'RemoteMissing',
      )
    }),
  ))

test('asks for a branch when existing branches block every automatic name', () =>
  run(
    Effect.gen(function* () {
      const { creation, project, request } = yield* placement()

      yield* git(project, ['branch', 'harness'])

      const refusal = yield* creation
        .checkAgent({ ...request, checkout: { _tag: 'NewWorktree', base: 'main' } })
        .pipe(Effect.flip)

      expect(refusal.message).toBe(
        'Existing branches block every automatic branch name. Pass branch with a name such as fix/login-form. No thread was started.',
      )

      const taken = ['fix/a', ...Array.from({ length: 49 }, (_, index) => 'fix/a-' + (index + 2))]

      const exhausted = yield* branchCandidates({ automaticName: 'fix/a', branches: taken }).pipe(
        Effect.flip,
      )

      expect(exhausted._tag).toBe('BranchNameConflict')
    }),
  ))

test('a restart without a network does not fetch the base of a thread that already exists', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { creation, project, request, source } = scenario
      const target = ThreadId.make('recipient')
      const input = { ...request, checkout: remoteCheckout }

      yield* git(project, ['remote', 'add', 'origin', project])

      yield* creation.placeAgent(target, input, 'Review', source)

      yield* git(project, ['remote', 'set-url', 'origin', join(project, 'offline.git')])

      const { fetchAgentBase } = yield* restart(scenario)

      expect(yield* fetchAgentBase(target, input)).toEqual(Option.none())

      expect((yield* fetchAgentBase(ThreadId.make('new'), input).pipe(Effect.flip)).reason).toBe(
        'RemoteUnavailable',
      )
    }),
  ))

test('a local branch wins over a remote branch with the same name, as in Git', () =>
  run(
    Effect.gen(function* () {
      const { creation, project, request } = yield* placement()
      const checkout = { _tag: 'NewWorktree', base: 'origin/main' } as const

      yield* git(project, ['remote', 'add', 'origin', project])

      yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'main'])

      const check = creation.checkAgent({ ...request, checkout })

      expect((yield* check).checkout).toEqual(remoteCheckout)

      yield* git(project, ['branch', 'origin/main'])

      expect((yield* check).checkout).toEqual(checkout)
    }),
  ))

test('finds the remote of a branch by its longest matching name', () => {
  const remotes = new Map([
    ['team', null],
    ['team/fork', null],
    ['origin', null],
  ])

  expect(remoteBranch('team/fork/feature/login', remotes)).toEqual({
    remote: 'team/fork',
    branch: 'feature/login',
  })

  expect(remoteBranch('team/login', remotes)).toEqual({ remote: 'team', branch: 'login' })
  expect(remoteBranch('originals/login', remotes)).toBeUndefined()
})
