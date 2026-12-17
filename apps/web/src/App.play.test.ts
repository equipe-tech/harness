import { expect, test } from 'bun:test'

import type { BackgroundCommand, BackgroundLog } from '@harness/contracts/background-command'
import type { InputId } from '@harness/contracts/ids'
import { RunId, ThreadId } from '@harness/contracts/ids'
import type { AttachmentUpload, InputAttachment } from '@harness/contracts/input-attachment'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type {
  ArchiveResult,
  CreateThread,
  SteerThreadRun,
  SubmitThreadInput,
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  ThreadDetail,
  ThreadFrame,
  Workspace,
  WorktreeOutcome,
} from '@harness/contracts/workspace-rpc'
import { Array as Arr, Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcGroup } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay, TestGlobalEvents, TestMediaQueries } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import {
  imageAttachment,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { App } from './App.ts'
import { defaultPreferences, loadPreferences } from './settings/preferences.ts'
import { interruptibleWatch, workspaceHttp, workspaceProtocol } from './workspace-rpc.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadNewChatDraft, loadSavedDrafts } from './workspace/saved-drafts.ts'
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

const requests = Array.from(WorkspaceRpc.requests.values())

const workspaceRequests = RpcGroup.make(
  ...requests.filter(
    (rpc) =>
      rpc._tag === 'GetThreadAlertPreviews' ||
      rpc._tag === 'GetThread' ||
      rpc._tag === 'GetProviderUsage' ||
      rpc._tag === 'GetThreadLocation' ||
      rpc._tag === 'GetNewChat' ||
      rpc._tag === 'GetProjectCheckout',
  ),
  ...requests.filter(
    (rpc) =>
      rpc._tag === 'MarkThreadRead' ||
      rpc._tag === 'PinThread' ||
      rpc._tag === 'UploadAttachment' ||
      rpc._tag === 'SubmitThreadInput' ||
      rpc._tag === 'SteerThreadRun' ||
      rpc._tag === 'DeleteBackgroundCommand' ||
      rpc._tag === 'ArchiveThread' ||
      rpc._tag === 'CreateThread',
  ),
)

const transcript = HtmlLocator.role('region', { name: 'Conversation timeline' })
const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

const liveValue = <A>(value: A) => Stream.succeed(value).pipe(Stream.concat(Stream.never))

const app = (
  markRead: (request: {
    readonly id: ThreadId
    readonly sequence: number
  }) => Effect.Effect<void, WorkspaceError>,
  {
    previews,
    preview = false,
    usage,
    workspace = liveValue({ threads: [snapshot], preview }),
    watchThread = () => liveValue(snapshot),
    background,
    deleteCommand = unavailable,
    beforeRequest,
    create = unavailable,
    upload,
    submit = unavailable,
    steer,
    archive = unavailable,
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
    readonly upload?: (request: AttachmentUpload) => Effect.Effect<InputAttachment, WorkspaceError>
    readonly submit?: (input: SubmitThreadInput) => Effect.Effect<InputId, WorkspaceError>
    readonly steer?: (input: SteerThreadRun) => Effect.Effect<InputId, WorkspaceError>
    readonly archive?: (request: {
      readonly id: ThreadId
      readonly withRevision?: boolean
    }) => Effect.Effect<typeof ArchiveResult.Type, WorkspaceError>
    readonly store?: Layer.Layer<KeyValueStore.KeyValueStore>
  } = {},
) => {
  const client = workspaceHttp(workspaceRequests, beforeRequest).pipe(
    Layer.provide(
      workspaceRequests.toLayer({
        GetThreadAlertPreviews: ({ keys }) => previews?.(keys) ?? unavailable(),
        GetThread: () => Effect.succeed(snapshot),
        GetProviderUsage: () => usage ?? Effect.succeed({ accounts: [] }),
        MarkThreadRead: markRead,
        PinThread: () => Effect.void,
        GetThreadLocation: unavailable,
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
        UploadAttachment: (request) => upload?.(request) ?? unavailable(),
        SubmitThreadInput: submit,
        SteerThreadRun: (input) => steer?.(input) ?? unavailable(),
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

const host = Layer.effect(
  TestHost.TestHost,
  Effect.map(TestHost.TestHost, (service) => ({
    ...service,
    host: { ...service.host, runsMounts: true },
  })),
).pipe(Layer.provideMerge(TestHost.layer()), Layer.provideMerge(TestClock.layer()))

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
      watchThread: (target) => liveValue(target === id ? snapshot : waiting),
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

test('shows saved work while acknowledging it is still pending', async () => {
  const received = Deferred.makeUnsafe<{ readonly id: ThreadId; readonly sequence: number }>()
  const release = Deferred.makeUnsafe<void>()

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app((request) =>
        Deferred.succeed(received, request).pipe(Effect.andThen(Deferred.await(release))),
      ),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    expect(yield* Deferred.await(received)).toEqual({ id, sequence: 12 })

    yield* Deferred.succeed(release, undefined)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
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
        preview: true,
        workspace: liveValue({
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

    yield* play.click(HtmlLocator.role('button', { name: 'Open the workers panel' }))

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
          log: () => liveValue({ output: 'Bundling', truncated: false }),
        },
      }),
      { selected: id },
    )

    yield* play.click(HtmlLocator.role('button', { name: 'Open the workers panel' }))

    yield* play.click(openBuild)

    yield* play.expect(output).toHaveText('Bundling')

    yield* Queue.offer(commands, [tests])

    yield* play.expect(overview).toHaveAttribute('aria-pressed', 'true')

    yield* play.expect(HtmlLocator.role('button', { name: 'Close the workers panel' })).toExist()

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
        workspace: liveValue({ threads: [snapshot, other], preview: false }),
        watchThread: (thread) => liveValue(thread === id ? snapshot : other),
        background: {
          commands: () => liveValue([build]),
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
          Effect.succeed(
            withRevision
              ? { revision: target === confirmed.id ? 8 : 9, worktree: { _tag: 'None' } }
              : { _tag: 'None' },
          ),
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
        workspace: liveValue({ threads: [snapshot, skipped, held], preview: false }),
        watchThread: (thread) =>
          Stream.suspend(() => {
            const reopened = thread === held.id && watches.includes(held.id)

            watches.push(thread)

            if (reopened) {
              return Stream.never
            }

            return thread === held.id
              ? liveValue(held).pipe(Stream.ensuring(Deferred.succeed(released, undefined)))
              : liveValue(thread === id ? snapshot : skipped)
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
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('opens the prepared successor before archive completes without reading it ahead of the user', async () => {
  const other: ThreadDetail = {
    ...snapshot,
    id: ThreadId.make('next-thread'),
    title: 'Prepare next release',
    timeline: [{ _tag: 'Message', sequence: 11, role: 'Assistant', text: 'Ready.', sentAt: null }],
  }

  await Effect.gen(function* () {
    const result = yield* Deferred.make<WorktreeOutcome>()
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
          workspace: liveValue({ threads: [snapshot, other], preview: false }),
          watchThread: (thread) =>
            thread === id
              ? liveValue(snapshot).pipe(Stream.ensuring(Deferred.succeed(released, undefined)))
              : Stream.unwrap(
                  Effect.map(Deferred.succeed(prepared, undefined), (first) =>
                    first ? liveValue(other) : Stream.never,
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

    yield* Deferred.succeed(result, { _tag: 'None' })

    yield* TestClock.adjust('10 seconds')

    yield* play.click(sidebarButton(other.title))

    yield* TestClock.adjust('1 second')

    expect(yield* Deferred.isDone(released)).toBe(false)

    yield* TestClock.adjust('5 seconds')

    yield* play.expect(transcript).toHaveText('Ready.')

    expect(yield* Deferred.isDone(released)).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps the destination, new-tab target, title and bold label of an assistant GitHub link', async () => {
  const text = '[**#214**](https://github.com/acme/app/pull/214 "Open pull request")'
  const link = Locator.inside(transcript, HtmlLocator.role('link', { name: '#214' }))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        watchThread: () =>
          liveValue({
            ...snapshot,
            timeline: [{ _tag: 'Message', sequence: 11, role: 'Assistant', text, sentAt: null }],
          }),
      }),
      { selected: id },
    )

    yield* play.expect(link).toHaveAttributes({
      href: 'https://github.com/acme/app/pull/214',
      target: '_blank',
      title: 'Open pull request',
    })

    yield* play.expect(Locator.inside(link, Locator.tag('strong'))).toHaveText('#214')
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
        workspace: liveValue({ threads: [running], preview: false }),
        watchThread: () => Stream.fromQueue(frames),
      },
    ),
    { selected: id },
  )

  yield* play.expect(Locator.inside(transcript, HtmlLocator.role('status'))).toExist()

  return { play, frames, acknowledged }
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
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('updates Activity row ages while the workspace list stays unchanged', async () => {
  const active = { ...snapshot, lastActivityAt: 100_000 }
  const age = Locator.className('row-age')

  await Effect.gen(function* () {
    yield* TestClock.setTime(105_000)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: liveValue({ threads: [active], preview: false }),
        watchThread: () => liveValue(active),
      }),
      { selected: id },
    )

    yield* play.click(HtmlLocator.role('button', { name: 'Activity' }))

    yield* play.expect(age).toHaveText('5s')

    yield* TestClock.adjust('2 seconds')

    yield* play.expect(age).toHaveText('7s')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('names the run activity and counts its time without a new thread snapshot', async () => {
  const running = { ...snapshot, status: 'Running', runStartedAt: 100_000 } as const
  const elapsed = Locator.className('working-elapsed')

  await Effect.gen(function* () {
    yield* TestClock.setTime(105_000)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: liveValue({ threads: [running], preview: false }),
        watchThread: () => liveValue(running),
      }),
      { selected: id },
    )

    yield* play.expect(Locator.className('working-text')).toHaveText('Thinking')

    yield* play.expect(elapsed).toHaveText('for 5s')

    yield* TestClock.adjust('1 second')

    yield* play.expect(elapsed).toHaveText('for 6s')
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
        workspace: liveValue({ threads: [retrying], preview: false }),
        watchThread: () => liveValue(retrying),
      }),
      { selected: id },
    )

    yield* play.expect(activity).toHaveText('Waiting to retry')

    yield* TestClock.adjust('2 seconds')

    yield* play.expect(activity).toHaveText('Thinking')
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('expires an acknowledged pin after five seconds without a workspace update', async () => {
  const other = { ...snapshot, id: ThreadId.make('pin-target'), title: 'Pin target' }
  const target = HtmlLocator.role('button', { name: other.title })
  const position = (index: string) => Locator.inside(Locator.attr('aria-posinset', index), target)

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: liveValue({ threads: [snapshot, other], preview: false }),
      }),
      { selected: id },
    )

    yield* play.expect(position('2')).toExist()

    yield* play.click(HtmlLocator.role('button', { name: 'Pin target options' }))

    yield* play.click(HtmlLocator.role('menuitem', { name: 'Pin to top' }))

    yield* TestClock.adjust('4999 millis')

    yield* play.expect(position('1')).toExist()

    yield* TestClock.adjust('1 millis')

    yield* play.expect(position('2')).toExist()
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
    const detail = yield* Deferred.make<ThreadDetail>()

    const workspace = Stream.succeed<Workspace>({ threads: [snapshot], preview: false }).pipe(
      Stream.concat(Stream.fromEffect(Deferred.await(pushed))),
      Stream.concat(Stream.never),
    )

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace,
        watchThread: (thread) =>
          thread === newId
            ? Stream.fromEffect(Deferred.await(detail)).pipe(Stream.concat(Stream.never))
            : liveValue(snapshot),
        create: (input) =>
          Deferred.succeed(request, input).pipe(Effect.andThen(Deferred.await(accepted))),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(HtmlLocator.role('button', { name: 'New chat' }))

    yield* play.mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: title, mentions: [] },
      caret: null,
    })

    yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

    yield* play.expect(pending).toHaveText(title)

    yield* play.expect(Locator.text('Starting chat…')).toExist()

    const { inputId } = yield* Deferred.await(request)

    yield* Deferred.succeed(accepted, newId)

    yield* play.expect(Locator.text('Opening conversation…')).toExist()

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

    yield* play.expect(Locator.and(row, Locator.attr('aria-current', 'true'))).toHaveText(title)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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

    yield* play.mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: title, mentions: [] },
      caret: null,
    })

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

    yield* play.expectMount(
      ChipEditor({
        value: { text: '', mentions: [] },
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('keeps the latest New chat draft through Settings and a visit to a thread before autosave', async () => {
  const planned = { text: 'Plan the release', mentions: [] }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(HtmlLocator.role('button', { name: 'New chat' }))

    yield* play.mounted(ChipEditor, { _tag: 'Edited', message: planned, caret: null })

    yield* play.click(HtmlLocator.role('button', { name: 'Settings' }))

    yield* play.click(HtmlLocator.role('button', { name: 'Close Settings' }))

    yield* play.expectMount(
      ChipEditor({ value: planned, readOnly: false, acceptsImages: false, autofocus: true }),
    )

    yield* play.mounted(ChipEditor, edited('Plan the release\nCheck the notes'))

    yield* play.click(sidebarButton(snapshot.title))

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited('Thread reply'))

    yield* play.click(HtmlLocator.role('button', { name: 'New chat' }))

    yield* play.expectMount(
      ChipEditor({
        value: { text: 'Plan the release\nCheck the notes', mentions: [] },
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
        watchThread: (thread) => liveValue({ ...snapshot, id: thread }),
      }),
      { selected: id, initialNewChatDraft },
    )

    yield* reloaded.expect(transcript).toHaveText(answer)

    yield* reloaded.click(open)

    yield* reloaded.expectMount(
      ChipEditor({ value: message, readOnly: false, acceptsImages: false, autofocus: true }),
    )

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
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })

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

test('refreshes the dialog and sidebar without waiting for a fresh quota to expire', async () => {
  await Effect.gen(function* () {
    let reading = usageReading(32)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { usage: Effect.sync(() => reading) }),
      { selected: id },
    )

    yield* play.click(sidebarButton(/^Usage: .*32% used$/u))

    const amount = Locator.className('usage-amount')

    yield* play.expect(amount).toHaveText('32% used')

    reading = usageReading(47)

    yield* play.click(button('Refresh usage'))

    yield* play.expect(amount).toHaveText('47% used')

    yield* play.click(button('Close usage'))

    yield* play.expect(sidebarButton(/^Usage: .*47% used$/u)).toExist()
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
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

    const summary =
      'Usage: Codex #2 · 5-hour window · 26% used, Codex #1 · 5-hour window · 37% used'

    yield* play.expect(sidebarButton(summary)).toHaveAttribute('title', summary)

    yield* play.click(sidebarButton(summary))

    yield* play.click(button('Pin Codex · studio@example.com · 7-day window'))

    yield* play.click(button('Reorder Codex · studio@example.com'))

    yield* play.click(button('Reorder Codex · work@example.com'))

    yield* play.click(button('Close usage'))

    yield* play
      .expect(
        sidebarButton(/^Usage: Codex #1 .*37% used, Codex #2 .*26% used, Codex #2 .*14% used$/u),
      )
      .toHaveText(/^#137% 5h#226% 5h14% wk/u)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.runPromise,
  )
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

    yield* play.click(button(/^Usage: Claude .*4% used.*Codex .*23% used/u))

    yield* play.click(button('Pin Codex · Lab · 7-day window'))

    yield* play.click(button('Pin Codex · Lab · 5-hour window'))

    yield* play.click(button('Reorder Codex · Lab'))

    yield* play.click(button('Reorder Claude · Studio'))

    yield* play.click(button('Usage settings'))

    yield* play.click(HtmlLocator.role('radio', { name: 'Remaining' }))

    yield* play.click(button('Usage settings'))

    yield* play.click(button('Close usage'))

    yield* play.expect(button(/^Usage: Codex .*89% remaining, Claude .*96% remaining$/u)).toExist()

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.click(button('Settings'))

    yield* play.click(button('Usage'))

    yield* play
      .expect(button('Pin Codex · Lab · 5-hour window'))
      .toHaveAttribute('aria-pressed', 'false')

    yield* play.click(button('Usage settings'))

    yield* play.click(HtmlLocator.role('switch', { name: 'Summary in sidebar' }))

    yield* play.click(button('Usage settings'))

    yield* play.click(button('Close Settings'))

    yield* play.expect(sidebarButton(/^Usage(?::|$)/u)).toBeAbsent()

    return yield* loadPreferences
  }).pipe(
    Effect.scoped,
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.runPromise,
  )

  expect(saved.usage).toEqual({
    sidebar: false,
    percentages: 'Remaining',
    pins: ['["Claude","work","seven_day"]', '["Codex","work",10080]'],
    order: ['Codex:work', 'Claude:work'],
  })
})

test('applies a wide chat selection to the shell and restores it from browser preferences', async () => {
  const saved = await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, { store: Layer.succeed(KeyValueStore.KeyValueStore, store) }),
      { selected: id },
    )

    const shell = Locator.className('shell')

    yield* play.expect(shell).toHaveAttribute('data-chat-width', 'default')

    yield* play.click(HtmlLocator.role('button', { name: 'Settings' }))

    yield* play.click(HtmlLocator.role('combobox', { name: 'Chat width' }))

    yield* play.click(HtmlLocator.role('option', { name: 'Wide' }))

    yield* play.expect(shell).toHaveAttribute('data-chat-width', 'wide')

    return yield* loadPreferences
  }).pipe(
    Effect.scoped,
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(saved.chatWidth).toBe('Wide')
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

    yield* play.expectMount(
      ChipEditor({
        value: { text: 'Unsaved', mentions: [] },
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )

    writable = true

    yield* play.mounted(ChipEditor, edited('Saved now'))

    yield* TestClock.adjust('500 millis')

    yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

    expect((yield* loadNewChatDraft)?.message.text).toBe('Saved now')
  }).pipe(
    Effect.scoped,
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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

test('saves the targeted steer before RPC and settles a queued echo without losing the next edit', async () => {
  await Effect.gen(function* () {
    const runId = RunId.make('in-progress')
    const thread = { ...snapshot, status: 'Running', runId } as const
    const message = edited('Only review the first file').message
    const next = edited('Keep this draft.')
    const frames = yield* Queue.unbounded<ThreadDetail>()
    const received = yield* Deferred.make<SteerThreadRun>()
    const receipt = yield* Deferred.make<InputId>()
    const pending = HtmlLocator.role('status', { name: 'Pending user message' })

    yield* Queue.offer(frames, thread)

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store: Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore),
        workspace: liveValue({ threads: [thread], preview: false }),
        watchThread: () => Stream.fromQueue(frames),
        steer: (input) =>
          Deferred.succeed(received, input).pipe(Effect.andThen(Deferred.await(receipt))),
      }),
      { selected: id },
    )

    const button = HtmlLocator.role('button', { name: 'Steer run' })
    const stop = HtmlLocator.role('button', { name: 'Stop run' })

    yield* play.expect(stop).toBeDisabled(false)

    yield* play.mounted(ChipEditor, edited(message.text))

    yield* play.click(button)

    const steer = yield* Deferred.await(received)

    expect(steer).toEqual({ id, runId, inputId: expect.any(String), text: message.text })
    expect(yield* loadSavedDrafts).toEqual([{ thread: id, message, steer, pending: true }])

    yield* Deferred.succeed(receipt, steer.inputId)

    yield* play.expect(pending).toHaveText(message.text)

    yield* play.expect(stop).toBeDisabled(false)

    yield* play.mounted(ChipEditor, next)

    yield* play.expect(button).toBeDisabled()

    yield* TestClock.adjust('500 millis')

    expect(yield* loadSavedDrafts).toEqual([
      { thread: id, message: next.message, steer, queued: true },
    ])

    yield* Queue.offer(frames, {
      ...thread,
      sequence: 13,
      timeline: [
        ...snapshot.timeline,
        {
          _tag: 'Message',
          role: 'User',
          sequence: 13,
          sentAt: null,
          inputId: steer.inputId,
          text: message.text,
          queued: true,
        },
      ],
    })

    yield* play.expect(pending).toBeAbsent()

    yield* play.expect(Locator.text('Queued')).toExist()

    yield* play.expect(button).toBeDisabled(false)

    expect(yield* loadSavedDrafts).toEqual([{ thread: id, message: next.message }])
  }).pipe(
    Effect.scoped,
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('retries the original request once when the detail watch recovers before the list detects loss', async () => {
  await Effect.gen(function* () {
    const rows = yield* Queue.unbounded<Workspace | null>()
    const frames = yield* Queue.unbounded<ThreadDetail | null>()
    const sent: Array<SubmitThreadInput> = []
    const workspace = { preview: false, threads: [snapshot] }
    const text = 'Review the estimate'
    const connected = HtmlLocator.role('button', { name: 'Connected - Open Server settings' })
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

    yield* play.expect(connected).toExist()

    yield* Queue.offer(rows, null)

    yield* play.expect(reconnecting).toExist()

    expect(sent).toEqual([original])

    yield* Queue.offer(rows, workspace)

    yield* TestClock.adjust('400 millis')

    yield* play.expect(connected).toExist()

    expect(sent).toEqual([original, original])

    yield* Queue.offer(rows, null)

    yield* play.expect(reconnecting).toExist()

    yield* Queue.offer(frames, snapshot)

    yield* play.expect(transcript).toHaveText(/^The work is complete/u)

    yield* Queue.offer(rows, workspace)

    yield* TestClock.adjust('400 millis')

    yield* play.expect(connected).toExist()

    expect(sent).toEqual([original, original])
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
      .expect(HtmlLocator.role('button', { name: 'Connected - Open Server settings' }))
      .toExist()

    expect(sent).toEqual([])

    yield* Queue.offer(frames, { _tag: 'Metadata', id, sequence: 12, status: 'Idle' })

    yield* play.expect(pending).toHaveText('Check the invoice')

    expect(sent).toEqual([])

    yield* Queue.offer(frames, { ...snapshot, status: 'Idle' })

    yield* play.expect(pending).toHaveText('Check the invoice')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ id, text: 'Check the invoice', inputId })
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
        watchThread: () =>
          Stream.make(snapshot).pipe(
            Stream.concat(Stream.fromEffect(Deferred.await(echo))),
            Stream.concat(Stream.never),
          ),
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
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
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
        watchThread: () =>
          Stream.make(snapshot).pipe(
            Stream.concat(Stream.fromEffect(Deferred.await(echo))),
            Stream.concat(Stream.never),
          ),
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
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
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
        watchThread: () =>
          Stream.make(snapshot).pipe(
            Stream.concat(Stream.fromEffect(Deferred.await(echo))),
            Stream.concat(Stream.never),
          ),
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
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('keeps the draft editable without sending when the browser cannot save its identity', async () => {
  const sent: Array<SubmitThreadInput> = []
  const message = { text: 'Do not duplicate', mentions: [] }

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        store: KeyValueStore.layerStorage(() => fullStorage),
        submit: (input) =>
          Effect.sync(() => {
            sent.push(input)

            return input.inputId
          }),
      }),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.mounted(ChipEditor, edited(message.text))

    yield* play.click(HtmlLocator.role('button', { name: 'Send message' }))

    expect(sent).toEqual([])

    yield* play.expect(HtmlLocator.role('alert')).toExist()

    yield* play.expectMount(
      ChipEditor({ value: message, readOnly: false, acceptsImages: false, autofocus: true }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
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
    Effect.provide([
      TestHost.layer().pipe(Layer.provideMerge(TestClock.layer())),
      KeyValueStore.layerMemory,
    ]),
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
const maximize = HtmlLocator.role('button', { name: 'Maximize the workers panel' })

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

test('acknowledges coordinator output only after the maximized workers panel restores it', async () => {
  const merged = 'Merged the audit.'
  const acknowledged: Array<{ readonly sequence: number; readonly visible: boolean }> = []
  let visible = true

  await Effect.gen(function* () {
    const finished = yield* Deferred.make<ThreadDetail>()

    const play = yield* HtmlPlay.make(
      app(
        ({ sequence }) =>
          Effect.sync(() => {
            acknowledged.push({ sequence, visible })
          }),
        {
          workspace: liveValue({ threads: [coordinator, worker], preview: false }),
          watchThread: (thread) =>
            thread === workerId
              ? liveValue(worker)
              : Stream.succeed(coordinator).pipe(
                  Stream.concat(Stream.fromEffect(Deferred.await(finished))),
                  Stream.concat(Stream.never),
                ),
        },
      ),
      { selected: id },
    )

    yield* openWorker(play)

    yield* play.click(maximize)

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

    yield* play.click(maximize)

    yield* play.expect(transcript).toHaveText(`${answer}${merged}`)

    expect(acknowledged.filter((entry) => entry.sequence === 13)).toEqual([
      { sequence: 13, visible: true },
    ])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('acknowledges coordinator output only after the narrow workers overlay closes', async () => {
  const merged = 'Merged the audit.'
  const acknowledged: Array<{ readonly sequence: number; readonly visible: boolean }> = []
  let visible = true

  await Effect.gen(function* () {
    const finished = yield* Deferred.make<ThreadDetail>()

    yield* TestMediaQueries.set('(max-width: 1020px)', true)

    const play = yield* HtmlPlay.make(
      app(
        ({ sequence }) =>
          Effect.sync(() => {
            acknowledged.push({ sequence, visible })
          }),
        {
          workspace: liveValue({ threads: [coordinator, worker], preview: false }),
          watchThread: (thread) =>
            thread === workerId
              ? liveValue(worker)
              : Stream.succeed(coordinator).pipe(
                  Stream.concat(Stream.fromEffect(Deferred.await(finished))),
                  Stream.concat(Stream.never),
                ),
        },
      ),
      { selected: id },
    )

    yield* openWorker(play)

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

    yield* play.click(HtmlLocator.role('button', { name: 'Close the workers panel' }))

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
})

test('stops watching an open worker when the user picks another thread', async () => {
  const other: ThreadDetail = { ...snapshot, id: ThreadId.make('other-thread'), title: 'Other' }

  await Effect.gen(function* () {
    const closed = yield* Deferred.make<void>()

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace: liveValue({ threads: [coordinator, worker, other], preview: false }),
        watchThread: (thread) =>
          thread === workerId
            ? liveValue(worker).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)))
            : liveValue(thread === other.id ? other : coordinator),
      }),
      { selected: id },
    )

    yield* openWorker(play)

    yield* play.click(Locator.inside(sidebar, HtmlLocator.role('button', { name: 'Other' })))

    yield* Deferred.await(closed)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('stops watching an open worker when a new thread takes over the default selection', async () => {
  const newer: ThreadDetail = { ...snapshot, id: ThreadId.make('newer-thread'), title: 'Newer' }

  await Effect.gen(function* () {
    const closed = yield* Deferred.make<void>()
    const pushed = yield* Deferred.make<Workspace>()

    const workspace = Stream.succeed<Workspace>({
      threads: [coordinator, worker],
      preview: false,
    }).pipe(Stream.concat(Stream.fromEffect(Deferred.await(pushed))), Stream.concat(Stream.never))

    const play = yield* HtmlPlay.make(
      app(() => Effect.void, {
        workspace,
        watchThread: (thread) =>
          thread === workerId
            ? liveValue(worker).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)))
            : liveValue(thread === newer.id ? newer : coordinator),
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
