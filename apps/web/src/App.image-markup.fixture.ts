import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream, SubscriptionRef } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { appServices } from './app-mount.test-utils.ts'
import { threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import {
  live,
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { fixtureCheckout, fixtureChoices } from './workspace/components/NewChat.test-utils.ts'

const home = document.body.hasAttribute('data-home')

const thread: ThreadDetail = {
  ...threadDetail(threadSummary({ id: ThreadId.make('markup-thread'), title: 'Checkout page' })),
  imageInput: true,
}

const requests = workspaceRequests(
  'CreateThread',
  'GetNewChat',
  'GetProjectCheckout',
  'GetProviderUsage',
  'MarkThreadRead',
  'SubmitThreadInput',
  'UploadAttachment',
)

const side: ThreadDetail = {
  ...thread,
  ...threadSummary({ id: ThreadId.make('markup-side'), title: 'Why blue?' }),
  coordinator: thread.id,
  sideChat: { access: 'ReadOnly' },
}

let uploads = 0

const report = (name: string, detail: unknown) =>
  Effect.sync(() => document.dispatchEvent(new CustomEvent(name, { detail })))

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      CreateThread: (input) => Effect.andThen(report('sent', input), unavailable()),
      GetNewChat: () =>
        Effect.succeed({
          ...fixtureChoices,
          models: fixtureChoices.models.map((model) => ({ ...model, imageInput: true })),
        }),
      GetProjectCheckout: () => Effect.succeed(fixtureCheckout),
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      MarkThreadRead: () => Effect.void,
      SubmitThreadInput: (input) => Effect.as(report('sent', input), InputId.make(input.inputId)),
      UploadAttachment: ({ name, mediaType, bytes }) =>
        Effect.callback<InputAttachment, Effect.Error<ReturnType<typeof unavailable>>>((resume) => {
          uploads += 1

          const id = AttachmentId.make(String(uploads).repeat(64))
          const settled = new AbortController()
          const options = { signal: settled.signal }

          document.addEventListener(
            'finish-upload',
            () => {
              settled.abort()

              resume(
                Effect.succeed({
                  id,
                  name,
                  mediaType: mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
                  size: bytes.length,
                  sha256: 'c'.repeat(64),
                }),
              )
            },
            options,
          )

          document.addEventListener(
            'fail-upload',
            () => {
              settled.abort()

              resume(unavailable())
            },
            options,
          )

          document.dispatchEvent(
            new CustomEvent('upload', {
              detail: new File([new Uint8Array(bytes)], name, { type: mediaType }),
            }),
          )
        }),
    }),
  ),
)

const detail = Effect.runSync(SubscriptionRef.make(thread))

document.addEventListener('ask', () =>
  Effect.runSync(
    SubscriptionRef.set(detail, {
      ...thread,
      status: 'Waiting',
      runId: RunId.make('asking-run'),
      sequence: thread.sequence + 1,
      pendingQuestion: {
        runId: RunId.make('asking-run'),
        toolCallId: ToolCallId.make('question'),
        questions: [{ question: 'Keep the blue button?', field: 'YesNo', options: [] }],
      },
    }),
  ),
)

const workspace: Workspace = { threads: home ? [] : [thread, side], preview: false }

const protocol = workspaceProtocol(live(workspace), (id) =>
  id === side.id ? live(side) : Stream.concat(SubscriptionRef.changes(detail), Stream.never),
)

Effect.andThen(
  BrowserHost.mountEffect(App, { selected: home ? null : thread.id }, document.body),
  Effect.never,
).pipe(Effect.scoped, Effect.provide(appServices(client, protocol)), Effect.runFork)
