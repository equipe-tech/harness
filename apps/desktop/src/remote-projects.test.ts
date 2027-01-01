import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Option } from 'effect'

import { git } from '../../server/src/git-checkout.ts'
import { publishProject } from '../../server/src/project-node.fixture.ts'
import { remoteStart } from '../../server/src/remote-project.fixture.ts'
import { tagged } from '../../server/src/scenario.test-utils.ts'
import { runsEnded } from '../../server/src/thread-requests.fixture.ts'
import { WorkspaceClient } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { manageNodes } from './node-management.ts'
import { projectRequest } from './node-project-thread.ts'
import { nodeProjects } from './node-projects.ts'
import { sshServerAt } from './ssh-server.fixture.ts'

const enroll = Effect.fnUntraced(function* (registry: string, loseReply: boolean) {
  const fs = yield* FileSystem.FileSystem
  const server = yield* publishProject(loseReply)
  const { database, home, id } = server
  const config = join(home, 'ssh')
  const { route } = yield* sshServerAt(database)

  yield* fs.writeFileString(config, JSON.stringify(route), { mode: 0o600 })

  yield* manageNodes(registry).add(id, config)

  const projects = nodeProjects(registry)

  if (loseReply) {
    const marker = join(home, 'mirror')

    yield* fs.writeFileString(marker, '')

    expect((yield* projects.prepare(id, 'team', 'atlas').pipe(Effect.flip)).reason).toBe(
      'OriginMismatch',
    )

    expect(yield* fs.exists(join(home, 'atlas'))).toBe(false)
    expect((yield* projects.list(id)).projects).toEqual([])

    yield* fs.remove(marker)
  } else {
    const target = join(home, 'atlas')

    yield* git(home, [
      'clone',
      '--quiet',
      '--no-local',
      '--origin',
      'upstream',
      server.origin,
      target,
    ])

    yield* server.attach(target)

    yield* fs.writeFileString(join(target, 'keep'), 'untouched')

    yield* git(target, ['remote', 'set-url', 'origin', 'git@github.com:other/atlas.git'])

    expect((yield* projects.prepare(id, 'team', 'atlas').pipe(Effect.flip)).reason).toBe(
      'TargetExists',
    )

    expect((yield* projects.list(id)).projects).toEqual([])

    yield* git(target, ['remote', 'set-url', 'origin', 'git@github.com:team/atlas.git'])
  }

  const selection = yield* projects.prepare(id, 'team', 'atlas')

  return { ...server, selection }
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const desktop = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'client-' })
  const registry = join(desktop, 'nodes')
  const nodes = manageNodes(registry)
  const projects = nodeProjects(registry)
  const left = yield* enroll(registry, true)
  const right = yield* enroll(registry, false)
  const { project } = left.selection
  const marker = join(project, 'unfinished')

  yield* fs.writeFileString(marker, 'local only')

  const again = yield* projects.prepare(left.id, 'team', 'atlas')
  const listed = yield* projects.list(left.id)
  const next = yield* left.advance
  const stale = yield* git(project, ['rev-parse', 'refs/remotes/origin/next'])

  const intent = yield* projects.intent({
    ...left.selection,
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    text: 'First request',
  })

  const { request } = yield* projectRequest(intent)
  const sent = yield* projects.start(intent).pipe(Effect.forkChild())

  const id = yield* Deferred.await(left.dispatched)

  yield* Fiber.interrupt(sent)

  const other = yield* nodes.projects(
    right.id,
    WorkspaceClient.use((rpc) =>
      rpc.CreateThread({ ...request, project: right.selection.project, text: 'Other request' }),
    ),
  )

  const accepted = yield* projects.start(intent)

  yield* Deferred.succeed(left.finish, undefined)

  yield* Deferred.succeed(right.finish, undefined)

  const history = yield* runsEnded(left.server, id, 1)
  const otherHistory = yield* runsEnded(right.server, other, 1)

  yield* git(project, ['remote', 'set-url', 'origin', 'git@github.com:another/atlas.git'])

  const replay = yield* projects.start(intent)
  const cwd = Option.getOrThrow(yield* left.server.catalog.find(id)).cwd
  const moved = join(left.home, 'moved')

  yield* fs.rename(project, moved)

  yield* git(moved, ['worktree', 'repair', cwd])

  yield* left.server.catalog.storage.reconnect({
    id,
    path: cwd,
    project,
    nextProject: moved,
    nextPath: cwd,
  })

  const status = yield* projects.status(intent, id)
  const movedReplay = yield* projects.start(intent)

  const wrong = yield* projects.status(intent, other).pipe(Effect.flip)

  const refused = yield* nodes.projects(
    left.id,
    WorkspaceClient.use((rpc) =>
      Effect.all([
        rpc.AddProject({ path: left.home }).pipe(Effect.flip),
        rpc.GetRemoteThreadStart({ ...request, text: 'Different' }).pipe(Effect.flip),
      ]),
    ),
  )

  const otherPath = Option.getOrThrow(yield* right.server.catalog.find(other)).cwd

  const denied = yield* nodes.projects(
    left.id,
    WorkspaceClient.use((rpc) =>
      Effect.forEach(
        [
          {
            inputId: InputId.make('unmarked'),
            text: 'Local',
            project,
            model: 'stub',
            speed: 'standard',
            thinking: 'low',
            checkout: { _tag: 'Current' } as const,
          },
          { ...request, inputId: InputId.make('bad'), checkout: { _tag: 'Current' } as const },
          {
            ...request,
            checkout: { ...remoteStart.checkout, source: { remote: 'other', branch: 'next' } },
          },
          { ...request, checkout: { ...remoteStart.checkout, base: 'main' } },
          { ...request, speed: 'fast' },
        ],
        (input) =>
          rpc.CreateThread(input).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          ),
      ),
    ),
  )

  return {
    left: left.id,
    right: right.id,
    id,
    other,
    denied,
    again,
    listed,
    accepted,
    replay,
    movedReplay,
    refused: refused.map((error) => error.reason),
    wrong: wrong.reason,
    status,
    project,
    cwd,
    stale,
    next,
    head: yield* git(cwd, ['rev-parse', 'HEAD']),
    otherHead: yield* git(otherPath, ['rev-parse', 'HEAD']),
    rightExpected: right.first,
    original: yield* git(moved, ['rev-parse', 'HEAD']),
    dirty: yield* fs.readFileString(join(moved, 'unfinished')),
    preserved: yield* fs.readFileString(join(right.selection.project, 'keep')),
    copied: yield* fs.exists(join(cwd, 'unfinished')),
    messages: tagged(history, 'InputQueued'),
    otherMessages: tagged(otherHistory, 'InputQueued'),
    calls: left.provider.requests.map((call) => call.threadId),
  }
})

