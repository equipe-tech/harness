import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Exit, Layer, Queue, Scope, Stream } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { appServices } from './app-mount.test-utils.ts'
import { run } from './app-play.test-utils.ts'
import { edited, threadDetail, threadSummary, userMessage } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { arrive, attentionEvent, receiveAttention } from './desktop-attention.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { WindowToasts, windowToasts } from './settings/window-toasts.ts'
import {
  live,
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'
import { environmentPreview } from './workspace/environments.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'

const id = ThreadId.make('shared')

const requests = workspaceRequests(
  'GetNewChat',
  'GetProviderUsage',
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'ListProjects',
)

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetNewChat: unavailable,
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      GetThreadAlertPreviews: unavailable,
      GetThreadRules: unavailable,
      ListProjects: unavailable,
    }),
  ),
)

const preferences = { ...defaultPreferences, inAppNotifications: true }

const entry = (name: string) => ({
  id: name.toLowerCase(),
  name,
  threads: [],
  projects: [],
  state: 'Online' as const,
  stale: false,
})

const directory = (active: string): EnvironmentDirectory => ({
  active,
  entries: [entry('Local'), entry('Studio')],
  preparing: null,
})

const moved = (active: string, parked: boolean) =>
  AppMessage.ReceivedEnvironments({ directory: directory(active), parked, focused: true })

const own = threadSummary({ id, title: 'Local notes' })
const calm = threadSummary({ id, title: 'Studio import' })

const other = threadSummary({ id: ThreadId.make('other'), title: 'Studio audit' })

const asking: ThreadSummary = {
  ...calm,
  status: 'Waiting',
  alert: { kind: 'Waiting', count: 1, sequence: 4 },
}

const mounted = Effect.gen(function* () {
  const frames = yield* Queue.unbounded<Workspace>()
  const toasts = yield* windowToasts

  const mount = (
    environment: string,
    parked: boolean,
    workspace: Stream.Stream<Workspace>,
    rows: ReadonlyArray<ThreadSummary>,
    selected: ThreadId | null = null,
  ) =>
    HtmlPlay.make(
      App.pipe(
        Component.provide(
          appServices(
            client,
            workspaceProtocol(workspace, (watched) =>
              Stream.fromIterable(
                rows.flatMap((row) => (row.id === watched ? [threadDetail(row)] : [])),
              ).pipe(Stream.concat(Stream.never)),
            ),
          ),
        ),
      ),
      {
        selected,
        desktop: true,
        parked,
        directory: directory(environment),
        initialPreferences: preferences,
      },
    ).pipe(Effect.provideService(WindowToasts, toasts(environment)))

  const local = yield* mount('local', false, live({ preview: false, threads: [own] }), [own])
  const scope = yield* Scope.fork(yield* Effect.scope)

  const studio = yield* mount(
    'studio',
    true,
    Stream.fromQueue(frames),
    [asking, other],
    other.id,
  ).pipe(Scope.provide(scope))

  const roots = new Map([
    ['local', local.root],
    ['studio', studio.root],
  ])

  const relay = (environment: string) => {
    const event = roots.get(environment)?.emitted.findLast(attentionEvent)

    if (event) {
      receiveAttention(
        { entries: new Map(), rootOf: (owner) => roots.get(owner), changed: () => undefined },
        environment,
        event,
      )
    }

    return TestHost.settle
  }

  const show = (environment: string) => {
    for (const [name, root] of roots) {
      root.send(moved(name, name !== environment))
    }

    return TestHost.settle
  }

  return { frames, local, studio, relay, show, remove: Scope.close(scope, Exit.void) }
})

test('a question on Studio follows the window and opens its own thread, not the equal ID on Local', () =>
  run(
    Effect.gen(function* () {
      const { frames, local, studio, relay, show } = yield* mounted
      const question = Locator.text('Answer needed: Studio import')
      const open = HtmlLocator.role('button', { name: 'View questions' })

      yield* Queue.offer(frames, { preview: false, threads: [calm, other] })

      yield* TestHost.settle

      yield* Queue.offer(frames, { preview: false, threads: [asking, other] })

      yield* local.expect(question).toHaveCount(1)

      yield* local.expect(Locator.text('Studio · harness')).toHaveCount(1)

      yield* show('studio')

      yield* studio.expect(question).toHaveCount(1)

      yield* show('local')

      yield* local.expect(question).toHaveCount(1)

      const before = local.root.model()?.selected

      yield* local.click(open)

      yield* relay('local')

      const choice = studio.root.emitted.findLast((event) => event._tag === 'ChoseEnvironment')

      expect(choice).toMatchObject({ id: 'studio', thread: id })

      if (choice?._tag !== 'ChoseEnvironment') {
        throw new Error('Studio did not ask to open its thread')
      }

      yield* show('studio')

      arrive(studio.root, choice)

      yield* TestHost.settle

      expect([local.root.model()?.selected, studio.root.model()?.selected]).toEqual([before, id])
      expect(studio.root.model()?.openAlerts).toEqual([])
    }),
  ))

