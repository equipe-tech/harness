import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { CreateThread as Request } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Story } from 'effect/ui/testing'

import { threadDetail, threadSummary, workspaceOf } from '../app-scene.test-utils.ts'
import { AppMessage } from '../app-state.ts'
import { AppNoDeps } from '../App.ts'
import { unavailable, workspaceHttp, workspaceRequests } from '../workspace-rpc.test-utils.ts'
import { fixtureCheckout, fixtureChoices, newChatProps } from './components/NewChat.test-utils.ts'
import { NewChatNoDeps } from './components/NewChat.ts'
import { CreateThread } from './create-thread.ts'
import { blankNewChatDraft } from './new-chat-draft.ts'
import { NewChatMessage } from './new-chat-state.ts'
import {
  loadGroupDrafts,
  loadNewChatDraft,
  SaveNewChatDraft,
  saveNewChatDraft,
} from './saved-drafts.ts'
import { WorkspaceClient } from './services/WorkspaceClient.ts'

const original = {
  inputId: InputId.make('first'),
  text: 'Check this screenshot',
  project: '/fixture',
  remoteProject: { owner: 'team', name: 'fixture' },
  background: true,
  checkout: {
    _tag: 'NewWorktree',
    base: 'next',
    fromRemote: true,
    source: { remote: 'origin', branch: 'next' },
  },
  attachmentIds: [AttachmentId.make('a'.repeat(64))],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
} as const

const reserved = ThreadId.make('reserved')

const startArgs = Schema.Struct({
  ...Request.fields,
  recover: Schema.optionalKey(Schema.Boolean),
  retrySetup: Schema.optionalKey(Schema.Boolean),
})

const run = async (args: typeof startArgs.Type, missing = false) => {
  const requests = workspaceRequests('CreateThread', 'CreateThreadInGroup', 'GetRemoteThreadStart')
  const calls: Array<readonly [string, Request]> = []

  const commands = CreateThread.layer.pipe(
    Layer.provide(WorkspaceClient.layer),
    Layer.provide(workspaceHttp(requests)),
    Layer.provide(
      requests.toLayer({
        CreateThread: (input) => {
          calls.push(['CreateThread', input])

          return unavailable()
        },
        CreateThreadInGroup: (input) => {
          calls.push(['CreateThreadInGroup', input])

          return Effect.succeed(ThreadId.make('replayed'))
        },
        GetRemoteThreadStart: (input) => {
          calls.push(['GetRemoteThreadStart', input])

          return missing
            ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
            : Effect.succeed(reserved)
        },
      }),
    ),
  )

  const outcome = await CreateThread.make(args).effect.pipe(
    Effect.catch(({ reason }) => Effect.succeed(reason)),
    Effect.provide(commands),
    Effect.scoped,
    Effect.runPromise,
  )

  return { outcome, calls }
}

test('a lost creation response checks the exact reservation once without repeating CreateThread', async () => {
  expect(await run(original)).toEqual({
    outcome: reserved,
    calls: [
      ['CreateThread', original],
      ['GetRemoteThreadStart', original],
    ],
  })
})

test('an unavailable setup retry stays failed even when the old reservation exists', async () => {
  const row = threadSummary({ id: reserved, starting: true, status: 'Failed' })
  const startup = { request: original, revision: 7, failure: 'Unavailable' as const }
  const retry = AppMessage.RetriedStartup({ id: reserved, inputId: original.inputId, revision: 7 })

  const story = Story.start(AppNoDeps, { selected: reserved })
    .loaded('workspace', workspaceOf(row))
    .loaded('thread', { ...threadDetail(row), startup })
    .send(retry)
    .expectExact(CreateThread)

  const args = Schema.decodeUnknownSync(startArgs)(story.pending[0]?.command.args)

  expect(await run(args)).toEqual({ outcome: 'Unavailable', calls: [['CreateThread', original]] })

  story
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))
    .send(retry)
    .expectExact(CreateThread)
})

const reopen = (request: Request) =>
  Effect.gen(function* () {
    yield* saveNewChatDraft({
      ...blankNewChatDraft,
      project: request.project,
      ...(request.group && { group: request.group }),
      message: { text: request.text, mentions: [] },
      submitted: request,
    }).effect

    const draft = request.group ? (yield* loadGroupDrafts)[0] : yield* loadNewChatDraft

    if (!draft) {
      throw new Error('Lost the pending start')
    }

    return draft
  }).pipe(
    Effect.provide(SaveNewChatDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

const compose = async (request: Request) => {
  const draft = await reopen(request)

  return Story.start(NewChatNoDeps, {
    ...newChatProps,
    remote: true,
    project: request.project,
    draft,
  })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', { ...fixtureCheckout, remoteProject: original.remoteProject })
}

const send = NewChatMessage.SubmittedDraft({ newInputId: InputId.make('second') })

test.each(['Check this screenshot', ''])(
  'on reopen Send recovers the original image request with text "%s"',
  async (text) => {
    const request = { ...original, text }

    const sent = (await compose(request)).send(send).expectExact(CreateThread)

    const args = Schema.decodeUnknownSync(startArgs)(sent.pending[0]?.command.args)

    expect(await run(args)).toEqual({
      outcome: reserved,
      calls: [['GetRemoteThreadStart', request]],
    })
  },
)

test('leaving a remote start in flight keeps the settings that it sent for the retry', () => {
  const starting = {
    request: original,
    projectName: 'fixture',
    provider: 'Codex',
    host: 'fixture',
  } as const

  const story = Story.start(AppNoDeps, {
    selected: null,
    initialNewChatDraft: {
      ...blankNewChatDraft,
      project: original.project,
      message: { text: original.text, mentions: [] },
    },
  })
    .keepPending('workspace')
    .send(AppMessage.SubmittedChat({ inputId: original.inputId, starting }))

  expect(story.model.newChatDraft).toMatchObject({
    submitted: original,
    settings: { model: 'sol', thinking: 'low', speed: 'standard' },
  })
})

test('changing the reopened prompt starts a new request without the previous image', async () => {
  const sent = (await compose(original))
    .send(
      NewChatMessage.EditedDraft({
        message: { text: 'Changed', mentions: [] },
        caret: null,
        rejected: [],
      }),
    )
    .emitted({
      _tag: 'ChangedDraft',
      draft: {
        ...blankNewChatDraft,
        project: original.project,
        message: { text: 'Changed', mentions: [] },
        settings: { model: 'sol', thinking: 'low', speed: 'standard' },
      },
    })
    .send(send)
    .expectExact(CreateThread)

  const { attachmentIds: _, ...other } = original

  expect(sent.pending[0]?.command.args).toEqual({ ...other, text: 'Changed', inputId: 'second' })
})

test('a grouped retry after reload checks the stored reservation and only replays on NotFound', async () => {
  const request = { ...original, group: 'release' }

  const draft = await reopen(request)

  const story = Story.start(AppNoDeps, { selected: null, initialGroupDrafts: [draft] })
    .keepPending('workspace')
    .send(AppMessage.StartedChat({ project: request.project, group: 'release' }))
    .send(AppMessage.SubmittedChat({ inputId: request.inputId, request, recover: true }))
    .expectExact(SaveNewChatDraft, CreateThread)

  const args = Schema.decodeUnknownSync(startArgs)(story.pending[1]?.command.args)

  expect(await run(args)).toEqual({ outcome: reserved, calls: [['GetRemoteThreadStart', request]] })

  expect(await run(args, true)).toEqual({
    outcome: ThreadId.make('replayed'),
    calls: [
      ['GetRemoteThreadStart', request],
      ['CreateThreadInGroup', request],
    ],
  })
})
