import { expect, test } from 'bun:test'

import type {
  BackgroundCommand,
  BackgroundLog,
  CommandSummary,
} from '@harness/contracts/background-command'
import type { InputId } from '@harness/contracts/ids'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { AttachmentUpload, InputAttachment } from '@harness/contracts/input-attachment'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  ArchiveReceipt,
  CreateThread,
  SubmitThreadInput,
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  ThreadDetail,
  ThreadFrame,
  Workspace,
} from '@harness/contracts/workspace-rpc'
import { Array as Arr, Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay, TestGlobalEvents, TestMediaQueries } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import {
  imageAttachment,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { mountingHost as host } from './mounting-host.test-utils.ts'
import { defaultPreferences, loadPreferences } from './settings/preferences.ts'
import {
  interruptibleWatch,
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
  unavailable,
} from './workspace-rpc.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { newChatEditor } from './workspace/components/NewChat.test-utils.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadGroupDrafts, loadNewChatDraft, loadSavedDrafts } from './workspace/saved-drafts.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const id = ThreadId.make('mounted-thread')
const answer = 'The work is complete.'
const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }

const snapshot: ThreadDetail = {
  ...settings,
  id,
  title: 'Check mounted thread',
  project: '/work/harness',
  projectName: 'harness',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
  sequence: 12,
  runStartedAt: null,
  timeline: [{ _tag: 'Message', sequence: 11, role: 'Assistant', text: answer, sentAt: null }],
}

const requests = workspaceRequests(
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'GetThread',
  'GetThreadGitHubRemote',
  'GetProviderUsage',
  'GetUsageReport',
  'GetNewChat',
  'GetProjectCheckout',
  'MarkThreadRead',
  'MarkThreadUnread',
  'UploadAttachment',
  'SubmitThreadInput',
  'DeleteBackgroundCommand',
  'ArchiveThread',
  'CreateThread',
  'CreateThreadInGroup',
)

const inboxShortcut = HtmlLocator.role('button', { name: /^Inbox/ })
const transcript = HtmlLocator.role('region', { name: 'Conversation timeline' })

const liveThen = <A>(first: A, next: Effect.Effect<A>) =>
  Stream.succeed(first).pipe(Stream.concat(Stream.fromEffect(next)), Stream.concat(Stream.never))

const requestHttp = (groupStarts: 'Unknown' | undefined, before?: Effect.Effect<void>) =>
  groupStarts === 'Unknown'
    ? workspaceHttp(requests.omit('CreateThreadInGroup'), before)
    : workspaceHttp(requests, before)

const app = (
  markRead: (request: {
    readonly id: ThreadId
    readonly sequence: number
  }) => Effect.Effect<void, WorkspaceError>,
  {
    previews,
    preview = false,
    usage,
    workspace = live({ threads: [snapshot], preview }),
    watchThread = () => live(snapshot),
    background,
    deleteCommand = unavailable,
    beforeRequest,
    create = unavailable,
    groupStarts,
    upload,
    submit = unavailable,
    archive = unavailable,
    markUnread,
    store = KeyValueStore.layerMemory,
  }: {
    readonly previews?: (
      keys: ReadonlyArray<ThreadAlertPreviewKey>,
    ) => Effect.Effect<ReadonlyArray<ThreadAlertPreview>, WorkspaceError>
    readonly preview?: boolean
    readonly usage?: Effect.Effect<ProviderUsage>
    readonly workspace?: Stream.Stream<Workspace, WorkspaceError>
    readonly watchThread?: Parameters<typeof workspaceProtocol>[1]
    readonly background?: Parameters<typeof workspaceProtocol>[2]
    readonly deleteCommand?: (request: {
      readonly id: ThreadId
      readonly commandId: number
      readonly startedAt: number
    }) => Effect.Effect<void, WorkspaceError>
    readonly beforeRequest?: Effect.Effect<void>
    readonly create?: (request: CreateThread) => Effect.Effect<ThreadId, WorkspaceError>
    readonly groupStarts?: 'Unknown'
    readonly upload?: (request: AttachmentUpload) => Effect.Effect<InputAttachment, WorkspaceError>
    readonly submit?: (input: SubmitThreadInput) => Effect.Effect<InputId, WorkspaceError>
    readonly archive?: (request: {
      readonly id: ThreadId
      readonly withRevision?: boolean
    }) => Effect.Effect<typeof ArchiveReceipt.Type, WorkspaceError>
    readonly markUnread?: (request: {
      readonly id: ThreadId
    }) => Effect.Effect<void, WorkspaceError>
    readonly store?: Layer.Layer<KeyValueStore.KeyValueStore>
  } = {},
) => {
  const client = requestHttp(groupStarts, beforeRequest).pipe(
    Layer.provide(
      requests.toLayer({
        GetThreadAlertPreviews: ({ keys }) => previews?.(keys) ?? unavailable(),
        GetThreadRules: () =>
          Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
        GetThread: () => Effect.succeed(snapshot),
        GetThreadGitHubRemote: () => Effect.succeed({ owner: 'acme', name: 'widgets' }),
        GetProviderUsage: () => usage ?? Effect.succeed({ accounts: [] }),
        GetUsageReport: unavailable,
        MarkThreadRead: markRead,
        MarkThreadUnread: (request) => markUnread?.(request) ?? Effect.void,
        GetNewChat: () =>
          Effect.succeed({
            ...settings,
            host: 'fixture',
            projects: [{ path: snapshot.project, name: snapshot.projectName }],
            models: [
              {
                id: settings.model,
                name: settings.model,
                provider: 'Codex',
                imageInput: upload !== undefined,
                thinkingLevels: ['medium'],
                speeds: ['standard'],
                contextWindow: 272_000,
              },
            ],
            accounts: [],
            quotas: {},
          }),
        GetProjectCheckout: ({ project }) =>
          Effect.succeed({ project, current: null, branches: [], worktrees: [] }),
        CreateThread: create,
        CreateThreadInGroup: create,
        UploadAttachment: (request) => upload?.(request) ?? unavailable(),
        SubmitThreadInput: submit,
        DeleteBackgroundCommand: deleteCommand,
        ArchiveThread: archive,
      }),
    ),
  )

  return App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        workspaceWatches(workspaceProtocol(workspace, watchThread, background), {
          token: () => undefined,
          lock: () => undefined,
        }),
        RememberThread.toLayer(() => Effect.void),
        store,
      ),
    ),
  )
}

const alertHost = TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))
const viewQuestions = HtmlLocator.role('button', { name: 'View questions' })

const pendingQuestionAlert = Effect.gen(function* () {
  const other = { ...snapshot, id: ThreadId.make('other'), title: 'Import customers' }

  const waiting = {
    ...other,
    status: 'Waiting',
    alert: { kind: 'Waiting', count: 3, sequence: 17 },
  } as const

  const frames = yield* Queue.unbounded<Workspace>()
  const received = yield* Deferred.make<ReadonlyArray<ThreadAlertPreviewKey>>()
  const reply = yield* Deferred.make<ReadonlyArray<ThreadAlertPreview>>()

  yield* Queue.offer(frames, { preview: false, threads: [snapshot, other] })

  const play = yield* HtmlPlay.make(
    app(() => Effect.void, {
      workspace: Stream.fromQueue(frames),
      watchThread: (target) => live(target === id ? snapshot : waiting),
      previews: (keys) =>
        Deferred.succeed(received, keys).pipe(Effect.andThen(Deferred.await(reply))),
    }),
    { selected: id, initialPreferences: { ...defaultPreferences, inAppNotifications: true } },
  )

  yield* play.expect(transcript).toHaveText(answer)

  yield* Queue.offer(frames, { preview: false, threads: [snapshot, waiting] })

  yield* play.expect(Locator.text('Answer needed: Import customers')).toExist()

  expect(yield* Deferred.await(received)).toEqual([
    { id: ThreadId.make('other'), kind: 'Waiting', sequence: 17 },
  ])

  return { play, reply, other }
})

