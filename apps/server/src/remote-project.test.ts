import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git, localBranches } from './git-checkout.ts'
import { remoteOrigin, remoteStart } from './remote-project.fixture.ts'
import { pollUntil, run, tagged } from './scenario.test-utils.ts'
import { requestServer, runsEnded } from './thread-requests.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { commit, placement, restart } from './worktree-placement.fixture.ts'

const remote = Effect.fnUntraced(function* (options?: Parameters<typeof placement>[0]) {
  const scenario = yield* placement(options)
  const { database, authority, request, fs } = scenario
  const project = yield* fs.realPath(scenario.project)

  yield* scenario.threads.addProject(project)

  const directory = yield* fs.realPath(join(project, '..'))
  const upstream = yield* remoteOrigin(directory)

  yield* upstream.attach(project)

  const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database, authority)))

  return {
    ...scenario,
    ...upstream,
    reader,
    project,
    input: { ...request, project, ...remoteStart },
  }
})

test('a retry after placement failure and restart keeps the fetched commit and the entire intent', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* remote()
      const { project, advance, reader, creation, input, provider, threads } = scenario
      const chosen = yield* advance
      const checkout = { ...input.checkout, name: 'review' }
      const request = { ...input, checkout }

      yield* git(project, ['branch', 'review'])

      const id = yield* creation.create(request)
      const read = reader.GetThread({ id })
      const failed = yield* pollUntil(read, (detail) => detail.startup?.failure !== undefined)

      expect(failed.startup?.failure).toBe('BranchNameConflict')
      expect(Option.getOrThrow(yield* threads.starts.remote(id)).head).toBe(chosen)
      expect(provider.requests).toEqual([])

      yield* git(project, ['branch', '-m', 'review', 'preserved'])

      const latest = yield* advance
      const reopened = yield* restart(scenario)

      expect(yield* reopened.create(request)).toBe(id)

      yield* pollUntil(read, (detail) => detail.status === 'Done')

      const { cwd } = Option.getOrThrow(yield* threads.find(id))

      expect(latest).not.toBe(chosen)
      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(chosen)
      expect(yield* git(cwd, ['branch', '--show-current'])).toBe('review')
      expect(yield* localBranches(project)).toContain('preserved')

      expect((yield* reopened.create({ ...request, speed: 'fast' }).pipe(Effect.flip)).reason).toBe(
        'InvalidInput',
      )

      expect(yield* reopened.create(request)).toBe(id)
      expect(provider.requests.map((call) => call.threadId)).toEqual([id])
    }),
  ))

test('never substitutes a local next, a tracking ref or another remote after a failed fetch', () =>
  run(
    Effect.gen(function* () {
      const { project, origin, upload, reader, creation, input, first, provider, fs } =
        yield* remote()

      const failure = (key: string) =>
        Effect.gen(function* () {
          const id = yield* creation.create({ ...input, inputId: InputId.make(key) })

          const thread = yield* pollUntil(
            reader.GetThread({ id }),
            (detail) => !!detail.startup?.failure,
          )

          return thread.startup?.failure
        })

      yield* git(project, ['branch', 'next'])

      yield* git(project, ['remote', 'add', 'fork', origin])

      yield* git(project, ['branch', '--set-upstream-to=origin/next', 'next'])

      yield* git(origin, ['branch', '-m', 'other'])

      expect(yield* failure('missing')).toBe('RemoteBranchMissing')

      yield* git(origin, ['branch', '-m', 'next'])

      yield* fs.writeFileString(upload, '#!/bin/sh\nexit 1\n')

      expect(yield* failure('unreachable')).toBe('RemoteUnavailable')

      yield* git(project, ['remote', 'set-url', 'origin', 'git@github.com:fork/atlas.git'])

      yield* git(project, [
        'remote',
        'set-url',
        '--push',
        'origin',
        'git@github.com:team/atlas.git',
      ])

      expect(yield* failure('fork')).toBe('RemoteMissing')

      yield* git(project, ['remote', 'remove', 'origin'])

      expect(yield* failure('no-origin')).toBe('RemoteMissing')
      expect(yield* git(project, ['cat-file', '-t', first])).toBe('commit')
      expect((yield* localBranches(project)).toSorted()).toEqual(['main', 'next'])
      expect(provider.requests).toEqual([])
    }),
  ))

