import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Toaster } from 'effect/ui/kit'

import { workspaceHttp, workspaceRequests } from '../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { AnnounceThread } from './announce-thread.ts'
import { SavePreferences } from './preferences.ts'
import { AnnounceQuota } from './quota-alerts.ts'
import { NotificationHost } from './system-notifications.ts'

const previews = workspaceRequests('GetThreadAlertPreviews')

const completion = {
  id: ThreadId.make('private-thread'),
  key: 'done',
  channel: 'System',
  sound: 'None',
  content: {
    status: 'Done',
    alert: { kind: 'Done', sequence: 1 },
    title: 'Confidential',
    projectName: 'Finance',
    provider: 'Codex',
    level: 'Preview',
  },
} as const

const question = {
  ...completion,
  id: ThreadId.make('question-thread'),
  key: 'question',
  content: {
    ...completion.content,
    status: 'Waiting',
    alert: { kind: 'Waiting', sequence: 2, count: 1 },
  },
} as const

const enabled = {
  systemNotifications: true,
  notificationContent: 'Preview',
  completionSound: 'None',
  theme: 'Light',
}

const quota = (tag: string) => AnnounceQuota.make({ channel: 'System', tag, body: 'Quota' }).effect

const recordingHost = (posted: Array<string>) =>
  Layer.succeed(NotificationHost, {
    currentAccess: () => 'Granted',
    showNotification: ({ tag }) =>
      Effect.sync(() => {
        posted.push(tag)

        return false
      }),
  })

test.each([
  [
    'drops a pending completion when another tab saves Private',
    completion,
    { notificationContent: 'Private' },
    [],
  ],
  [
    'drops a pending completion when another tab saves attention only',
    completion,
    { attentionOnly: true },
    [],
  ],
  [
    'delivers a pending question when another tab saves attention only',
    question,
    { attentionOnly: true },
    ['question-thread'],
  ],
] as const)('%s', async (_, notice, changes, expected) => {
  const posted: Array<string> = []

  await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const requested = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const client = WorkspaceClient.layer.pipe(
      Layer.provide(workspaceHttp(previews)),
      Layer.provide(
        previews.toLayer({
          GetThreadAlertPreviews: ({ keys }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(requested, undefined)

              yield* Deferred.await(release)

              return keys.map((key) => ({ ...key, text: 'Sensitive detail' }))
            }),
        }),
      ),
    )

    yield* store.set('harness/preferences', JSON.stringify(enabled))

    yield* Effect.gen(function* () {
      const pending = yield* Effect.forkChild(AnnounceThread.make(notice).effect)

      yield* Deferred.await(requested)

      yield* SavePreferences.make(changes).effect

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(pending)

      expect(posted).toEqual([...expected])

      yield* SavePreferences.make({ attentionOnly: false, notificationContent: 'Preview' }).effect

      yield* AnnounceThread.make(completion).effect
    }).pipe(
      Effect.provide(
        AnnounceThread.layer.pipe(Layer.provide([client, Toaster.layer, recordingHost(posted)])),
      ),
    )
  }).pipe(
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(posted).toEqual([...expected, 'private-thread'])
})

test('quota alerts require a readable, enabled system channel at delivery', async () => {
  const posted: Array<string> = []

  await Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('harness/preferences', JSON.stringify(enabled))

    yield* SavePreferences.make({ attentionOnly: true }).effect

    yield* quota('enabled')

    yield* store.set(
      'harness/preferences',
      JSON.stringify({ ...enabled, systemNotifications: false }),
    )

    yield* quota('disabled')

    yield* store.set('harness/preferences', '{')

    yield* quota('invalid')

    yield* store.remove('harness/preferences')

    yield* quota('removed')
  }).pipe(
    Effect.provide(AnnounceQuota.layer.pipe(Layer.provide([Toaster.layer, recordingHost(posted)]))),
    Effect.provide(SavePreferences.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(posted).toEqual(['enabled'])
})