test('enriches the same in-app alert and opens its coordinator, not the current thread', async () => {
  await Effect.gen(function* () {
    const { play, reply, other } = yield* pendingQuestionAlert

    yield* Deferred.succeed(reply, [
      { id: other.id, kind: 'Waiting', sequence: 17, text: 'Which column?' },
    ])

    yield* play.expect(Locator.text('harness · Which column? (+2 more)')).toExist()

    yield* play.click(viewQuestions)

    expect(play.root.model()?.selected).toBe(other.id)
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('removes the question action when the preview omits the still-listed form', async () => {
  await Effect.gen(function* () {
    const { play, reply } = yield* pendingQuestionAlert

    yield* play.expect(viewQuestions).toExist()

    yield* Deferred.succeed(reply, [])

    yield* TestHost.settle

    expect(play.root.model()?.openAlerts).toEqual([])

    const { host: renderer } = yield* TestHost.TestHost

    renderer
      .mounts()
      .find(({ mount }) => mount.name === 'TrackToast')
      ?.answer({ _tag: 'FinishedExit' })

    yield* play.expect(viewQuestions).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('acknowledges the displayed sequence only when the window gains focus', async () => {
  await Effect.gen(function* () {
    const acknowledged: Array<{ readonly id: ThreadId; readonly sequence: number }> = []

    const play = yield* HtmlPlay.make(
      app((request) =>
        Effect.sync(() => {
          acknowledged.push(request)
        }),
      ),
      { selected: id, initialFocus: false },
    )

    yield* play.expect(transcript).toHaveText(answer)

    expect(acknowledged).toEqual([])

    yield* TestGlobalEvents.fire('window', 'focus')

    yield* TestHost.settle

    expect(acknowledged).toEqual([{ id, sequence: 12 }])
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(host, TestGlobalEvents.layer)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

const sidebar = HtmlLocator.role('complementary', { name: 'Workspace' })

const sidebarButton = (title: string | RegExp) =>
  Locator.inside(sidebar, HtmlLocator.role('button', { name: title }))

const build: BackgroundCommand = {
  id: 17,
  command: 'bun run build',
  name: 'Build',
  completion: 'silent',
  status: 'running',
  startedAt: 0,
  lastLine: 'Bundling',
}

const dock = HtmlLocator.role('region', { name: 'Background commands' })
const commandBadge = HtmlLocator.role('button', { name: 'Background commands' })
const commandButton = (name: string) => Locator.inside(dock, HtmlLocator.role('button', { name }))

test('opens commands from Overview in a closable tab without enabling deletion in preview', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(unavailable, {
        workspace: live({
          preview: true,
          threads: [
            snapshot,
            {
              ...snapshot,
              id: ThreadId.make('worker'),
              coordinator: id,
              title: 'Review',
              status: 'Running',
            },
          ],
        }),
        background: {
          commands: () =>
            Stream.make([
              build,
              { ...build, id: 42, name: 'Tests', status: 'completed', finishedAt: 8000 },
            ]),
          log: () => Stream.make({ output: 'Bundling', truncated: false }),
        },
      }),
      { selected: id },
    )

    const tab = HtmlLocator.role('button', { name: 'Build' })
    const output = HtmlLocator.role('region', { name: 'Command output' })
    const close = HtmlLocator.role('button', { name: 'Close command tab' })

    yield* play.expect(commandBadge).toHaveText('1 command')

    yield* play.expect(HtmlLocator.role('button', { name: 'Workers: 1 running' })).toExist()

    yield* play.click(HtmlLocator.role('button', { name: 'Open the environment panel' }))

    yield* play.expect(commandButton('Delete Tests (#42)')).toBeDisabled()

    yield* play.expect(commandButton('Stop and delete Build (#17)')).toBeDisabled()

    yield* play.expect(close).toBeAbsent()

    yield* play.click(commandButton('View log for Build (#17)'))

    yield* play.expect(output).toHaveText('Bundling')

    yield* play.expect(tab).toHaveAttribute('aria-pressed', 'true')

    yield* play.click(HtmlLocator.role('button', { name: 'Overview' }))

    yield* play.expect(commandButton('View log for Tests (#42)')).toExist()

    yield* play.click(tab)

    yield* play.expect(output).toHaveText('Bundling')

    yield* play.click(close)

    yield* play.expect(tab).toBeAbsent()

    yield* play.expect(commandButton('View log for Build (#17)')).toExist()

    yield* play.expect(HtmlLocator.role('region', { name: 'All workers' })).toExist()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('links the pull request of a watch in the tray and in the open panel at once', async () => {
  const watch: CommandSummary = {
    id: 51,
    name: '#215 checks',
    completion: 'resume',
    status: 'running',
    startedAt: 0,
    watch: true,
    pullRequest: { owner: 'acme', name: 'widgets', number: 215 },
  }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        background: {
          commands: () => live([watch]),
          log: () => Stream.make({ output: 'acme/widgets#215', truncated: false }),
        },
      }),
      { selected: id },
    )

    const link = HtmlLocator.role('link', { name: /#215/u })

    yield* play.click(commandBadge)

    yield* play.click(commandButton('View log for #215 checks (#51)'))

    yield* play.expect(link).toHaveCount(2)

    yield* play
      .expect(Locator.inside(dock, link))
      .toHaveAttribute('href', 'https://github.com/acme/widgets/pull/215')
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('stays in Overview after the open command disappears and returns', async () => {
  const tests = { ...build, id: 42, name: 'Tests' }
  const openBuild = commandButton('View log for Build (#17)')
  const output = HtmlLocator.role('region', { name: 'Command output' })
  const overview = HtmlLocator.role('button', { name: 'Overview' })

  await Effect.gen(function* () {
    const commands = yield* Queue.unbounded<ReadonlyArray<BackgroundCommand>>()

    yield* Queue.offer(commands, [build, tests])

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        background: {
          commands: () => Stream.fromQueue(commands),
          log: () => live({ output: 'Bundling', truncated: false }),
        },
      }),
      { selected: id },
    )

    yield* play.click(HtmlLocator.role('button', { name: 'Open the environment panel' }))

    yield* play.click(openBuild)

    yield* play.expect(output).toHaveText('Bundling')

    yield* Queue.offer(commands, [tests])

    yield* play.expect(overview).toHaveAttribute('aria-pressed', 'true')

    yield* play
      .expect(HtmlLocator.role('button', { name: 'Close the environment panel' }))
      .toExist()

    yield* play.expect(commandButton('View log for Tests (#42)')).toExist()

    yield* play.expect(output).toBeAbsent()

    yield* play.expect(openBuild).toBeAbsent()

    yield* Queue.offer(commands, [build, tests])

    yield* play.expect(openBuild).toExist()

    yield* play.expect(HtmlLocator.role('button', { name: 'Close command tab' })).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('deletes only the selected command, retaining pending state until live removal', async () => {
  const waiting: BackgroundCommand = { ...build, id: 32, name: 'Tests', completion: 'resume' }
  const stopping: BackgroundCommand = { ...build, id: 33, status: 'stopping' }
  const finished: BackgroundCommand = { ...build, id: 34, status: 'completed', finishedAt: 6000 }

  await Effect.gen(function* () {
    const commands = yield* Queue.unbounded<ReadonlyArray<BackgroundCommand>>()

    const requests = yield* Queue.unbounded<{
      readonly id: ThreadId
      readonly commandId: number
      readonly startedAt: number
    }>()

    const removeBuild = commandButton('Stop and delete Build (#17)')
    const removeTests = commandButton('Stop and delete Tests (#32)')

    yield* Queue.offer(commands, [build, waiting, stopping, finished])

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        background: { commands: () => Stream.fromQueue(commands), log: () => Stream.never },
        deleteCommand: (request) =>
          Queue.offer(requests, request).pipe(
            Effect.andThen(request.commandId === 17 ? unavailable() : Effect.void),
          ),
      }),
      { selected: id },
    )

    yield* play.expect(commandBadge).toHaveText('3 commands')

    yield* play.click(commandBadge)

    yield* play
      .expect(Locator.inside(HtmlLocator.role('region', { name: 'Reply' }), dock))
      .toExist()

    yield* play.expect(commandButton('View log for Build (#34)')).toBeAbsent()

    yield* play.click(removeBuild)

    expect(yield* Queue.take(requests)).toEqual({ id, commandId: 17, startedAt: 0 })

    yield* play.expect(Locator.inside(dock, HtmlLocator.role('alert'))).toExist()

    yield* play.expect(removeBuild).toBeDisabled(false)

    yield* play.click(removeTests)

    expect(yield* Queue.take(requests)).toEqual({ id, commandId: 32, startedAt: 0 })

    yield* play.expect(removeTests).toBeDisabled()

    yield* Queue.offer(commands, [build, { ...waiting, status: 'stopping' }])

    yield* play.expect(removeTests).toBeDisabled()

    yield* Queue.offer(commands, [build, { ...waiting, startedAt: 9000 }])

    yield* play.expect(removeTests).toBeDisabled(false)

    yield* Queue.offer(commands, [finished])

    yield* play.expect(dock).toBeAbsent()

    yield* play.expect(commandBadge).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens a tray row in the side panel and releases its log on close and thread change', async () => {
  const other = { ...snapshot, id: ThreadId.make('next-thread'), title: 'Other' }
  const output = HtmlLocator.role('region', { name: 'Command output' })
  const open = commandButton('View log for Build (#17)')

  await Effect.gen(function* () {
    const logs = yield* Queue.unbounded<BackgroundLog>()
    const closed = yield* Queue.unbounded<number>()
    const opened: Array<[ThreadId, number]> = []

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ threads: [snapshot, other], preview: false }),
        watchThread: (thread) => live(thread === id ? snapshot : other),
        background: {
          commands: () => live([build]),
          log: (thread, commandId) => {
            opened.push([thread, commandId])

            return Stream.fromQueue(logs).pipe(Stream.ensuring(Queue.offer(closed, commandId)))
          },
        },
      }),
      { selected: id },
    )

    yield* play.click(commandBadge)

    expect(opened).toEqual([])

    yield* play.click(open)

    yield* Queue.offer(logs, { output: 'first', truncated: false })

    const panel = HtmlLocator.role('complementary', { name: 'Background commands' })

    yield* play.expect(Locator.inside(panel, output)).toHaveText('first')

    yield* Queue.offer(logs, { output: 'second', truncated: true })

    yield* play.expect(output).toHaveText('second')

    yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter log lines' }), 'error')

    yield* Queue.offer(logs, { output: 'Info\nError: directory missing', truncated: true })

    yield* play.expect(output).toHaveText('Error: directory missing')

    yield* play.click(HtmlLocator.role('button', { name: 'Close the commands panel' }))

    expect(yield* Queue.take(closed)).toBe(17)

    yield* play.click(open)

    yield* Queue.offer(logs, { output: 'latest', truncated: true })

    yield* play.expect(output).toHaveText('latest')

    yield* play.click(sidebarButton('Other'))

    expect(yield* Queue.take(closed)).toBe(17)

    yield* play.expect(commandBadge).toHaveAttribute('aria-expanded', 'false')

    yield* play.click(commandBadge)

    yield* play.click(open)

    yield* play.expect(output).toBeAbsent()

    yield* Queue.offer(logs, { output: 'other', truncated: false })

    yield* play.expect(output).toHaveText('other')

    expect(opened).toEqual([
      [id, 17],
      [id, 17],
      [other.id, 17],
    ])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('releases confirmed and superseded archive overlays from the live list', async () => {
  const confirmed = { ...snapshot, id: ThreadId.make('confirmed'), title: 'Confirmed' }
  const skipped = { ...snapshot, id: ThreadId.make('skipped'), title: 'Skipped' }

  await Effect.gen(function* () {
    const frames = yield* Queue.unbounded<Workspace>()

    yield* Queue.offer(frames, {
      threads: [snapshot, confirmed, skipped],
      preview: false,
      archiveRevision: 7,
    })

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: Stream.fromQueue(frames),
        archive: ({ id: target, withRevision }) =>
          withRevision
            ? Effect.succeed({
                revision: target === confirmed.id ? 8 : 9,
                worktree: { _tag: 'None' },
              })
            : Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
      { selected: id },
    )

    yield* play.click(sidebarButton('Archive Confirmed'))

    yield* play.expect(sidebarButton('Undo')).toHaveCount(1)

    yield* play.expect(sidebarButton(confirmed.title)).toHaveCount(0)

    yield* Queue.offer(frames, {
      threads: [
        { ...snapshot, title: 'After confirmation' },
        { ...confirmed, archivedAt: 100 },
        skipped,
      ],
      preview: false,
      archiveRevision: 8,
    })

    yield* play.expect(sidebarButton('After confirmation')).toHaveCount(1)

    yield* Queue.offer(frames, {
      threads: [snapshot, confirmed, skipped],
      preview: false,
      archiveRevision: 8,
    })

    yield* play.expect(sidebarButton(confirmed.title)).toHaveCount(1)

    yield* play.expect(sidebarButton('Undo')).toHaveCount(0)

    yield* play.click(sidebarButton('Archive Skipped'))

    yield* play.expect(sidebarButton('Undo')).toHaveCount(1)

    yield* play.expect(sidebarButton(skipped.title)).toHaveCount(0)

    yield* Queue.offer(frames, {
      threads: [snapshot, confirmed, { ...skipped, status: 'Running' }],
      preview: false,
      archiveRevision: 10,
    })

    yield* play.expect(sidebarButton(skipped.title)).toHaveCount(1)

    yield* play.expect(sidebarButton('Undo')).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

const hoverRow = (name: string) =>
  Locator.make(name, (root) =>
    Locator.tag('li')
      .all(root)
      .filter((row) => HtmlLocator.role('button', { name }).all(row).length > 0),
  )

test('skips a passing hover and releases the next speculative watch while still hovered', async () => {
  const skipped = { ...snapshot, id: ThreadId.make('passing'), title: 'Passing' }

  const held: ThreadDetail = {
    ...snapshot,
    id: ThreadId.make('held'),
    title: 'Held',
    timeline: [
      { _tag: 'Message', sequence: 11, role: 'Assistant', text: 'Prefetched answer', sentAt: null },
    ],
  }

  await Effect.gen(function* () {
    const watches: Array<ThreadId> = []
    const released = yield* Deferred.make<void>()

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ threads: [snapshot, skipped, held], preview: false }),
        watchThread: (thread) =>
          Stream.suspend(() => {
            const reopened = thread === held.id && watches.includes(held.id)

            watches.push(thread)

            if (reopened) {
              return Stream.never
            }

            return thread === held.id
              ? live(held).pipe(Stream.ensuring(Deferred.succeed(released, undefined)))
              : live(thread === id ? snapshot : skipped)
          }),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.fire(hoverRow(skipped.title), 'pointerenter', { pointerType: 'mouse' })

    yield* TestClock.adjust('80 millis')

    yield* play.fire(hoverRow(skipped.title), 'pointerleave', { pointerType: 'mouse' })

    yield* play.fire(hoverRow(held.title), 'pointerenter', { pointerType: 'mouse' })

    yield* TestClock.adjust('80 millis')

    expect(watches).toEqual([id])

    yield* TestClock.adjust('1 second')

    expect(watches).toEqual([id, held.id])
    expect(yield* Deferred.isDone(released)).toBe(false)

    yield* TestClock.adjust('15 seconds')

    expect(yield* Deferred.isDone(released)).toBe(true)
    expect(watches).toEqual([id, held.id])

    yield* play.click(sidebarButton(held.title))

    yield* play.expect(transcript).toHaveText('Prefetched answer')

    yield* play.expect(HtmlLocator.role('button', { name: 'Send message' })).toBeDisabled()

    expect(watches).toEqual([id, held.id, held.id])
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens the prepared successor before archive completes without reading it ahead of the user', async () => {
  const other: ThreadDetail = {
    ...snapshot,
    id: ThreadId.make('next-thread'),
    title: 'Prepare next release',
    timeline: [{ _tag: 'Message', sequence: 11, role: 'Assistant', text: 'Ready.', sentAt: null }],
  }

  await Effect.gen(function* () {
    const result = yield* Deferred.make<typeof ArchiveReceipt.Type>()
    const released = yield* Deferred.make<void>()
    const prepared = yield* Deferred.make<void>()
    const read: Array<ThreadId> = []

    const play = yield* HtmlPlay.make(
      app(
        ({ id: seen }) =>
          Effect.sync(() => {
            read.push(seen)
          }),
        {
          workspace: live({ threads: [snapshot, other], preview: false }),
          watchThread: (thread) =>
            thread === id
              ? live(snapshot).pipe(Stream.ensuring(Deferred.succeed(released, undefined)))
              : Stream.unwrap(
                  Effect.map(Deferred.succeed(prepared, undefined), (first) =>
                    first ? live(other) : Stream.never,
                  ),
                ),
          archive: () => Deferred.await(result),
        },
      ),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.fire(hoverRow(snapshot.title), 'pointerenter', { pointerType: 'mouse' })

    yield* TestClock.adjust('1 second')

    yield* play.expect(transcript).toHaveText(answer)

    expect(read).toEqual([id])
    expect(yield* Deferred.isDone(prepared)).toBe(true)

    yield* play.click(HtmlLocator.role('button', { name: 'Archive Check mounted thread' }))

    yield* play.expect(transcript).toHaveText('Ready.')

    expect(read).toEqual([id, other.id])
    expect(yield* Deferred.isDone(released)).toBe(false)

    yield* Deferred.succeed(result, { revision: 1, worktree: { _tag: 'None' } })

    yield* TestClock.adjust('10 seconds')

    yield* play.click(sidebarButton(other.title))

    yield* TestClock.adjust('1 second')

    expect(yield* Deferred.isDone(released)).toBe(false)

    yield* TestClock.adjust('5 seconds')

    yield* play.expect(transcript).toHaveText('Ready.')

    expect(yield* Deferred.isDone(released)).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

const runningConversation = Effect.gen(function* () {
  const running: ThreadDetail = { ...snapshot, status: 'Running', sequence: 10, timeline: [] }
  const acknowledged: Array<{ readonly id: ThreadId; readonly sequence: number }> = []
  const frames = yield* Queue.unbounded<ThreadDetail>()

  yield* Queue.offer(frames, running)

  const play = yield* HtmlPlay.make(
    app(
      (request) =>
        Effect.sync(() => {
          acknowledged.push(request)
        }),
      {
        workspace: live({ threads: [running], preview: false }),
        watchThread: () => Stream.fromQueue(frames),
      },
    ),
    { selected: id },
  )

  yield* play.expect(Locator.inside(transcript, HtmlLocator.role('status'))).toExist()

  return { play, frames, acknowledged }
})

test('keeps a foreground unread mark until the thread is reopened', async () => {
  await Effect.gen(function* () {
    const seen: ThreadDetail = {
      ...snapshot,
      status: 'Idle',
      alert: { kind: 'Done', sequence: 12 },
    }

    const unread: ThreadDetail = { ...seen, status: 'Done' }
    const reads: Array<number> = []
    const rows = yield* Queue.unbounded<Workspace>()
    const details = yield* Queue.unbounded<ThreadDetail>()

    yield* Queue.offer(rows, { preview: false, threads: [seen] })

    yield* Queue.offer(details, seen)

    const play = yield* HtmlPlay.make(
      app(
        ({ sequence }) =>
          Effect.sync(() => {
            reads.push(sequence)
          }),
        { workspace: Stream.fromQueue(rows), watchThread: () => Stream.fromQueue(details) },
      ),
      { selected: id },
    )

    yield* play.expect(Locator.inside(transcript, Locator.text(answer))).toExist()

    play.root.send({ _tag: 'PickedThreadAction', id, action: 'MarkUnread' })

    yield* Queue.offer(details, unread)

    yield* Queue.offer(rows, { preview: false, threads: [unread] })

    yield* TestHost.settle

    expect(reads).toEqual([])

    yield* play.expect(inboxShortcut).toHaveText('Inbox1')

    play.root.send({ _tag: 'PickedThread', id })

    yield* TestHost.settle

    expect(reads).toEqual([12])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('marks an open failure unread from the selection menu until a newer result', async () => {
  await Effect.gen(function* () {
    const seen: ThreadDetail = {
      ...snapshot,
      status: 'Failed',
      alert: { kind: 'Failed', sequence: 12, reason: 'InvalidRequest', paused: false },
      unseenFailure: false,
    }

    const unread: ThreadDetail = { ...seen, unseenFailure: true }
    const rows = yield* Queue.unbounded<Workspace>()
    const details = yield* Queue.unbounded<ThreadDetail>()
    const marked = yield* Deferred.make<{ readonly id: ThreadId }>()

    yield* Queue.offer(rows, { preview: false, threads: [seen] })

    yield* Queue.offer(details, seen)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: Stream.fromQueue(rows),
        watchThread: () => Stream.fromQueue(details),
        markUnread: (request) => Deferred.succeed(marked, request).pipe(Effect.asVoid),
      }),
      { selected: id },
    )

    const { host: renderer } = yield* TestHost.TestHost

    const reads = () =>
      renderer
        .mounts()
        .filter(({ mount }) => mount.name === 'AcknowledgeThreadRead')
        .map(({ mount }) => mount.args)

    yield* play.expect(Locator.inside(transcript, Locator.text(answer))).toExist()

    yield* play.click(button('Select Check mounted thread'))

    yield* play.click(button('Selection options'))

    yield* play.click(HtmlLocator.role('menuitem', { name: 'Mark unread' }))

    expect(yield* Deferred.await(marked)).toEqual({ id })

    yield* Queue.offer(details, unread)

    yield* Queue.offer(rows, { preview: false, threads: [unread] })

    yield* play.expect(inboxShortcut).toHaveText('Inbox1')

    expect(reads()).toEqual([])

    yield* Queue.offer(details, {
      ...unread,
      alert: { kind: 'Failed', sequence: 14, reason: 'InvalidRequest', paused: false },
      sequence: 14,
    })

    yield* TestHost.settle

    expect(reads()).toEqual([{ id, sequence: 14 }])
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('closes the selection menu for good when the connection drops', async () => {
  await Effect.gen(function* () {
    const live: Workspace = { preview: false, threads: [snapshot] }
    const rows = yield* Queue.unbounded<Workspace | null>()
    const archive = HtmlLocator.role('menuitem', { name: 'Archive' })
    const clear = button('Clear selection')

    yield* Queue.offer(rows, live)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { workspace: interruptibleWatch(rows) }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(button('Select Check mounted thread'))

    yield* play.click(button('Selection options'))

    yield* play.expect(archive).toExist()

    yield* Queue.offer(rows, null)

    yield* play.expect(button('Reconnecting - Open Server settings')).toExist()

    yield* play.expect(archive).toHaveCount(0)

    yield* Queue.offer(rows, live)

    yield* TestClock.adjust('400 millis')

    yield* play.expect(button('Selection options')).toExist()

    yield* play.expect(archive).toHaveCount(0)

    yield* play.press('Escape')

    yield* play.expect(clear).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('views a question without acknowledging it and marks only the subsequent failure event seen', async () => {
  await Effect.gen(function* () {
    const { frames, acknowledged } = yield* runningConversation

    yield* Queue.offer(frames, {
      ...snapshot,
      status: 'Waiting',
      alert: { kind: 'Waiting', sequence: 12, count: 1 },
    })

    yield* TestHost.settle

    expect(acknowledged).toEqual([])

    yield* Queue.offer(frames, {
      ...snapshot,
      status: 'Failed',
      alert: { kind: 'Failed', sequence: 15, reason: 'InvalidRequest', paused: false },
      unseenFailure: true,
      sequence: 17,
    })

    yield* TestHost.settle

    expect(acknowledged).toEqual([{ id, sequence: 15 }])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('acknowledges a run finished behind Settings only after returning to the conversation', async () => {
  await Effect.gen(function* () {
    const { play, frames, acknowledged } = yield* runningConversation

    play.root.send({ _tag: 'PickedSettingsArea', area: 'Threads' })

    yield* play.expect(transcript).toHaveCount(0)

    yield* Queue.offer(frames, snapshot)

    yield* play
      .expect(HtmlLocator.role('region', { name: 'Conversation timeline', hidden: true }))
      .toHaveText(answer)

    expect(acknowledged).toEqual([])

    yield* play.click(HtmlLocator.role('button', { name: 'Close Settings' }))

    yield* play.expect(transcript).toHaveText(answer)

    expect(acknowledged).toEqual([{ id, sequence: 12 }])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('requests no read for a result behind the Inbox overview and one once its thread is shown', async () => {
  await Effect.gen(function* () {
    const { play, frames, acknowledged } = yield* runningConversation

    yield* play.click(inboxShortcut)

    yield* play.expect(transcript).toHaveCount(0)

    yield* Queue.offer(frames, { ...snapshot, alert: { kind: 'Done', sequence: 12 } })

    yield* play
      .expect(HtmlLocator.role('region', { name: 'Conversation timeline', hidden: true }))
      .toHaveText(answer)

    yield* TestHost.settle

    expect(acknowledged).toEqual([])

    yield* play.click(Locator.attr('data-inbox-thread', 'mounted-thread'))

    yield* play.expect(transcript).toHaveText(answer)

    yield* TestHost.settle

    expect(acknowledged).toEqual([{ id: ThreadId.make('mounted-thread'), sequence: 12 }])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('acknowledges only the finished sequence while the conversation stays visible', async () => {
  await Effect.gen(function* () {
    const { play, frames, acknowledged } = yield* runningConversation

    expect(acknowledged).toEqual([])

    yield* Queue.offer(frames, snapshot)

    yield* play.expect(transcript).toHaveText(answer)

    expect(acknowledged).toEqual([{ id, sequence: 12 }])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('retries a transient read acknowledgement without another snapshot', async () => {
  const attempts: Array<number> = []

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(({ sequence }) =>
        Effect.suspend(() => {
          attempts.push(sequence)

          return attempts.length === 1 ? unavailable() : Effect.void
        }),
      ),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    expect(attempts).toEqual([12])

    yield* TestClock.adjust('1 second')

    yield* play.expect(transcript).toHaveText(answer)

    expect(attempts).toEqual([12, 12])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps the preview conversation visible after the new chat shortcut', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(app(unavailable, { preview: true }), { selected: id })

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.press('n', { ctrl: true })

    yield* play.expect(transcript).toHaveText(answer)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens the thread model picker from its toolbar selector', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.expect(HtmlLocator.role('option', { name: settings.model })).toHaveCount(0)

    yield* play.click(HtmlLocator.role('combobox'))

    yield* play.expect(HtmlLocator.role('option', { name: settings.model })).toHaveCount(1)
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('updates sidebar row ages while the workspace list stays unchanged', async () => {
  const active = { ...snapshot, status: 'Idle' as const, lastActivityAt: 100_000 }
  const age = Locator.className('thread-detail')

  await Effect.gen(function* () {
    yield* TestClock.setTime(105_000)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ threads: [active], preview: false }),
        watchThread: () => live(active),
      }),
      { selected: id },
    )

    yield* play.expect(age).toHaveText('5s ago')

    yield* TestClock.adjust('2 seconds')

    yield* play.expect(age).toHaveText('7s ago')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('ends the retry wait on the working line when the retry time passes', async () => {
  const retrying: ThreadDetail = {
    ...snapshot,
    status: 'Running',
    runStartedAt: 100_000,
    timeline: [
      {
        _tag: 'Work',
        sequence: 12,
        open: true,
        startedAt: 100_000,
        finishedAt: null,
        steps: [
          { _tag: 'Retry', sequence: 12, reason: 'RateLimited', attempt: 1, retryAt: 107_000 },
        ],
      },
    ],
  }

  const activity = Locator.className('working-text')

  await Effect.gen(function* () {
    yield* TestClock.setTime(105_000)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ threads: [retrying], preview: false }),
        watchThread: () => live(retrying),
      }),
      { selected: id },
    )

    yield* play.expect(activity).toHaveText('Waiting to retry')

    yield* TestClock.adjust('2 seconds')

    yield* play.expect(activity).toHaveText('Thinking')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens the created thread before its pushed sidebar row arrives', async () => {
  const newId = ThreadId.make('created-thread')
  const title = 'Read the new note'
  const reply = 'The new note is ready.'

  const created: ThreadDetail = {
    ...snapshot,
    id: newId,
    title,
    status: 'Idle',
    timeline: [{ _tag: 'Message', sequence: 11, role: 'Assistant', text: reply, sentAt: null }],
  }

  const row = HtmlLocator.role('button', { name: title })
  const pending = HtmlLocator.role('status', { name: 'Pending user message' })

  await Effect.gen(function* () {
    const pushed = yield* Deferred.make<Workspace>()
    const request = yield* Deferred.make<CreateThread>()
    const accepted = yield* Deferred.make<ThreadId>()
    const watched = yield* Deferred.make<ThreadId>()
    const detail = yield* Deferred.make<ThreadDetail>()

    const workspace = liveThen({ threads: [snapshot], preview: false }, Deferred.await(pushed))

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace,
        watchThread: (thread) =>
          thread === newId
            ? Stream.fromEffect(
                Deferred.succeed(watched, thread).pipe(Effect.andThen(Deferred.await(detail))),
              ).pipe(Stream.concat(Stream.never))
            : live(snapshot),
        create: (input) =>
          Deferred.succeed(request, input).pipe(Effect.andThen(Deferred.await(accepted))),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(HtmlLocator.role('button', { name: 'New chat' }))

    yield* play.mounted(ChipEditor, edited(title))

    yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

    yield* play.expect(pending).toHaveText(title)

    yield* play.expect(Locator.text('Starting chat…')).toExist()

    yield* play.expect(Locator.className('sheet-home')).toHaveCount(1)

    const { inputId } = yield* Deferred.await(request)

    yield* Deferred.succeed(accepted, newId)

    yield* play.expect(Locator.className('sheet-home')).toHaveCount(0)

    expect(yield* Deferred.await(watched)).toBe(newId)

    yield* play
      .expect(HtmlLocator.role('textbox', { name: 'Message draft' }))
      .toHaveAttribute('aria-disabled', 'true')

    yield* play.expect(pending).toHaveText(title)

    yield* Deferred.succeed(detail, {
      ...created,
      timeline: [
        { _tag: 'Message', role: 'User', sequence: 10, sentAt: null, text: title, inputId },
        ...created.timeline,
      ],
    })

    yield* play.expect(transcript).toHaveText(title + reply)

    yield* play.expect(pending).toBeAbsent()

    yield* play.expect(row).toHaveCount(0)

    yield* Deferred.succeed(pushed, { threads: [created, snapshot], preview: false })

    const current = Locator.and(row, Locator.attr('aria-current', 'true'))

    yield* play.expect(Locator.inside(current, Locator.className('thread-title'))).toHaveText(title)
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('delivers a New chat request after switching away before it reaches the server', async () => {
  const newId = ThreadId.make('background-thread')
  const title = 'Review the worktree'

  await Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    const received = yield* Deferred.make<CreateThread>()
    let gate = Effect.void

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        beforeRequest: Effect.suspend(() => gate),
        create: (request) => Deferred.succeed(received, request).pipe(Effect.as(newId)),
      }),
      { selected: id },
    )

    yield* play.click(button('New chat'))

    yield* play.mounted(ChipEditor, edited(title))

    gate = Deferred.await(release)

    yield* play.click(button('Send message'))

    yield* play.click(button(snapshot.title))

    yield* play.expect(transcript).toHaveText(answer)

    expect(yield* Deferred.isDone(received)).toBe(false)

    yield* Deferred.succeed(release, undefined)

    yield* play.expect(transcript).toHaveText(answer)

    expect(yield* Deferred.isDone(received)).toBe(true)

    expect(yield* Deferred.await(received)).toMatchObject({ text: title, background: true })

    yield* play.click(button('New chat'))

    yield* play.expectMount(draftEditor(''))
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('returning to New chat waits for the original upload without sending the file again', async () => {
  const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })
  const uploads: Array<string> = []

  await Effect.gen(function* () {
    const received = yield* Deferred.make<void>()
    const reply = yield* Deferred.make<InputAttachment>()
    const created = yield* Deferred.make<CreateThread>()

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        upload: ({ name }) => {
          uploads.push(name)

          return Deferred.succeed(received, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        },
        create: (request) => Deferred.succeed(created, request).pipe(Effect.as(id)),
      }),
      { selected: id },
    )

    yield* play.click(button('New chat'))

    yield* play.change(HtmlLocator.label('Add attachment'), { files: [file] })

    yield* Deferred.await(received)

    yield* play.click(sidebarButton(snapshot.title))

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(button('New chat'))

    yield* play.expect(button('Send message')).toBeDisabled()

    yield* Deferred.succeed(reply, imageAttachment)

    yield* play.expect(button('Send message')).toBeDisabled(false)

    yield* play.click(button('Send message'))

    expect((yield* Deferred.await(created)).attachmentIds).toEqual([imageAttachment.id])

    expect(uploads).toEqual([imageUpload.name])
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps the latest New chat draft through Settings and a visit to a thread before autosave', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(HtmlLocator.role('button', { name: 'New chat' }))

    yield* play.mounted(ChipEditor, edited('Plan the release'))

    yield* play.click(HtmlLocator.role('button', { name: 'Settings' }))

    yield* play.click(HtmlLocator.role('button', { name: 'Close Settings' }))

    yield* play.expectMount(draftEditor('Plan the release'))

    yield* play.mounted(ChipEditor, edited('Plan the release\nCheck the notes'))

    yield* play.click(sidebarButton(snapshot.title))

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited('Thread reply'))

    yield* play.click(HtmlLocator.role('button', { name: 'New chat' }))

    yield* play.expectMount(draftEditor('Plan the release\nCheck the notes'))
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

const chatDraft = { ...blankNewChatDraft, project: '/work/harness', newWorktree: true }

const draftEditor = (text: string, project: string | null = chatDraft.project) =>
  newChatEditor(edited(text).message, { ...chatDraft, project })

test('recovers a dissolved group from New chat without sending to its replacement or discarding other drafts', async () => {
  const project = snapshot.project
  const group = { id: 'reviews', name: 'Reviews' }
  const target = { project, group: group.id }
  const normal = { ...blankNewChatDraft, project, message: edited('Plan release').message }
  const review = { ...normal, ...target, message: edited('Review totals').message }
  const other = { ...normal, group: 'notes', message: edited('Check notes').message }
  const open = button(/Release Tools.*Review totals.*Open draft/)

  await Effect.gen(function* () {
    const frames = yield* Queue.unbounded<Workspace>()

    const member = { ...snapshot, projectName: 'Release Tools', group }

    yield* Queue.offer(frames, { threads: [member], preview: false })

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { workspace: Stream.fromQueue(frames) }),
      { selected: id, initialNewChatDraft: normal, initialGroupDrafts: [review, other] },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(button('New chat'))

    yield* play.expectMount(draftEditor('Plan release'))

    yield* play.expect(open).toBeAbsent()

    yield* Queue.offer(frames, {
      threads: [
        { ...member, group: { ...group, id: 'replacement' } },
        { ...snapshot, id: ThreadId.make('foreign'), project: '/other', group },
      ],
      preview: false,
    })

    yield* play.click(open)

    yield* play.expectMount(draftEditor('Review totals'))

    yield* play.expect(button('Send message')).toBeDisabled()

    expect(play.root.model()).toMatchObject({ chatProject: '/work/harness', chatGroup: 'reviews' })

    yield* play.mounted(ChipEditor, edited('Keep the totals'))

    yield* play.click(button('Back to New chat'))

    yield* play.expectMount(draftEditor('Plan release'))

    yield* play.click(button(/Keep the totals.*Open draft/))

    yield* play.expectMount(draftEditor('Keep the totals'))

    yield* play.click(button('Discard draft'))

    yield* play.expectMount(draftEditor('Plan release'))

    yield* play.expect(button(/Keep the totals.*Open draft/)).toBeAbsent()

    yield* play.expect(button(/Check notes.*Open draft/)).toExist()
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('restores a group draft, switches before autosave and sends the final edit to that group', async () => {
  const group = { id: 'review', name: 'Release review' }
  const target = { project: snapshot.project, group: group.id }

  const normal = {
    ...blankNewChatDraft,
    project: snapshot.project,
    message: edited('Normal').message,
  }

  const grouped = { ...normal, ...target, message: edited('Saved review').message }

  await Effect.gen(function* () {
    const frames = yield* Queue.unbounded<Workspace>()
    const request = yield* Deferred.make<CreateThread>()

    yield* Queue.offer(frames, { threads: [{ ...snapshot, group }], preview: false })

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: Stream.fromQueue(frames),
        create: (input) => Deferred.succeed(request, input).pipe(Effect.andThen(unavailable())),
      }),
      { selected: id, initialNewChatDraft: normal, initialGroupDrafts: [grouped] },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(button('Group options for Release review'))

    yield* play.click(HtmlLocator.role('menuitem', { name: 'New chat in group' }))

    yield* play.expectMount(draftEditor('Saved review'))

    yield* play.expect(Locator.text('Group: Release review', { exact: false })).toExist()

    yield* play.mounted(ChipEditor, edited('Unsent review'))

    yield* play.click(button('New chat'))

    yield* play.expectMount(draftEditor('Normal'))

    yield* play.mounted(ChipEditor, edited('New normal'))

    play.root.send({ _tag: 'StartedChat', ...target })

    yield* play.expectMount(draftEditor('Unsent review'))

    yield* play.mounted(ChipEditor, edited('Final review'))

    yield* play.click(button('Send message'))

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expectMount(draftEditor('Final review'))

    expect(yield* Deferred.await(request)).toMatchObject({
      project: '/work/harness',
      group: 'review',
      text: 'Final review',
      background: true,
    })

    yield* play.click(button('New chat'))

    yield* play.expectMount(draftEditor('New normal'))

    play.root.send({ _tag: 'StartedChat', project: '/removed' })

    yield* play.expectMount(draftEditor('', null))

    yield* play.click(button('New chat'))

    yield* play.expectMount(draftEditor('New normal'))
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('restores a rejected New chat draft after reload and clears only its draft on retry', async () => {
  const open = HtmlLocator.role('button', { name: 'New chat' })

  const message = {
    text: 'Check @notes.md',
    mentions: [{ start: 6, end: 15, target: { _tag: 'File', path: 'notes.md' } }],
  } as const

  await Effect.gen(function* () {
    const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)

    const rejected = yield* Deferred.make<CreateThread>()

    yield* Effect.scoped(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          app(() => Effect.void, {
            store,
            create: (input) =>
              Deferred.succeed(rejected, input).pipe(Effect.andThen(unavailable())),
          }),
          { selected: id },
        )

        yield* play.expect(transcript).toHaveText(answer)

        yield* play.mounted(ChipEditor, edited('Thread reply'))

        yield* play.click(open)

        yield* play.mounted(ChipEditor, { _tag: 'Edited', message, caret: null })

        yield* play.click(button('Send message'))

        yield* play.expect(HtmlLocator.role('alert')).toExist()

        yield* play.click(sidebarButton(snapshot.title))

        yield* TestClock.adjust('500 millis')
      }),
    )

    const initialNewChatDraft = yield* loadNewChatDraft
    const received = yield* Deferred.make<CreateThread>()
    const created = ThreadId.make('created-after-reload')

    const reloaded = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store,
        create: (input) => Deferred.succeed(received, input).pipe(Effect.as(created)),
        watchThread: (thread) => live({ ...snapshot, id: thread }),
      }),
      { selected: id, initialNewChatDraft },
    )

    yield* reloaded.expect(transcript).toHaveText(answer)

    yield* reloaded.click(open)

    yield* reloaded.expectMount(newChatEditor(message, chatDraft))

    yield* reloaded.click(HtmlLocator.role('button', { name: 'Send message' }))

    const first = yield* Deferred.await(rejected)

    expect(yield* Deferred.await(received)).toMatchObject({
      ...message,
      project: '/work/harness',
      inputId: first.inputId,
    })

    yield* reloaded.expect(transcript).toExist()

    yield* TestClock.adjust('500 millis')

    expect(yield* loadNewChatDraft).toBeNull()

    expect(yield* loadSavedDrafts).toEqual([
      { thread: id, message: { text: 'Thread reply', mentions: [] } },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

const usageReading = (usedPercent: number): ProviderUsage => ({
  accounts: [
    {
      provider: 'Codex',
      id: 'work',
      label: 'Work',
      windows: [{ window: 300, usedPercent, observedAt: 0, resetsAt: 500_000 }],
    },
  ],
})

test('pauses provider reads behind a collapsed rail or closed mobile sidebar and resumes on open', async () => {
  await Effect.gen(function* () {
    const backgroundRead = yield* Deferred.make<void>()
    const hidden = Deferred.succeed(backgroundRead, undefined).pipe(Effect.as(usageReading(99)))
    let response = Effect.succeed(usageReading(32))
    const usage = Effect.suspend(() => response)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { usage }),
      { selected: id },
    )

    yield* play.expect(sidebarButton(/^Usage: .*32% used$/u)).toExist()

    yield* play.click(button('Collapse workspace sidebar'))

    response = hidden

    yield* TestClock.adjust('1 minute')

    expect(yield* Deferred.isDone(backgroundRead)).toBe(false)

    response = Effect.succeed(usageReading(41))

    yield* play.click(button('Expand workspace sidebar'))

    yield* play.expect(sidebarButton(/^Usage: .*41% used$/u)).toExist()

    yield* TestMediaQueries.set('(max-width: 760px)', true)

    yield* play.expect(button('Toggle workspace sidebar')).toHaveAttribute('aria-expanded', 'false')

    response = hidden

    yield* TestClock.adjust('1 minute')

    expect(yield* Deferred.isDone(backgroundRead)).toBe(false)

    response = Effect.succeed(usageReading(53))

    yield* play.click(button('Toggle workspace sidebar'))

    yield* play.expect(sidebarButton(/^Usage: .*53% used$/u)).toExist()
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(host, TestMediaQueries.layer)),
    Effect.runPromise,
  )
})

test('distinguishes pinned accounts and windows without revealing account labels in the sidebar', async () => {
  const usage: ProviderUsage = {
    accounts: [
      {
        provider: 'Codex',
        id: 'b',
        label: 'studio@example.com',
        windows: [
          { window: 300, usedPercent: 26, observedAt: 0, resetsAt: 500_000 },
          { window: 10_080, usedPercent: 14, observedAt: 0, resetsAt: 900_000 },
        ],
      },
      {
        provider: 'Codex',
        id: 'a',
        label: 'work@example.com',
        windows: [{ window: 300, usedPercent: 37, observedAt: 0, resetsAt: 500_000 }],
      },
    ],
  }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { usage: Effect.succeed(usage) }),
      { selected: id },
    )

    const rings = Locator.className('sidebar-accounts')

    yield* play.expect(rings).toHaveText('21')

    yield* play.expect(sidebarButton('Usage: Codex #1 · 5-hour window · 37% used')).toExist()

    yield* play.expect(Locator.text('studio@example.com', { exact: false })).toBeAbsent()

    yield* play.click(
      sidebarButton('Usage: Codex #2 · 5-hour window · 26% used, 7-day window · 14% used'),
    )

    yield* play.click(button('Pin Codex · studio@example.com · 5-hour window'))

    yield* play.click(button('Reorder Codex · studio@example.com'))

    yield* play.click(button('Reorder Codex · work@example.com'))

    yield* play.click(button('Close usage'))

    yield* play.expect(rings).toHaveText('12')

    yield* play.expect(sidebarButton('Usage: Codex #2 · 7-day window · 14% used')).toExist()
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.runPromise)
})

test('keeps the chosen usage windows, account order and percentage mode across the dialog and Settings', async () => {
  const saved = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    const usage: ProviderUsage = {
      accounts: [
        {
          provider: 'Claude',
          id: 'work',
          label: 'Studio',
          windows: [{ window: 'seven_day', usedPercent: 4, observedAt: 0, resetsAt: 800_000 }],
        },
        {
          provider: 'Codex',
          id: 'work',
          label: 'Lab',
          windows: [
            { window: 300, usedPercent: 23, observedAt: 0, resetsAt: 500_000 },
            { window: 10_080, usedPercent: 11, observedAt: 0, resetsAt: 900_000 },
          ],
        },
      ],
    }

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        usage: Effect.succeed(usage),
        store: Layer.succeed(KeyValueStore.KeyValueStore, store),
      }),
      { selected: id },
    )

    yield* play.click(button(/^Usage: Claude .*4% used$/u))

    yield* play.click(button('Pin Codex · Lab · 5-hour window'))

    yield* play.click(button('Reorder Codex · Lab'))

    yield* play.click(button('Reorder Claude · Studio'))

    yield* play.click(button('Usage settings'))

    yield* play.click(HtmlLocator.role('radio', { name: 'Remaining' }))

    yield* play.click(HtmlLocator.role('switch', { name: 'Percentages in sidebar' }))

    yield* play.click(button('Usage settings'))

    yield* play.click(button('Close usage'))

    yield* play.expect(button(/^Usage: Codex .*89% remaining$/u)).toHaveText('89%')

    yield* play.expect(button(/^Usage: Claude .*96% remaining$/u)).toHaveText('96%')

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(button('Settings'))

    yield* play.click(button('Usage'))

    yield* play.click(HtmlLocator.role('radio', { name: 'Limits' }))

    yield* play
      .expect(button('Pin Codex · Lab · 5-hour window'))
      .toHaveAttribute('aria-pressed', 'false')

    yield* play.click(button('Usage settings'))

    yield* play.click(HtmlLocator.role('switch', { name: 'Summary in sidebar' }))

    yield* play.click(button('Usage settings'))

    yield* play.click(button('Close Settings'))

    yield* play.expect(sidebarButton(/^Usage(?::|$)/u)).toBeAbsent()

    return yield* loadPreferences
  }).pipe(Effect.scoped, Effect.provide([alertHost, KeyValueStore.layerMemory]), Effect.runPromise)

  expect(saved.usage).toEqual({
    sidebar: false,
    sidebarPercentages: true,
    percentages: 'Remaining',
    pins: ['["Claude","work","seven_day"]', '["Codex","work",10080]'],
    order: ['Codex:work', 'Claude:work'],
  })
})

const fullStorage: Storage = {
  length: 0,
  clear: () => undefined,
  getItem: () => null,
  key: () => null,
  removeItem: () => undefined,
  setItem: () => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
  },
}

test('warns when a New chat autosave fails and saves the next edit after recovery', async () => {
  await Effect.gen(function* () {
    const memory = yield* KeyValueStore.KeyValueStore

    const full = yield* Effect.provide(
      KeyValueStore.KeyValueStore,
      KeyValueStore.layerStorage(() => fullStorage),
    )

    let writable = false

    const store = Layer.succeed(KeyValueStore.KeyValueStore, {
      ...memory,
      set: (key, value) => (writable ? memory : full).set(key, value),
    })

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { store }),
      { selected: id },
    )

    yield* play.click(button('New chat'))

    yield* play.mounted(ChipEditor, edited('Unsaved'))

    yield* TestClock.adjust('500 millis')

    yield* play
      .expect(HtmlLocator.role('alert'))
      .toHaveText('Draft not saved. Reloading may lose your latest changes.')

    yield* play.click(sidebarButton(snapshot.title))

    yield* play.click(button('New chat'))

    yield* play.expectMount(draftEditor('Unsaved'))

    writable = true

    yield* play.mounted(ChipEditor, edited('Saved now'))

    yield* TestClock.adjust('500 millis')

    yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

    expect((yield* loadNewChatDraft)?.message.text).toBe('Saved now')
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('saves a preference that a switch of the Chat settings changed', async () => {
  const saved = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { store: Layer.succeed(KeyValueStore.KeyValueStore, store) }),
      { selected: id },
    )

    const skills = HtmlLocator.role('switch', { name: 'Show skills in slash menu' })

    yield* play.click(button('Settings'))

    yield* play.click(button('Chat'))

    yield* play.click(skills)

    yield* play.expect(skills).toHaveAttribute('aria-checked', 'false')

    return yield* loadPreferences
  }).pipe(Effect.scoped, Effect.provide([alertHost, KeyValueStore.layerMemory]), Effect.runPromise)

  expect(saved.skillsInSlashMenu).toBe(false)
})

test('warns in Settings when the browser cannot store a changed preference', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { store: KeyValueStore.layerStorage(() => fullStorage) }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(HtmlLocator.role('button', { name: 'Settings' }))

    yield* play.type(HtmlLocator.role('slider', { name: 'Brightness' }), '120')

    yield* play
      .expect(HtmlLocator.role('alert'))
      .toHaveText(
        'Your settings were not savedThis browser could not store them. They reset when you reload.',
      )
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

const edited = (text: string) =>
  ({ _tag: 'Edited', message: { text, mentions: [] }, caret: null }) as const

const withEcho = (input: SubmitThreadInput): ThreadDetail => ({
  ...snapshot,
  sequence: 13,
  timeline: [
    ...snapshot.timeline,
    {
      _tag: 'Message',
      role: 'User',
      sequence: 13,
      sentAt: null,
      text: input.text,
      inputId: input.inputId,
    },
  ],
})

test('retries the original request once when the detail watch recovers before the list detects loss', async () => {
  await Effect.gen(function* () {
    const rows = yield* Queue.unbounded<Workspace | null>()
    const frames = yield* Queue.unbounded<ThreadDetail | null>()
    const sent: Array<SubmitThreadInput> = []
    const workspace = { preview: false, threads: [snapshot] }
    const text = 'Review the estimate'
    const reconnecting = HtmlLocator.role('button', { name: 'Reconnecting - Open Server settings' })

    yield* Queue.offer(rows, workspace)

    yield* Queue.offer(frames, snapshot)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: interruptibleWatch(rows),
        watchThread: () => interruptibleWatch(frames),
        submit: (input) => Effect.sync(() => sent.push(input)).pipe(Effect.andThen(unavailable)),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited(text))

    yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    const original = { id, text, inputId: Arr.getUnsafe(sent, 0).inputId }

    yield* Queue.offer(frames, null)

    yield* TestClock.adjust('400 millis')

    yield* Queue.offer(frames, {
      ...snapshot,
      timeline: [
        { _tag: 'Message', sequence: 11, role: 'Assistant', text: 'Restored', sentAt: null },
      ],
    })

    yield* play.expect(transcript).toHaveText(/^Restored/u)

    yield* play.expect(reconnecting).toBeAbsent()

    yield* Queue.offer(rows, null)

    yield* play.expect(reconnecting).toExist()

    expect(sent).toEqual([original])

    yield* Queue.offer(rows, workspace)

    yield* TestClock.adjust('400 millis')

    yield* play.expect(reconnecting).toBeAbsent()

    expect(sent).toEqual([original, original])

    yield* Queue.offer(rows, null)

    yield* play.expect(reconnecting).toExist()

    yield* Queue.offer(frames, snapshot)

    yield* play.expect(transcript).toHaveText(/^The work is complete/u)

    yield* Queue.offer(rows, workspace)

    yield* TestClock.adjust('400 millis')

    yield* play.expect(reconnecting).toBeAbsent()

    expect(sent).toEqual([original, original])
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('waits for a full thread snapshot after the workspace recovers before sending offline input', async () => {
  await Effect.gen(function* () {
    const rows = yield* Queue.unbounded<Workspace | null>()
    const frames = yield* Queue.unbounded<ThreadDetail | ThreadFrame>()
    const sent: Array<SubmitThreadInput> = []
    const workspace = { preview: false, threads: [snapshot] }

    yield* Queue.offer(rows, workspace)

    yield* Queue.offer(frames, snapshot)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: interruptibleWatch(rows),
        watchThread: () => Stream.fromQueue(frames),
        submit: (input) =>
          Effect.sync(() => {
            sent.push(input)

            return input.inputId
          }),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* Queue.offer(rows, null)

    yield* play
      .expect(HtmlLocator.role('button', { name: 'Reconnecting - Open Server settings' }))
      .toExist()

    yield* play.mounted(ChipEditor, edited('Check the invoice'))

    yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

    const pending = HtmlLocator.role('status', { name: 'Pending user message' })

    yield* play.expect(pending).toHaveText('Check the invoice')

    const inputId = play.root.model()?.drafts[id]?.submission?.input.inputId

    yield* Queue.offer(rows, workspace)

    yield* TestClock.adjust('400 millis')

    yield* play
      .expect(HtmlLocator.role('button', { name: 'Reconnecting - Open Server settings' }))
      .toBeAbsent()

    expect(sent).toEqual([])

    yield* Queue.offer(frames, { _tag: 'Metadata', id, sequence: 12, status: 'Idle' })

    yield* play.expect(pending).toHaveText('Check the invoice')

    expect(sent).toEqual([])

    yield* Queue.offer(frames, { ...snapshot, status: 'Idle' })

    yield* play.expect(pending).toHaveText('Check the invoice')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ id, text: 'Check the invoice', inputId })
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('a live message clears a failed send from storage without another HTTP request', async () => {
  await Effect.gen(function* () {
    const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)
    const received = yield* Deferred.make<SubmitThreadInput>()
    const echo = yield* Deferred.make<ThreadDetail>()

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store,
        submit: (input) => Deferred.succeed(received, input).pipe(Effect.andThen(unavailable)),
        watchThread: () => liveThen(snapshot, Deferred.await(echo)),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited('Check the invoice'))

    yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    const input = yield* Deferred.await(received)

    expect((yield* loadSavedDrafts)[0]?.submitted?.inputId).toBe(input.inputId)

    yield* Deferred.succeed(echo, withEcho(input))

    yield* play.expect(transcript).toHaveText(answer + 'Check the invoice')

    yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

    expect(yield* loadSavedDrafts).toEqual([])
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('reuses the submitted input after reloading before the reply or the next draft save', async () => {
  const send = HtmlLocator.role('button', { name: 'Send message' })
  const text = 'Check the tests'

  await Effect.gen(function* () {
    const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)
    const received = yield* Deferred.make<SubmitThreadInput>()

    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          app(() => Effect.void, {
            store,
            submit: (input) => Deferred.succeed(received, input).pipe(Effect.andThen(Effect.never)),
          }),
          { selected: id },
        )

        yield* play.expect(transcript).toHaveText(answer)

        yield* play.mounted(ChipEditor, edited(text))

        yield* TestClock.adjust('500 millis')

        yield* play.click(send)

        return yield* Deferred.await(received)
      }),
    )

    const initialDrafts = yield* loadSavedDrafts
    const retry = yield* Deferred.make<SubmitThreadInput>()
    const echo = yield* Deferred.make<ThreadDetail>()

    const reloaded = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store,
        submit: (input) => Deferred.succeed(retry, input).pipe(Effect.as(input.inputId)),
        watchThread: () => liveThen(snapshot, Deferred.await(echo)),
      }),
      { selected: id, initialDrafts },
    )

    yield* reloaded
      .expect(HtmlLocator.role('status', { name: 'Pending user message' }))
      .toHaveText(text)

    yield* reloaded.click(HtmlLocator.role('button', { name: 'Retry pending message' }))

    expect(yield* Deferred.await(retry)).toEqual({ id, inputId: first.inputId, text })

    expect((yield* loadSavedDrafts)[0]?.submitted).toEqual(first)

    yield* Deferred.succeed(echo, withEcho(first))

    yield* reloaded
      .expect(HtmlLocator.role('status', { name: 'Pending user message' }))
      .toBeAbsent()

    yield* reloaded.expect(transcript).toHaveText(answer + text)

    expect(yield* loadSavedDrafts).toEqual([])
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('retries the queued request after reload without overwriting the next draft', async () => {
  const retry = HtmlLocator.role('button', { name: 'Retry pending message' })
  const pending = HtmlLocator.role('status', { name: 'Pending user message' })
  const next = { text: 'Next question', mentions: [] }

  await Effect.gen(function* () {
    const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)
    const sent = yield* Deferred.make<SubmitThreadInput>()

    yield* Effect.scoped(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          app(() => Effect.void, {
            store,
            submit: (input) => Deferred.succeed(sent, input).pipe(Effect.as(input.inputId)),
          }),
          { selected: id },
        )

        yield* play.expect(transcript).toHaveText(answer)

        yield* play.mounted(ChipEditor, edited('First question'))

        yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

        yield* play.expect(pending).toHaveText('First question')

        yield* play.expect(retry).toBeAbsent()

        yield* play.mounted(ChipEditor, edited(next.text))

        yield* TestClock.adjust('5 seconds')

        yield* play.expect(retry).toExist()
      }),
    )

    const original = yield* Deferred.await(sent)

    const initialDrafts = yield* loadSavedDrafts

    expect(initialDrafts).toEqual([
      { thread: id, message: next, submitted: original, queued: true },
    ])

    const retried = yield* Deferred.make<SubmitThreadInput>()
    const echo = yield* Deferred.make<ThreadDetail>()

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store,
        submit: (input) => Deferred.succeed(retried, input).pipe(Effect.as(input.inputId)),
        watchThread: () => liveThen(snapshot, Deferred.await(echo)),
      }),
      { selected: id, initialDrafts },
    )

    yield* play.expect(pending).toHaveText('First question')

    yield* play.click(retry)

    expect(yield* Deferred.await(retried)).toEqual({
      id,
      inputId: original.inputId,
      text: 'First question',
    })

    yield* play.expect(pending).toHaveText('First question')

    yield* Deferred.succeed(echo, withEcho(original))

    yield* play.expect(pending).toBeAbsent()

    yield* play.expectMount(
      ChipEditor({ value: next, readOnly: false, acceptsImages: false, autofocus: true }),
    )

    expect(yield* loadSavedDrafts).toEqual([{ thread: id, message: next }])
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('desktop close waits for storage and drains edits made while a draft write is pending', async () => {
  await Effect.gen(function* () {
    const memory = yield* KeyValueStore.KeyValueStore
    const release = yield* Deferred.make<void>()

    const store = Layer.succeed(KeyValueStore.KeyValueStore, {
      ...memory,
      set: (key, value) =>
        key === 'harness/new-chat-draft'
          ? Deferred.await(release).pipe(Effect.andThen(memory.set(key, value)))
          : memory.set(key, value),
    })

    const group = { id: 'review', name: 'Release review' }

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store,
        workspace: live({ threads: [{ ...snapshot, group }], preview: false }),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited('Thread reply'))

    play.root.send({ _tag: 'StartedChat', project: snapshot.project, group: group.id })

    yield* play.expectMount(draftEditor(''))

    yield* play.mounted(ChipEditor, edited('Review notes'))

    yield* play.click(button('New chat'))

    yield* play.mounted(ChipEditor, edited('First'))

    expect(yield* loadSavedDrafts).toEqual([])

    play.root.send({ _tag: 'RequestedDraftFlush' })

    yield* TestHost.settle

    expect(play.root.emitted).toEqual([])
    expect(yield* loadNewChatDraft).toBeNull()

    expect(yield* loadSavedDrafts).toEqual([
      { thread: id, message: { text: 'Thread reply', mentions: [] } },
    ])

    expect(yield* loadGroupDrafts).toMatchObject([
      { group: 'review', project: '/work/harness', message: { text: 'Review notes' } },
    ])

    yield* play.mounted(ChipEditor, edited('Final edit'))

    yield* Deferred.succeed(release, undefined)

    yield* TestHost.settle

    expect(play.root.emitted).toEqual([{ _tag: 'FlushedDrafts', saved: true }])
    expect((yield* loadNewChatDraft)?.message.text).toBe('Final edit')
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('desktop close reports a refused editor write instead of confirming it', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { store: KeyValueStore.layerStorage(() => fullStorage) }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited('Cannot save'))

    play.root.send({ _tag: 'RequestedDraftFlush' })

    yield* TestHost.settle

    expect(play.root.emitted).toEqual([{ _tag: 'FlushedDrafts', saved: false }])
  }).pipe(Effect.scoped, Effect.provide(alertHost), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('saves the latest draft half a second after the first unsaved edit', async () => {
  const saved = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { store: Layer.succeed(KeyValueStore.KeyValueStore, store) }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited('Check'))

    yield* TestClock.adjust('300 millis')

    yield* play.mounted(ChipEditor, edited('Check the tests'))

    yield* TestClock.adjust('200 millis')

    return [yield* store.keys, yield* store.get(`harness/drafts/${id}`), yield* loadSavedDrafts]
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(saved).toEqual([
    [`harness/drafts/${id}`],
    JSON.stringify({ message: { text: 'Check the tests', mentions: [] }, savedAt: 500 }),
    [{ thread: id, message: { text: 'Check the tests', mentions: [] } }],
  ])
})

const workerId = ThreadId.make('mounted-worker')
const workerNote = 'Reading src/api.'
const maximize = HtmlLocator.role('button', { name: 'Maximize the environment panel' })

const worker: ThreadDetail = {
  ...snapshot,
  id: workerId,
  title: 'Audit src/api',
  status: 'Running',
  coordinator: id,
  timeline: [{ _tag: 'Message', sequence: 3, role: 'Assistant', text: workerNote, sentAt: null }],
}

const coordinator: ThreadDetail = { ...snapshot, status: 'Running', workers: [workerId] }

const openWorker = <Model, Msg, Events, Props>(
  play: HtmlPlay.HtmlPlay<Model, Msg, Events, Props>,
) =>
  Effect.gen(function* () {
    yield* play.click(HtmlLocator.role('button', { name: 'Workers: 1 running' }))

    yield* play.click(HtmlLocator.role('button', { name: 'Audit src/api' }))

    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role('region', { name: 'Worker conversation' }),
          Locator.text(workerNote),
        ),
      )
      .toHaveCount(1)
  })

test.each([
  { panel: 'maximized', narrow: false, hide: [maximize], restore: maximize },
  {
    panel: 'narrow',
    narrow: true,
    hide: [],
    restore: HtmlLocator.role('button', { name: 'Close the environment panel' }),
  },
])(
  'acknowledges coordinator output only after the $panel workers panel uncovers it',
  async ({ narrow, hide, restore }) => {
    const merged = 'Merged the audit.'
    const acknowledged: Array<{ readonly sequence: number; readonly visible: boolean }> = []
    let visible = true

    await Effect.gen(function* () {
      const finished = yield* Deferred.make<ThreadDetail>()

      yield* TestMediaQueries.set('(max-width: 1020px)', narrow)

      const play = yield* HtmlPlay.make(
        app(
          ({ sequence }) =>
            Effect.sync(() => {
              acknowledged.push({ sequence, visible })
            }),
          {
            workspace: live({ threads: [coordinator, worker], preview: false }),
            watchThread: (thread) =>
              thread === workerId ? live(worker) : liveThen(coordinator, Deferred.await(finished)),
          },
        ),
        { selected: id },
      )

      yield* openWorker(play)

      yield* Effect.forEach(hide, (control) => play.click(control))

      visible = false

      yield* Deferred.succeed(finished, {
        ...coordinator,
        status: 'Done',
        sequence: 13,
        timeline: [
          ...snapshot.timeline,
          { _tag: 'Message', sequence: 13, role: 'Assistant', text: merged, sentAt: null },
        ],
      })

      yield* play.expect(Locator.inside(sidebar, Locator.attr('data-status', 'Done'))).toExist()

      visible = true

      yield* play.click(restore)

      yield* play.expect(transcript).toHaveText(`${answer}${merged}`)

      expect(acknowledged.filter((entry) => entry.sequence === 13)).toEqual([
        { sequence: 13, visible: true },
      ])
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(host, TestMediaQueries.layer)),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )
  },
)

test('keeps a group draft and explains the refusal when an older server cannot place the chat', () => {
  const grouped = { ...snapshot, group: { id: 'api', name: 'API' } }
  const title = 'Review the contract'

  return Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const created: Array<CreateThread> = []

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ threads: [grouped], preview: false }),
        watchThread: () => live(grouped),
        store: Layer.succeed(KeyValueStore.KeyValueStore, store),
        groupStarts: 'Unknown',
        create: (request) =>
          Effect.sync(() => {
            created.push(request)

            return ThreadId.make('outside-the-group')
          }),
      }),
      { selected: id },
    )

    yield* play.click(button('Group options for API'))

    yield* play.click(HtmlLocator.role('menuitem', { name: 'New chat in group' }))

    yield* play.mounted(ChipEditor, edited(title))

    yield* play.click(button('Send message'))

    yield* play
      .expect(HtmlLocator.role('alert'))
      .toHaveText(
        'The Harness server is older than this page and cannot start this chat. Update the server, then send again.',
      )

    yield* play.expectMount(draftEditor(title))

    expect(created).toEqual([])

    expect(yield* loadGroupDrafts).toMatchObject([
      { project: '/work/harness', group: 'api', message: { text: 'Review the contract' } },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide([alertHost, KeyValueStore.layerMemory]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('stops watching an open worker when a new thread takes over the default selection', async () => {
  const newer: ThreadDetail = { ...snapshot, id: ThreadId.make('newer-thread'), title: 'Newer' }

  await Effect.gen(function* () {
    const closed = yield* Deferred.make<void>()
    const pushed = yield* Deferred.make<Workspace>()

    const workspace = liveThen(
      {
        threads: [coordinator, worker],
        preview: false,
      },
      Deferred.await(pushed),
    )

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace,
        watchThread: (thread) =>
          thread === workerId
            ? live(worker).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)))
            : live(thread === newer.id ? newer : coordinator),
      }),
      { selected: null },
    )

    yield* openWorker(play)

    yield* Deferred.succeed(pushed, { threads: [newer, coordinator, worker], preview: false })

    yield* play
      .expect(HtmlLocator.role('button', { name: newer.title }))
      .toHaveAttribute('aria-current', 'true')

    yield* Deferred.await(closed)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

const asking = (name: string, lastActivityAt: number): ThreadDetail => ({
  ...snapshot,
  id: ThreadId.make(name),
  title: name,
  status: 'Waiting',
  lastActivityAt,
  alert: { kind: 'Waiting', count: 1, sequence: 12 },
  runId: RunId.make('run'),
  pendingQuestion: {
    runId: RunId.make('run'),
    toolCallId: ToolCallId.make('ask-' + name),
    questions: [{ field: 'ShortText', question: 'Which column?', options: [] }],
  },
})

test('stays on an answered thread when its question is cancelled before the server refuses the answer', async () => {
  await Effect.gen(function* () {
    const first = asking('first', 1)
    const second = asking('second', 2)
    const { pendingQuestion: _question, runId: _run, ...closed } = first
    const details = yield* Queue.unbounded<ThreadDetail>()
    const received = yield* Deferred.make<SubmitThreadInput>()
    const refusal = yield* Deferred.make<InputId, WorkspaceError>()

    yield* Queue.offer(details, first)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ preview: false, threads: [first, second] }),
        watchThread: (thread) => (thread === first.id ? Stream.fromQueue(details) : live(second)),
        submit: (input) =>
          Deferred.succeed(received, input).pipe(Effect.andThen(Deferred.await(refusal))),
      }),
      { selected: first.id },
    )

    yield* play.click(inboxShortcut)

    yield* play.click(Locator.attr('data-inbox-thread', 'first'))

    yield* play.type(HtmlLocator.role('textbox', { name: 'Which column?' }), 'legacy_id')

    yield* play.click(HtmlLocator.role('button', { name: 'Submit' }))

    expect(yield* Deferred.await(received)).toMatchObject({
      id: 'first',
      answer: { toolCallId: 'ask-first' },
    })

    yield* Queue.offer(details, { ...closed, status: 'Idle', alert: null, sequence: 13 })

    yield* play.expect(HtmlLocator.role('button', { name: 'Submit' })).toBeAbsent()

    expect(play.root.model()?.selected).toBe(first.id)

    yield* Deferred.fail(refusal, new WorkspaceError({ reason: 'InvalidInput' }))

    yield* TestHost.settle

    expect(play.root.model()?.selected).toBe(first.id)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('restores an answer typed before stepping to another question and back', async () => {
  await Effect.gen(function* () {
    const first = asking('first', 1)
    const second = asking('second', 2)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ preview: false, threads: [first, second] }),
        watchThread: (thread) => live(thread === first.id ? first : second),
      }),
      { selected: first.id },
    )

    const field = HtmlLocator.role('textbox', { name: 'Which column?' })

    yield* play.click(inboxShortcut)

    yield* play.click(Locator.attr('data-inbox-thread', 'first'))

    yield* play.type(field, 'legacy_id')

    yield* play.click(HtmlLocator.role('button', { name: 'Next in queue' }))

    yield* play.expect(HtmlLocator.role('heading', { name: 'second' })).toExist()

    yield* play.expect(field).toHaveValue('')

    yield* play.type(field, 'created_at')

    yield* play.click(HtmlLocator.role('button', { name: 'Previous in queue' }))

    yield* play.expect(HtmlLocator.role('heading', { name: 'first' })).toExist()

    yield* play.expect(field).toHaveValue('legacy_id')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('renders the excerpt of the seventeenth Inbox result from a second request', async () => {
  await Effect.gen(function* () {
    const threads = Array.from({ length: 17 }, (_, index) => ({
      ...snapshot,
      id: ThreadId.make('result-' + String(index + 1)),
      title: 'Result ' + String(index + 1),
      lastActivityAt: index,
      alert: { kind: 'Done' as const, sequence: 101 + index },
    }))

    const requested: Array<ReadonlyArray<ThreadAlertPreviewKey>> = []

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: live({ preview: false, threads: [snapshot, ...threads] }),
        previews: (keys) =>
          Effect.sync(() => {
            requested.push(keys)

            return keys.map((key) => ({ ...key, text: 'Excerpt ' + String(key.sequence) }))
          }),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(inboxShortcut)

    yield* play.expect(Locator.text('Excerpt 117')).toExist()

    expect(requested.map(({ length }) => length).sort((a, b) => a - b)).toEqual([1, 16])

    expect(
      requested
        .flat()
        .map(({ id: thread, kind, sequence }) => [thread, kind, sequence].join(' '))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })),
    ).toEqual(
      threads.map((_, index) => 'result-' + String(index + 1) + ' Done ' + String(101 + index)),
    )

    yield* play.expect(Locator.attr('data-inbox-thread', 'result-17')).toHaveText(/Excerpt 117/)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

const finished = (name: string, sequence: number, lifecycleSequence = sequence) => ({
  ...snapshot,
  id: ThreadId.make(name),
  title: name,
  alert: { kind: 'Done', sequence } as const,
  lifecycleSequence,
})

const lateInbox = (threads: Workspace['threads']) =>
  Effect.gen(function* () {
    const frames = yield* Queue.unbounded<Workspace>()

    const requested: Array<{
      readonly keys: ReadonlyArray<ThreadAlertPreviewKey>
      readonly reply: Deferred.Deferred<ReadonlyArray<ThreadAlertPreview>, WorkspaceError>
    }> = []

    const publish = (rows: Workspace['threads']) =>
      Queue.offer(frames, { preview: false, threads: rows })

    yield* publish(threads)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: Stream.fromQueue(frames),
        watchThread: () => Stream.never,
        previews: (keys) =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<ReadonlyArray<ThreadAlertPreview>, WorkspaceError>()

            requested.push({ keys, reply })

            return yield* Deferred.await(reply)
          }),
      }),
      { selected: null },
    )

    const requests = Effect.map(TestHost.settle, () => requested.splice(0))

    const request = Effect.flatMap(requests, ([first, ...rest]) => {
      expect(rest).toEqual([])

      return Effect.fromNullishOr(first)
    })

    const row = (name: string) =>
      play.expect(
        Locator.inside(
          Locator.attr('data-inbox-thread', name),
          Locator.className('inbox-row-text'),
        ),
      )

    return { play, publish, requests, request, row }
  })

const review = { id: ThreadId.make('review'), kind: 'Done', sequence: 49 } as const
const notes = { id: ThreadId.make('notes'), kind: 'Done', sequence: 18 } as const

const inboxRows = (reviewed: number, noted = 18, sequence = 49) => [
  finished('notes', 18, noted),
  finished('review', sequence, reviewed),
]

test('shows a report that arrives after its run while the Inbox stays open', async () => {
  await Effect.gen(function* () {
    const { play, publish, request, row } = yield* lateInbox(inboxRows(49))

    yield* play.click(inboxShortcut)

    const opened = yield* request

    expect(opened.keys).toEqual([notes, review])

    yield* Deferred.succeed(opened.reply, [
      { ...notes, text: 'Version 2.4 goes out next.' },
      { ...review, text: null },
    ])

    yield* row('notes').toHaveText('Version 2.4 goes out next.')

    yield* row('review').toHaveText('Finished')

    yield* publish(inboxRows(50))

    const late = yield* request

    expect(late.keys).toEqual([review])

    yield* publish(inboxRows(51))

    const latest = yield* request

    expect(latest.keys).toEqual([review])

    yield* Deferred.succeed(latest.reply, [{ ...review, text: 'The import skips empty rows.' }])

    yield* row('review').toHaveText('The import skips empty rows.')

    yield* Deferred.succeed(late.reply, [{ ...review, text: null }])

    yield* publish(inboxRows(52))

    expect((yield* request).keys).toEqual([review])

    yield* row('review').toHaveText('The import skips empty rows.')

    yield* row('notes').toHaveText('Version 2.4 goes out next.')

    yield* publish(inboxRows(60, 18, 60))

    expect((yield* request).keys).toEqual([{ ...review, sequence: 60 }])

    yield* row('review').toHaveText('Finished')

    yield* row('notes').toHaveText('Version 2.4 goes out next.')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps a late report while another late row waits, fails or reads again', async () => {
  await Effect.gen(function* () {
    const { play, publish, request, row } = yield* lateInbox(inboxRows(49))
    const unavailable = new WorkspaceError({ reason: 'Unavailable' })

    yield* play.click(inboxShortcut)

    yield* Deferred.succeed((yield* request).reply, [
      { ...notes, text: 'Version 2.4 goes out next.' },
      { ...review, text: null },
    ])

    yield* row('notes').toHaveText('Version 2.4 goes out next.')

    yield* publish(inboxRows(50, 19))

    const both = yield* request

    expect(both.keys).toEqual([notes, review])

    yield* publish(inboxRows(50, 20))

    const alone = yield* request

    expect(alone.keys).toEqual([notes])

    yield* Deferred.succeed(both.reply, [
      { ...notes, text: 'A superseded answer.' },
      { ...review, text: 'The import skips empty rows.' },
    ])

    yield* row('review').toHaveText('The import skips empty rows.')

    yield* row('notes').toHaveText('Version 2.4 goes out next.')

    yield* Deferred.fail(alone.reply, unavailable)

    yield* TestHost.settle

    yield* row('review').toHaveText('The import skips empty rows.')

    yield* row('notes').toHaveText('Version 2.4 goes out next.')

    yield* publish(inboxRows(51, 20))

    const next = yield* request

    expect(next.keys).toEqual([review])

    yield* publish(inboxRows(51, 21))

    yield* Deferred.succeed((yield* request).reply, [{ ...notes, text: 'Version 2.5 is ready.' }])

    yield* row('notes').toHaveText('Version 2.5 is ready.')

    yield* row('review').toHaveText('The import skips empty rows.')

    yield* Deferred.fail(next.reply, unavailable)

    yield* TestHost.settle

    yield* row('review').toHaveText('The import skips empty rows.')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens eighteen late rows in two requests and reads only a changed row after that', async () => {
  await Effect.gen(function* () {
    const names = Array.from({ length: 18 }, (_, index) => 'late-' + String(index + 1))

    const rows = (rest: number, last = rest) =>
      names.map((name) => finished(name, 100, name === 'late-18' ? last : rest))

    const { play, publish, requests, request, row } = yield* lateInbox(rows(101))

    const answered = (text: string) =>
      Effect.flatMap(requests, (received) =>
        Effect.as(
          Effect.forEach(received, ({ keys, reply }) =>
            Deferred.succeed(
              reply,
              keys.map((key) => ({ ...key, text })),
            ),
          ),
          received.map(({ keys }) => keys.length),
        ),
      )

    yield* publish(rows(102))

    expect(yield* requests).toEqual([])

    yield* play.click(inboxShortcut)

    expect(yield* answered('First report')).toEqual([16, 2])

    yield* row('late-18').toHaveText('First report')

    yield* publish(rows(102, 103))

    expect((yield* request).keys.map(({ id: thread }) => thread)).toEqual([
      ThreadId.make('late-18'),
    ])

    yield* row('late-1').toHaveText('First report')

    yield* publish(rows(104))

    expect(yield* answered('Second report')).toEqual([16, 2])

    yield* row('late-1').toHaveText('Second report')

    yield* play.click(inboxShortcut)

    yield* publish(rows(104, 105))

    expect(yield* requests).toEqual([])

    yield* play.click(inboxShortcut)

    expect(yield* answered('Third report')).toEqual([1])

    yield* row('late-18').toHaveText('Third report')

    yield* row('late-1').toHaveText('Second report')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})
