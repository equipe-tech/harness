import { expect, test } from 'bun:test'

import type { ProjectNamingSettings } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { UpdateProjectNamingSetting } from '../../projects/project-commands.ts'
import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProjectNamingSettings } from '../../queries/GetProjectNamingSettings.ts'
import { ProjectNamingSectionNoDeps } from './ProjectNamingSection.ts'

const choices: NewChat = {
  host: 'fixture',
  projects: [],
  quotas: {},
  accounts: [],
  models: [
    { id: 'sol', name: 'Sol', provider: 'Codex', thinkingLevels: [], speeds: [] },
    { id: 'sol-2', name: 'Sol', provider: 'Claude', thinkingLevels: [], speeds: [] },
  ],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const model = HtmlLocator.role('combobox', { name: 'Naming model' })

const sectionFor = (
  projects: Map<string, ProjectNamingSettings>,
  catalog = Effect.succeed(choices),
) =>
  ProjectNamingSectionNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetNewChat.toLayer(Effect.succeed(() => catalog)),
        GetProjectNamingSettings.toLayer(
          Effect.succeed(({ project }) => {
            const settings = projects.get(project)

            return settings === undefined
              ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
              : Effect.succeed(settings)
          }),
        ),
        UpdateProjectNamingSetting.toLayer(
          Effect.succeed(({ project, change }) =>
            Effect.gen(function* () {
              const current = projects.get(project)

              if (current === undefined) {
                return yield* new WorkspaceError({ reason: 'NotFound' })
              }

              const settings = { ...current, [change.field]: change.value }

              projects.set(project, settings)

              return settings
            }),
          ),
        ),
      ),
    ),
  )

test('a title edit from a stale tab shows the model reset by another tab', async () => {
  const projects = new Map<string, ProjectNamingSettings>([
    ['/work/ledger', { automaticTitles: false }],
    ['/work/atlas', { automaticTitles: true }],
  ])

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(sectionFor(projects), { project: '/work/ledger', live: true })
    const titles = HtmlLocator.role('switch', { name: 'Automatic thread titles' })

    yield* play.expect(model).toHaveText('Use conversation model')

    yield* play.click(model)

    yield* play.expect(HtmlLocator.role('option', { name: 'Codex: Sol' })).toHaveCount(1)

    yield* play.click(HtmlLocator.role('option', { name: 'Claude: Sol' }))

    yield* play.expect(model).toHaveText('Claude: Sol')

    projects.set('/work/ledger', { automaticTitles: false, namingModel: null })

    yield* play.expect(titles).toHaveAttribute('aria-checked', 'false')

    yield* play.click(titles)

    yield* play.expect(titles).toHaveAttribute('aria-checked', 'true')

    yield* play.expect(model).toHaveText('Use conversation model')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(projects.get('/work/ledger')).toEqual({ automaticTitles: true, namingModel: null })
  expect(projects.get('/work/atlas')).toEqual({ automaticTitles: true })
})

test('allows only clearing the saved override while model choices refresh', async () => {
  const project = '/work/ledger'

  const projects = new Map<string, ProjectNamingSettings>([
    [project, { automaticTitles: true, namingModel: 'sol' }],
  ])

  await Effect.gen(function* () {
    const catalog = yield* Queue.unbounded<NewChat>()

    yield* Queue.offer(catalog, choices)

    const play = yield* HtmlPlay.make(sectionFor(projects, Queue.take(catalog)), {
      project,
      live: true,
    })

    const other = HtmlLocator.role('option', { name: 'Claude: Sol' })

    yield* play.click(model)

    yield* play.expect(other).toHaveAttribute('aria-disabled', false)

    yield* TestHost.setVisible(false)

    yield* TestHost.setVisible(true)

    yield* play.expect(other).toHaveAttribute('aria-disabled', 'true')

    play.root.send({ _tag: 'EditedSettings', change: { field: 'namingModel', value: 'sol-2' } })

    yield* TestHost.settle

    expect(projects.get(project)?.namingModel).toBe('sol')

    yield* play.click(HtmlLocator.role('option', { name: 'Use conversation model' }))
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(projects.get(project)?.namingModel).toBeNull()
})

test('resets an unavailable saved model without changing the other naming settings', async () => {
  const projects = new Map<string, ProjectNamingSettings>([
    ['/work/ledger', { automaticTitles: false, namingModel: 'retired' }],
  ])

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(sectionFor(projects), { project: '/work/ledger', live: true })

    yield* play.expect(model).toHaveText('Unavailable: retired')

    yield* play.click(model)

    yield* play
      .expect(HtmlLocator.role('option', { name: 'Unavailable: retired' }))
      .toHaveAttribute('aria-disabled', 'true')

    yield* play.click(HtmlLocator.role('option', { name: 'Use conversation model' }))

    yield* play.expect(model).toHaveText('Use conversation model')
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(projects.get('/work/ledger')).toEqual({ automaticTitles: false, namingModel: null })
})