test('independent concurrent starts choose fresh branches, and equal requests join one start', () =>
  run(
    Effect.gen(function* () {
      const { input, project, reader, creation, advance } = yield* remote({
        provider: scriptedProvider([stop, stop]),
      })

      const latest = yield* advance

      yield* git(project, ['branch', 'harness/f7a313785dd5'])

      const create = creation.create(input)

      const [id, repeated, other] = yield* Effect.all(
        [create, create, creation.create({ ...input, inputId: InputId.make('other') })],
        { concurrency: 'unbounded' },
      )

      const read = (id: ThreadId) =>
        pollUntil(reader.GetThread({ id }), (detail) => detail.status === 'Done')

      const left = yield* read(id)
      const right = yield* read(other)

      expect(id).toBe(repeated)
      expect(id).not.toBe(other)
      expect(left.branch).toBe('harness/f7a313785dd5-2')
      expect(left.cwd).not.toBe(right.cwd)
      expect(left.branch).not.toBe(right.branch)

      for (const { cwd } of [left, right]) {
        expect(yield* git(cwd ?? project, ['rev-parse', 'HEAD'])).toBe(latest)
      }
    }),
  ))

test('a remote coordinator can only start a new thread from a new fetch, even without a tracking branch', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const project = join(home, 'project')
      const database = join(home, 'threads.sqlite')
      const { attach, advance, first } = yield* remoteOrigin(home)

      yield* git(home, ['init', '--quiet', '--initial-branch=main', project])

      yield* git(project, [...commit, '--allow-empty', '-m', 'local'])

      yield* attach(project)

      const provider = scriptedProvider([
        stop,
        () =>
          Stream.make(
            toolCall('start_thread', 'existing', { task: 'Do not share', checkout: 'current' }),
            toolCall('start_thread', 'wrong', {
              task: 'Do not use main',
              checkout: 'new',
              base: 'main',
            }),
            toolCall('start_thread', 'new', {
              task: 'Start independently',
              checkout: 'new',
              base: 'origin/next',
              notify: false,
            }),
            responseEnded('ToolUse'),
          ),
        stop,
        stop,
      ])

      const server = yield* requestServer(database, home, provider, () => join(home, 'trees'))
      const { catalog, creation, execution, store } = server

      yield* catalog.addProject(project)

      const request = {
        ...remoteStart,
        project,
        inputId: InputId.make('root'),
        text: 'Start',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }

      const id = yield* creation.create(request)

      yield* runsEnded(server, id, 1)

      const latest = yield* advance

      yield* git(project, ['update-ref', '-d', 'refs/remotes/origin/next'])

      yield* execution.submit({ id, inputId: InputId.make('ask'), text: 'Create a thread' })

      const history = yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      const starts = tagged(history, 'ThreadRequested')

      expect(starts).toMatchObject([{ toolCallId: 'new' }])
      expect(tagged(history, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])

      const [start] = starts

      if (!start) {
        return yield* Effect.die('Expected one remote thread request')
      }

      const { target } = start
      const sender = Option.getOrThrow(yield* catalog.find(id))
      const child = Option.getOrThrow(yield* catalog.find(target))

      expect(child.cwd).not.toBe(sender.cwd)
      expect(yield* git(sender.cwd, ['rev-parse', 'HEAD'])).toBe(first)
      expect(yield* git(child.cwd, ['rev-parse', 'HEAD'])).toBe(latest)
      expect(yield* git(child.cwd, ['branch', '--show-current'])).toStartWith('harness/')

      const bypass = creation.placeAgent(
        ThreadId.make('unbound'),
        {
          ...request,
          checkout: { _tag: 'Current' },
          inputId: InputId.make('unbound'),
        },
        undefined,
        id,
      )

      expect((yield* Effect.flip(bypass)).reason).toBe('InvalidInput')
    }),
  ))

test('fails closed and preserves changes made in the allocated worktree before submission', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { creation, input, reader, threads, root, provider } = yield* remote({
        beforeInstructions: (cwd) =>
          fs.writeFileString(join(cwd, 'mine'), 'keep').pipe(Effect.orDie),
      })

      const id = yield* creation.create(input)

      const detail = yield* pollUntil(
        reader.GetThread({ id }),
        (state) => !state.starting || !!state.startup?.failure,
      )

      expect(detail.startup?.failure).toBe('WorktreeConflict')
      expect(provider.requests).toEqual([])
      expect(yield* threads.find(id)).toEqual(Option.none())

      const { allocation } = Option.getOrThrow(yield* threads.starts.remote(id))

      expect(yield* fs.readFileString(join(root, allocation, 'mine'))).toBe('keep')
    }),
  ))