describe.if(process.env.HARNESS_TEST_SSHD === '1')(
  'projects over registered OpenSSH routes',
  () => {
    let observed: Effect.Success<typeof scenario>

    beforeAll(async () => {
      observed = await Effect.runPromise(
        scenario.pipe(
          Effect.scoped,
          Effect.provide(BunServices.layer),
          Effect.timeout('30 seconds'),
        ),
      )
    })

    test('clones once, selects by origin and starts away from the dirty checkout at the fresh SHA', () => {
      const { left, again, listed, project, cwd, stale, next, original, dirty, copied, head } =
        observed

      expect(again).toEqual({
        environmentId: left,
        project,
        remoteProject: { owner: 'team', name: 'atlas' },
      })

      expect(listed.projects.map((item) => item.path)).toEqual([project])
      expect(cwd).not.toBe(project)
      expect(stale).not.toBe(next)
      expect(head).toBe(next)
      expect(original).toBe(stale)
      expect(dirty).toBe('local only')
      expect(copied).toBe(false)
      expect(observed.preserved).toBe('untouched')
    })

    test('recovers the lost reservation reply, finishes without a connection and refuses conflicting starts', () => {
      const { accepted, status, left, id, calls, denied } = observed

      expect(accepted).toMatchObject({
        environmentId: left,
        threadId: id,
        acceptance: 'Accepted',
        status: 'Running',
      })

      expect(status).toMatchObject({
        environmentId: left,
        threadId: id,
        acceptance: 'Accepted',
        status: 'Done',
      })

      expect(observed.replay).toEqual(status)
      expect(observed.movedReplay).toEqual(status)
      expect(observed.wrong).toBe('NotFound')
      expect(observed.refused).toEqual(['InvalidInput', 'NotFound'])
      expect(calls).toEqual([id])

      expect(denied).toEqual([
        'Unauthorized',
        'InvalidInput',
        'InvalidInput',
        'InvalidInput',
        'InvalidInput',
      ])
    })

    test('equal input IDs on distinct nodes keep independent checkouts and histories', () => {
      const { left, right, id, other, otherHead, rightExpected, messages, otherMessages } = observed

      expect(left).not.toBe(right)
      expect(id).not.toBe(other)
      expect(otherHead).toBe(rightExpected)

      expect(messages.map((message) => message.inputId)).toEqual(
        otherMessages.map((message) => message.inputId),
      )

      expect(messages).toMatchObject([{ text: 'First request' }])
      expect(otherMessages).toMatchObject([{ text: 'Other request' }])
    })
  },
)
