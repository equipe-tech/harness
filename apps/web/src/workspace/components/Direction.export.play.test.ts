import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { DecisionScope } from '@harness/contracts/project-decisions'
import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay, TestFiles } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { run, settled } from '../../app-play.test-utils.ts'
import { button } from '../../button-locator.fixture.ts'
import { GetObserverReport } from '../../queries/GetObserverReport.ts'
import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { DecisionWatch } from '../services/DecisionWatch.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { direction } from './Direction.ts'
import { SaveDecision, ThreadDecisions } from './ThreadDecisions.ts'

const first = { project: '/private/one', thread: ThreadId.make('private-thread-one') }
const second = { project: '/private/two', thread: ThreadId.make('private-thread-two') }
const source = { thread: first.thread, sequence: 45, revision: 3 }
const choice = 'Conservar café e chá ☕'

const hostile =
  '<script>alert(1)</script> ![image](https://example.com/pixel) [link](https://example.com/)'

const snapshot: ProjectDecisions = {
  ...first,
  version: 'private-version-one',
  observer: { enabled: true, model: 'private-observer', thinking: 'low' },
  permitted: true,
  proposal: {
    id: 'private-proposal',
    source,
    quote: 'Private evidence',
    target: null,
    operation: 'Add',
    choice: 'Pending decision',
    instead: null,
    why: null,
  },
  decisions: [
    {
      number: 8,
      choice,
      appliesWhen: 'Ásia e Europa',
      instead: 'Misturas',
      why: ['First line', '````', hostile, 'https://example.com/autolink'].join('\n'),
      replaces: 6,
      retired: false,
      source,
      at: 1880,
    },
    {
      number: 6,
      choice: 'Retired choice',
      appliesWhen: null,
      instead: null,
      why: null,
      replaces: null,
      retired: true,
      source,
      at: 1879,
    },
  ],
}

const other: ProjectDecisions = {
  ...snapshot,
  ...second,
  proposal: null,
  decisions: [
    {
      number: 1,
      choice: '別のプロジェクト',
      appliesWhen: null,
      instead: null,
      why: null,
      replaces: null,
      retired: false,
      source: null,
      at: 5,
    },
  ],
}

const Message = UiSchema.TaggedEnum({
  ChangedScope: { scope: DecisionScope },
  ChangedConnection: { live: Schema.Boolean },
})

const BoardDecisions = Html.component({
  name: 'BoardDecisionsExportTest',
  model: Schema.Struct({ scope: DecisionScope, live: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ scope: first, live: true }),
  update: {
    ChangedScope: ($, { scope }) => $.evolve({ scope }),
    ChangedConnection: ($, { live }) => $.evolve({ live }),
  },
  view: (h, { scope, live }) =>
    ThreadDecisions(h, {
      key: 'session',
      props: { scope, live, room: null },
      view: ({ decisions }) =>
        decisions
          ? direction(h, decisions, {
              from: scope.thread,
              threads: {},
              pick: ({ id }) =>
                Message.ChangedScope({ scope: { project: scope.project, thread: id } }),
            })
          : h.text(''),
    }),
})

const requests = workspaceRequests('GetProjectDecisions', 'UpdateProjectDecisions')

const mount = Effect.gen(function* () {
  const firstFrames = yield* Queue.unbounded<ProjectDecisions>()
  const otherFrames = yield* Queue.unbounded<ProjectDecisions>()
  const firstReplies = yield* Queue.unbounded<ProjectDecisions>()
  const otherReplies = yield* Queue.unbounded<ProjectDecisions>()
  const reads: Array<DecisionScope> = []

  const framesFor = (project: string) => (project === first.project ? firstFrames : otherFrames)
  const repliesFor = (project: string) => (project === first.project ? firstReplies : otherReplies)

  const client = WorkspaceClient.layer.pipe(
    Layer.provide(
      workspaceHttp(requests).pipe(
        Layer.provide(
          requests.toLayer({
            GetProjectDecisions: (scope) => {
              reads.push(scope)

              return Queue.take(repliesFor(scope.project))
            },
            UpdateProjectDecisions: () => Effect.never,
          }),
        ),
      ),
    ),
  )

  const board = BoardDecisions.pipe(
    Component.provide(
      Layer.mergeAll(
        SaveDecision.layer.pipe(Layer.provideMerge(client)),
        GetObserverReport.toLayer(() => Effect.never),
        Layer.succeed(DecisionWatch, ({ project }) => Stream.fromQueue(framesFor(project))),
      ),
    ),
  )

  const play = yield* HtmlPlay.make(board, {})

  return {
    play,
    reads,
    publish: (view: ProjectDecisions) => settled(framesFor(view.project), view),
    respond: (view: ProjectDecisions, project = view.project) => settled(repliesFor(project), view),
    change: (message: typeof Message.Type) =>
      Effect.sync(() => play.root.send(message)).pipe(Effect.andThen(TestHost.settle)),
  }
})

const exportButton = button('Export Markdown')

