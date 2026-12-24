import { test } from 'bun:test'

import { WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ProjectSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue } from 'effect'
import { RpcGroup } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { workspaceHttp } from '../../workspace-rpc.test-utils.ts'
import { ProjectsPage } from './ProjectsPage.ts'

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'ListProjects' ||
      rpc._tag === 'GetCompletionPolicy' ||
      rpc._tag === 'GetCoordination' ||
      rpc._tag === 'GetProjectNamingSettings' ||
      rpc._tag === 'GetNewChat',
  ),
)

const refresh = Effect.gen(function* () {
  yield* TestHost.setVisible(false)

  yield* TestClock.adjust('6 seconds')

  yield* TestHost.setVisible(true)
})

test('keeps the name draft through a list refresh until the project disappears', async () => {
  const ledger = { name: 'Ledger', path: '/work/ledger', shown: '~/work/ledger' }
  const projects = Effect.runSync(Queue.unbounded<ReadonlyArray<ProjectSummary>>())

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        ListProjects: () => Queue.take(projects),
        GetCompletionPolicy: ({ project }) =>
          Effect.succeed({
            project,
            revision: 'initial',
            policy: null,
            inherited: { inactivityDays: null, merged: false, suggestClosed: false },
          }),
        GetCoordination: ({ project }) =>
          Effect.succeed({
            project,
            enabled: false,
            results: false,
            manage: false,
            recipients: [],
            starts: [],
            groups: [],
          }),
        GetProjectNamingSettings: () => Effect.succeed({ automaticTitles: true }),
        GetNewChat: () => Effect.never,
      }),
    ),
  )

  await Effect.gen(function* () {
    yield* Queue.offer(projects, [ledger])

    const play = yield* HtmlPlay.make(ProjectsPage, { live: true, project: ledger.path })
    const name = HtmlLocator.label('Name')
    const save = HtmlLocator.role('button', { name: 'Save' })

    yield* play.type(name, 'Draft')

    yield* refresh

    yield* play.expect(name).toHaveValue('Draft')

    yield* play.expect(save).toBeDisabled()

    yield* play.expect(HtmlLocator.role('button', { name: 'Remove' })).toBeDisabled()

    yield* Queue.offer(projects, [ledger])

    yield* play.expect(save).toBeDisabled(false)

    yield* play.expect(name).toHaveValue('Draft')

    yield* refresh

    yield* Queue.offer(projects, [])

    yield* play.expect(name).toHaveCount(0)
  }).pipe(
    Effect.scoped,
    Effect.provide([client, TestHost.layer()]),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
