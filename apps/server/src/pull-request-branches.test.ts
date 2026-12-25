import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer } from 'effect'

import { git } from './git-checkout.ts'
import {
  commit,
  environment,
  fakeGitHub,
  gate,
  numbers,
  pullRequest,
  push,
  running,
  server,
  start,
  worktree,
} from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'

test('links only the threads of a shared checkout that ran while the branch was selected', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()

      yield* git(project, ['switch', '--quiet', '-c', 'feat/shared'])

      const shared = yield* commit(project, 'shared')

      yield* push(project, 'feat/shared')

      const own = yield* worktree(project, 'feat/own')

      yield* push(own, 'feat/own')

      const first = yield* thread(project)
      const second = yield* thread(project)
      const alone = yield* thread(own)
      const github = fakeGitHub()

      github.world.set(1, pullRequest(1, 'feat/shared', shared))

      github.world.set(2, pullRequest(2, 'feat/own', shared))

      const { workers, authority } = yield* running(database)
      const { service } = yield* Effect.provideContext(start(database, github, authority), workers)

      yield* service.refresh(first)

      yield* service.refresh(alone)

      expect(yield* numbers(service)).toEqual(new Map([[alone, 2]]))

      const work = yield* gate

      const execution = yield* authority
        .withOwnership(first, (owner) => owner.trackRun(work.wait))
        .pipe(Effect.forkScoped)

      yield* Deferred.await(work.entered)

      yield* service.refresh(first)

      yield* Deferred.succeed(work.released, undefined)

      yield* Fiber.join(execution)

      expect(yield* numbers(service)).toEqual(
        new Map([
          [alone, 2],
          [first, 1],
        ]),
      )

      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      yield* store.appendBatch(second, [
        {
          _tag: 'InputQueued',
          inputId: InputId.make('second'),
          text: 'Continue',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
      ])

      yield* service.refresh(second)

      const third = yield* thread(project)

      yield* service.refresh(third)

      expect(yield* numbers(service)).toEqual(
        new Map([
          [alone, 2],
          [first, 1],
          [second, 1],
        ]),
      )
    }),
  ))

test('follows a differently named upstream only when Git pushes there or a fork URL names it', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()

      yield* push(project, 'feat/a')

      const tracking = yield* worktree(project, 'feat/b')

      yield* git(tracking, ['branch', '--quiet', '--set-upstream-to=origin/feat/a'])

      const checkedOut = yield* worktree(project, 'mine')
      const fork = 'https://github.com/forker/widgets.git'

      yield* git(project, ['config', 'branch.mine.remote', fork])

      yield* git(project, ['config', 'branch.mine.pushRemote', fork])

      yield* git(project, ['config', 'branch.mine.merge', 'refs/heads/feat/fork'])

      const based = yield* thread(tracking)
      const forked = yield* thread(checkedOut)
      const github = fakeGitHub()

      github.world.set(1, pullRequest(1, 'feat/a', 'a'.repeat(40)))

      github.world.set(2, pullRequest(2, 'feat/fork', 'b'.repeat(40)))

      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      yield* service.refresh(forked)

      yield* service.refresh(based)

      expect(yield* numbers(service)).toEqual(new Map([[forked, 2]]))

      expect(github.repositories.has('forker/widgets')).toBe(true)

      yield* git(project, ['config', 'push.default', 'upstream'])

      yield* service.refresh(based)

      expect(yield* numbers(service)).toEqual(
        new Map([
          [based, 1],
          [forked, 2],
        ]),
      )
    }),
  ))

test('treats a pull request as current only while the checkout pushes to its head branch', () =>
  run(
    Effect.gen(function* () {
      const { database, project, pushedThread } = yield* server()
      const { head, id, github } = yield* pushedThread('feat/topic')

      github.world.set(1, pullRequest(1, 'feat/topic', head, { updatedAt: 9 }))

      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      yield* service.refresh(id)

      expect((yield* environment(service, id))?.pullRequests).toMatchObject([
        { source: 'Branch', current: true, pullRequest: { number: 1 } },
      ])

      yield* git(project, ['remote', 'add', 'fork', 'https://github.com/forker/widgets.git'])

      yield* git(project, ['config', 'branch.feat/topic.pushRemote', 'fork'])

      yield* service.refresh(id)

      const headRepository = { owner: 'Forker', name: 'widgets' }

      github.world.set(2, pullRequest(2, 'feat/topic', head, { headRepository }))

      yield* service.link({ id, target: { owner: 'acme', name: 'widgets', number: 2 } })

      expect((yield* environment(service, id))?.pullRequests).toMatchObject([
        { source: 'Manual', current: true, pullRequest: { number: 2 } },
        { source: 'Branch', current: false, pullRequest: { number: 1 } },
      ])
    }),
  ))

test('opens a stack layer in the thread that pushes to its head repository', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/two')
      const namesake = yield* worktree(project, 'namesake')
      const head = yield* commit(cwd, 'two')
      const fork = 'https://github.com/forker/widgets.git'

      yield* push(cwd, 'feat/two')

      yield* git(project, ['config', 'branch.namesake.remote', fork])

      yield* git(project, ['config', 'branch.namesake.pushRemote', fork])

      yield* git(project, ['config', 'branch.namesake.merge', 'refs/heads/feat/one'])

      const id = yield* thread(cwd)

      yield* thread(namesake)

      const github = fakeGitHub()

      const stack = {
        source: 'Native',
        number: 3,
        base: 'main',
        position: 2,
        layers: [pullRequest(1, 'feat/one', head), pullRequest(2, 'feat/two', head)],
      } as const

      github.world.set(2, pullRequest(2, 'feat/two', head, { stack }))

      const { service } = yield* start(database, github, yield* makeThreadAuthority)

      yield* service.refresh(id)

      expect((yield* environment(service, id))?.pullRequests[0]?.layerThreads).toEqual([
        { number: 2, thread: id },
      ])
    }),
  ))