test('dismissing a Studio toast over Local ends it for the whole window', () =>
  run(
    Effect.gen(function* () {
      const { frames, local, studio, relay, show } = yield* mounted
      const question = Locator.text('Answer needed: Studio import')

      yield* Queue.offer(frames, { preview: false, threads: [calm, other] })

      yield* TestHost.settle

      yield* Queue.offer(frames, { preview: false, threads: [asking, other] })

      yield* local.expect(question).toHaveCount(1)

      yield* local.click(HtmlLocator.role('button', { name: 'Dismiss notification' }))

      yield* relay('local')

      yield* show('studio')

      expect(studio.root.model()?.openAlerts).toEqual([])

      yield* studio.expect(question).toBeAbsent()
    }),
  ))

test('removing Studio takes its open toast away from the window', () =>
  run(
    Effect.gen(function* () {
      const { frames, local, remove } = yield* mounted
      const question = Locator.text('Answer needed: Studio import')
      const closing = Locator.inside(Locator.attr('data-ending-style'), question)

      yield* Queue.offer(frames, { preview: false, threads: [calm, other] })

      yield* TestHost.settle

      yield* Queue.offer(frames, { preview: false, threads: [asking, other] })

      yield* local.expect(question).toHaveCount(1)

      yield* local.expect(closing).toBeAbsent()

      yield* remove

      yield* local.expect(closing).toExist()
    }),
  ))

test('the open Inbox keeps its counts of Studio without reading the questions again', () =>
  run(
    Effect.gen(function* () {
      const threads = Array.from({ length: 20 }, (_, index) => ({
        ...asking,
        id: ThreadId.make(`question-${index}`),
      }))

      const busy = { ...entry('Studio'), threads }

      const play = yield* HtmlPlay.make(
        App.pipe(
          Component.provide(
            appServices(
              client,
              workspaceProtocol(live({ preview: false, threads: [own] }), () =>
                live(threadDetail(own)),
              ),
            ),
          ),
        ),
        {
          selected: null,
          desktop: true,
          directory: { active: 'local', entries: [entry('Local'), busy], preparing: null },
          initialPreferences: preferences,
        },
      )

      const inbox = HtmlLocator.role('button', { name: /^Inbox/ })

      yield* play.click(inbox)

      const { attention } = environmentPreview(busy)
      let reads = 0

      for (const [index, row] of attention.entries()) {
        Object.defineProperty(attention, index, {
          get: () => {
            reads += 1

            return row
          },
        })
      }

      play.root.send(AppMessage.ToggledProject({ project: own.project }))

      yield* TestHost.settle

      yield* play.expect(inbox).toHaveText('Inbox20')

      yield* play.expect(Locator.text('20 waiting for you')).toExist()

      expect(reads).toBe(0)
    }),
  ))

test('an edit in New chat outlives the confirmation of the start that it replaced', () =>
  run(
    Effect.gen(function* () {
      const project = '/work/harness'
      const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }
      const remoteProject = { owner: 'team', name: 'harness' }
      const inputId = InputId.make('original')
      const offered = workspaceRequests('GetNewChat', 'GetProjectCheckout', 'GetProviderUsage')

      const choices = workspaceHttp(offered).pipe(
        Layer.provide(
          offered.toLayer({
            GetNewChat: () =>
              Effect.succeed({
                ...settings,
                host: 'studio',
                projects: [{ path: project, name: 'harness' }],
                models: [
                  {
                    id: settings.model,
                    name: settings.model,
                    provider: 'Codex',
                    imageInput: false,
                    thinkingLevels: ['medium'],
                    speeds: ['standard'],
                    contextWindow: 272_000,
                  },
                ],
                accounts: [],
                quotas: {},
              }),
            GetProjectCheckout: () =>
              Effect.succeed({
                project,
                current: null,
                branches: [],
                worktrees: [],
                remoteProject,
              }),
            GetProviderUsage: () => Effect.succeed({ accounts: [] }),
          }),
        ),
      )

      const recent = { ...other, lastActivityAt: 1 }

      const started = {
        ...threadDetail(calm),
        timeline: [{ ...userMessage(1, 'Start the audit'), inputId }],
      }

      const play = yield* HtmlPlay.make(
        App.pipe(
          Component.provide(
            appServices(
              choices,
              workspaceProtocol(live({ preview: false, threads: [recent, calm] }), (watched) =>
                live(watched === id ? started : threadDetail(recent)),
              ),
            ),
          ),
        ),
        {
          selected: null,
          desktop: true,
          directory: directory('studio'),
          initialPreferences: preferences,
          initialNewChatDraft: {
            ...blankNewChatDraft,
            project,
            message: { text: 'Start the audit', mentions: [] },
            restored: true,
            settings,
            submitted: {
              ...settings,
              inputId,
              project,
              remoteProject,
              background: true,
              text: 'Start the audit',
              checkout: { _tag: 'NewWorktree', base: 'main' },
            },
          },
        },
      )

      play.root.send(AppMessage.StartedChat({}))

      yield* TestHost.settle

      expect(play.root.model()?.sends).toMatchObject([{ state: 'Unconfirmed' }])

      yield* play.mounted(ChipEditor, edited('Audit the release instead'))

      play.root.send(AppMessage.PickedThread({ id }))

      yield* TestHost.settle

      play.root.send(AppMessage.ConfirmedStart({ inputId, thread: id }))

      yield* TestHost.settle

      expect(play.root.model()).toMatchObject({
        selected: id,
        sends: [],
        newChatDraft: { message: { text: 'Audit the release instead' }, submitted: null },
      })
    }),
  ))
