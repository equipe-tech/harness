import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Logger, Option, Schema, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git, localBranches } from './git-checkout.ts'
import { remoteBranch } from './remote-base.ts'
import { trackRequest } from './request-delivery.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import { pollUntil, resultOf, run } from './scenario.test-utils.ts'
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
  ) => {
    const provider = scriptedProvider(
      Array.from({ length: 12 }, () => (request: ModelRequest) => {
        const turn = provider.requests.filter(({ threadId }) => threadId === pair.source).length

        return request.threadId === pair.source ? (script[turn - 1] ?? stop)(request) : stop()
      }),
    )

    return requestServer(pair.database, directory, provider, () =>
      join(directory, 'worktrees'),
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

      expect(refusal('model')).toMatchObject({
        _tag: 'Failed',
        message: 'No model has the ID missing. Set model to one of: stub. No thread was started.',
      })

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

      expect(completed(provider.requestAt(1), 'late')).toContain('Not started yet.')

      expect(closed(events)).toMatchObject([{ request, status: 'failed', reason: 'RemoteMissing' }])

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
        { threadId: source, request, target: thread, status: 'failed', reason: 'RemoteMissing' },
      ])

      expect(yield* catalog.find(thread)).toEqual(Option.none())
      expect((yield* policy.get(project)).groups).toEqual([])
      expect((yield* localBranches(project)).toSorted()).toEqual(['next'])
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
})

test('slow fetches block neither a cancellation nor another start', () =>
  run(
    Effect.gen(function* () {
      const { database, source, project, policy } = yield* projectPair
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const { register, cancel } = yield* makeRequestTracker(database, store, policy, {
        changes: makeThreadChanges(),
        agentBusy: () => false,
        fetchBase: (_, { text }) => (text === 'fast' ? Effect.succeedNone : Effect.never),
        place: () => Effect.fail(new WorkspaceError({ reason: 'BranchMissing' })),
        cancelAgent: () => Effect.die('Unexpected cancellation'),
        submitAgent: () => Effect.die('Unexpected submission'),
        resumeAcceptedAgent: () => Effect.die('Unexpected input recovery'),
        resumeAgent: () => Effect.die('Unexpected wake'),
      })

      const submit = Effect.fnUntraced(function* (id: string, text: string) {
        const request = InputId.make(id)

        const intent = yield* store.append(source, {
          _tag: 'ThreadRequested',
          runId: RunId.make('sending'),
          toolCallId: ToolCallId.make(id),
          target: ThreadId.make('new-' + id),
          request,
          text,
          notify: false,
          title: id,
          create: {
            inputId: request,
            project,
            checkout: { _tag: 'NewWorktree', base: 'origin/next', fromRemote: true },
            text,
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

      const slow = yield* Effect.forEach(['one', 'two', 'three', 'four'], (id) =>
        submit(id, 'slow'),
      )

      yield* submit('five', 'fast')

      yield* pollUntil(store.read(source), (events) => closed(events).length === 1)

      const [first] = slow

      if (first === undefined) {
        return yield* Effect.die('Missing delivery')
      }

      expect(yield* first.gate.withPermit(cancel(first))).toBe('withdrawn')

      expect(closed(yield* store.read(source))).toMatchObject([
        { request: 'five', status: 'failed', reason: 'BranchMissing' },
        { request: 'one', status: 'cancelled' },
      ])
    }),
  ))

test('a restart without a network does not fetch the base of a thread that already exists', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { creation, project, request, source } = scenario
      const target = ThreadId.make('recipient')
      const checkout = { _tag: 'NewWorktree', base: 'origin/main', fromRemote: true } as const
      const input = { ...request, checkout }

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

      expect((yield* check).checkout).toEqual({ ...checkout, fromRemote: true })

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
