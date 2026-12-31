import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadBoard } from '@harness/contracts/thread-board'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { mountApp } from './app-mount.test-utils.ts'
import { run } from './app-play.test-utils.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { button } from './button-locator.fixture.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'

const thread = ThreadId.make('rounding')
const worker = ThreadId.make('api')
const runId = RunId.make('run')

const shared = { project: '/work/shop', projectName: 'Shop', provider: 'Codex' } as const

const detail: ThreadDetail = {
  ...threadDetail({
    ...shared,
    id: thread,
    title: 'Fix rounding',
    status: 'Waiting',
    lastActivityAt: null,
  }),
  runId,
  workerProfiles: [{ id: worker, name: 'worker', lane: 'Invoice API' }],
  pendingQuestion: {
    runId,
    toolCallId: ToolCallId.make('ask'),
    questions: [
      {
        header: 'Rounding',
        question: 'Where should the total round?',
        field: 'SingleChoice',
        options: [{ label: 'After tax' }, { label: 'Per line' }],
        decision: true,
      },
    ],
  },
}

const activeWorker = {
  ...shared,
  id: worker,
  coordinator: thread,
  title: 'Audit src/api and report each call site',
  status: 'Running',
  lastActivityAt: null,
} as const

const board: ThreadBoard = {
  id: thread,
  plan: { title: 'Money rounding', lanes: [{ title: 'Invoice API' }, { title: 'Release' }] },
  workers: [
    {
      id: worker,
      files: 0,
      added: 0,
      removed: 0,
      step: { kind: 'Command', target: '', intent: 'Test' },
    },
  ],
}

const requests = workspaceRequests(
  'MarkThreadRead',
  'GetProviderUsage',
  'GetNewChat',
  'GetBoardSetting',
  'SubmitThreadInput',
)

const mount = (enabled: boolean, decision = false) =>
  Effect.gen(function* () {
    const answers: Array<unknown> = []
    const watched: Array<ThreadId> = []
    const refused = yield* Deferred.make<never, WorkspaceError>()

    const client = workspaceHttp(requests).pipe(
      Layer.provide(
        requests.toLayer({
          MarkThreadRead: () => Effect.void,
          GetProviderUsage: () => Effect.succeed({ accounts: [] }),
          GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
          GetBoardSetting: () => Effect.succeed(enabled),
          SubmitThreadInput: ({ answer }) => {
            answers.push(answer)

            return Deferred.await(refused)
          },
        }),
      ),
    )

    const protocol = workspaceProtocol(
      live({ preview: false, threads: [detail, activeWorker] }),
      () => live(detail),
      undefined,
      undefined,
      (scope) =>
        live({
          ...scope,
          permitted: true,
          observer: { enabled: decision, model: 'fixture', thinking: 'low' },
          decisions: [],
          proposal: null,
          version: 'v1',
        }),
      (id) => {
        watched.push(id)

        return live(board)
      },
    )

    const play = yield* mountApp(client, protocol, thread)

    play.root.send(AppMessage.OpenedWorkerOverview())

    yield* play.expect(button('Overview')).toExist()

    const refuse = Deferred.fail(refused, new WorkspaceError({ reason: 'Unavailable' })).pipe(
      Effect.andThen(TestHost.settle),
    )

    return { play, answers, watched, refuse }
  })

const work = HtmlLocator.role('region', { name: 'Board' })
const onBoard = (name: string) => Locator.inside(work, HtmlLocator.role('radio', { name }))

test('board edits never grant or reuse permission to save a project decision', () =>
  run(
    Effect.gen(function* () {
      const { play, answers } = yield* mount(true, true)
      const save = HtmlLocator.role('checkbox', { name: 'Also save as a project decision' })

      yield* play.click(button('Board'))

      yield* play.click(onBoard('After tax'))

      yield* play.expect(save).toBeChecked(false)

      yield* play.click(save)

      yield* play.expect(button('Submit and save 1 decision')).toExist()

      yield* play.click(onBoard('Per line'))

      yield* play.expect(save).toBeChecked(false)

      expect(answers).toEqual([])

      yield* play.click(save)

      yield* play.click(button('Submit and save 1 decision'))

      expect(answers).toEqual([
        {
          toolCallId: 'ask',
          reply: {
            _tag: 'Answered',
            answers: [
              {
                choices: ['Per line'],
                saveDecision: {
                  project: '/work/shop',
                  version: 'v1',
                  choice: 'Where should the total round? Per line',
                  replaces: null,
                },
              },
            ],
          },
        },
      ])
    }),
  ))

test.each([
  ['Settings', AppMessage.OpenedSettings(), AppMessage.ClosedSettings()],
  ['the Inbox', AppMessage.OpenedInbox(), AppMessage.ClosedInbox()],
])('keeps a decision confirmation while %s covers the thread', (_name, opened, closed) =>
  run(
    Effect.gen(function* () {
      const { play } = yield* mount(true, true)
      const save = HtmlLocator.role('checkbox', { name: 'Also save as a project decision' })

      yield* play.click(HtmlLocator.role('radio', { name: 'After tax' }))

      yield* play.click(save)

      yield* play.expect(save).toBeChecked(true)

      play.root.send(opened)

      yield* TestHost.settle

      play.root.send(closed)

      yield* play.expect(save).toBeChecked(true)

      yield* play.expect(button('Submit and save 1 decision')).toExist()
    }),
  ),
)

test('answers the question of the thread from the board through the question card', () =>
  run(
    Effect.gen(function* () {
      const { play, answers } = yield* mount(true)

      yield* play.click(button('Board'))

      yield* play.expect(work).toHaveText(/Money rounding.*Rounding.*Invoice API.*Test.*Release/su)

      yield* play.click(onBoard('Per line'))

      yield* play.expect(onBoard('Per line')).toHaveAttribute('aria-checked', 'true')

      expect(answers).toEqual([])

      yield* play.click(button('Submit'))

      expect(answers).toEqual([
        { toolCallId: 'ask', reply: { _tag: 'Answered', answers: [{ choices: ['Per line'] }] } },
      ])
    }),
  ))

test('a choice made on the board while an answer is on its way applies if that answer is refused', () =>
  run(
    Effect.gen(function* () {
      const { play, answers, refuse } = yield* mount(true)

      yield* play.click(button('Board'))

      yield* play.click(onBoard('Per line'))

      yield* play.click(button('Submit'))

      yield* play.click(onBoard('After tax'))

      yield* play.expect(onBoard('Per line')).toHaveAttribute('aria-checked', 'true')

      yield* refuse

      yield* play.expect(onBoard('After tax')).toHaveAttribute('aria-checked', 'true')

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      yield* play.click(button('Submit'))

      expect(answers).toMatchObject([
        { reply: { answers: [{ choices: ['Per line'] }] } },
        { reply: { answers: [{ choices: ['After tax'] }] } },
      ])
    }),
  ))

test('opens the worker of a lane from the board', () =>
  run(
    Effect.gen(function* () {
      const { play } = yield* mount(true)

      yield* play.click(button('Board'))

      yield* play.click(Locator.inside(work, button('Invoice API')))

      yield* play.expect(work).toBeAbsent()

      expect(play.root.model()?.workerPanel.worker).toBe(worker)
    }),
  ))

test('neither shows nor watches a board while the setting is off', () =>
  run(
    Effect.gen(function* () {
      const { play, watched } = yield* mount(false)

      yield* play.expect(button('Board')).toBeAbsent()

      expect(watched).toEqual([])
    }),
  ))