const downloads = TestFiles.downloads.pipe(
  Effect.flatMap(
    Effect.forEach((file) =>
      Effect.promise(async () => ({
        name: file.name,
        type: file.type,
        content: await file.text(),
      })),
    ),
  ),
)

test('downloads only the approved fields as literal UTF-8 Markdown after an explicit click', () =>
  run(
    Effect.gen(function* () {
      const { play, reads, publish, respond } = yield* mount

      yield* publish(snapshot)

      yield* play.expect(exportButton).toBeDisabled(false)

      expect(reads).toEqual([])
      expect(yield* downloads).toEqual([])

      yield* play.click(exportButton)

      yield* play.expect(exportButton).toBeDisabled()

      expect(reads).toEqual([first])
      expect(yield* downloads).toEqual([])

      yield* respond(snapshot)

      const files = yield* downloads

      expect(files).toEqual([
        {
          name: 'project-decisions.md',
          type: 'text/markdown;charset=utf-8',
          content: [
            '# Project decisions',
            '',
            '## D8',
            '',
            '**Choice**',
            '',
            '```',
            'Conservar café e chá ☕',
            '```',
            '',
            '**Applies when**',
            '',
            '```',
            'Ásia e Europa',
            '```',
            '',
            '**Instead**',
            '',
            '```',
            'Misturas',
            '```',
            '',
            '**Why**',
            '',
            '`````',
            'First line',
            '````',
            '<script>alert(1)</script> ![image](https://example.com/pixel) [link](https://example.com/)',
            'https://example.com/autolink',
            '`````',
            '',
            '',
          ].join('\n'),
        },
      ])
    }).pipe(Effect.provide(TestFiles.layer)),
  ))

test('discards an outstanding export on project change and downloads only the new project', () =>
  run(
    Effect.gen(function* () {
      const { play, reads, publish, respond, change } = yield* mount

      yield* publish(snapshot)

      yield* play.click(exportButton)

      expect(reads).toEqual([first])

      yield* change(Message.ChangedScope({ scope: second }))

      yield* play.expect(exportButton).toBeAbsent()

      yield* respond(snapshot)

      expect(yield* downloads).toEqual([])

      yield* publish(other)

      yield* play.click(exportButton)

      expect(reads).toEqual([first, second])

      yield* respond(other)

      expect((yield* downloads).map(({ content }) => content)).toEqual([
        '# Project decisions\n\n## D1\n\n**Choice**\n\n```\n別のプロジェクト\n```\n\n',
      ])
    }).pipe(Effect.provide(TestFiles.layer)),
  ))

test('does not export a stale, disabled or mismatched server snapshot', () =>
  run(
    Effect.gen(function* () {
      const { play, publish, respond } = yield* mount
      const newer = { ...snapshot, version: 'newer-version' }
      const alert = HtmlLocator.role('alert')

      yield* publish(snapshot)

      yield* play.click(exportButton)

      yield* respond(newer)

      yield* play.expect(alert).toExist()

      expect(yield* downloads).toEqual([])

      yield* play.click(exportButton)

      yield* respond(other, first.project)

      yield* play.expect(alert).toExist()

      expect(yield* downloads).toEqual([])

      yield* publish(newer)

      yield* play.click(exportButton)

      yield* respond({ ...newer, observer: { ...newer.observer, enabled: false } })

      yield* play.expect(alert).toExist()

      expect(yield* downloads).toEqual([])
    }).pipe(Effect.provide(TestFiles.layer)),
  ))

test('does not export an older read that arrives after the open Board moved to a newer version', () =>
  run(
    Effect.gen(function* () {
      const { play, reads, publish, respond } = yield* mount

      yield* publish(snapshot)

      yield* play.click(exportButton)

      yield* publish({ ...snapshot, version: 'newer-version' })

      yield* respond(snapshot)

      expect(reads).toEqual([first])
      expect(yield* downloads).toEqual([])

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      yield* play.expect(exportButton).toBeDisabled(false)
    }).pipe(Effect.provide(TestFiles.layer)),
  ))

test('rejects activation while offline, resyncing or saving a decision', () =>
  run(
    Effect.gen(function* () {
      const { play, reads, publish, respond, change } = yield* mount

      yield* publish(snapshot)

      yield* play.click(exportButton)

      yield* change(Message.ChangedConnection({ live: false }))

      yield* respond(snapshot)

      yield* play.expect(exportButton).toBeDisabled()

      yield* play.fire(exportButton, 'click')

      expect(reads).toEqual([first])
      expect(yield* downloads).toEqual([])

      yield* change(Message.ChangedConnection({ live: true }))

      yield* play.expect(exportButton).toBeDisabled()

      yield* publish(snapshot)

      yield* play.expect(exportButton).toBeDisabled(false)

      yield* play.click(exportButton)

      yield* play.click(Locator.text(choice))

      yield* play.click(button('Retire…'))

      yield* play.click(button('Retire D8'))

      yield* respond(snapshot)

      yield* play.expect(exportButton).toBeDisabled()

      yield* play.fire(exportButton, 'click')

      expect(reads).toEqual([first, first])
      expect(yield* downloads).toEqual([])
    }).pipe(Effect.provide(TestFiles.layer)),
  ))
