import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { Component } from 'effect/ui'
import { BrowserHost } from 'effect/ui/html'

import { appServices } from './app-mount.test-utils.ts'
import { threadDetail, userMessage } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'

const reply = (sequence: number, text: string, final: boolean): TimelineEntry => ({
  _tag: 'Message',
  sequence,
  role: 'Assistant',
  text,
  sentAt: null,
  ...(final && { final: true as const }),
})

const filler = (count: number) => '\n\nAnother paragraph.'.repeat(count)

const texts = new Map([
  [121, 'Where does the osprey nest?'],
  [203, 'The falcon is only named in passing.'],
  [303, `Long reply${filler(60)}\n\nThe **heron** waits.${filler(60)}`],
  [361, `Long prompt${' with many words'.repeat(60)} about the ibis${' and more'.repeat(20)}`],
])

const timeline = Array.from({ length: 200 }, (_, turn) => {
  const at = turn * 3 + 1

  return [
    userMessage(at, texts.get(at) ?? `Task ${turn}`),
    reply(at + 1, texts.get(at + 1) ?? `Looking at ${turn}`, false),
    reply(at + 2, texts.get(at + 2) ?? `Reply ${turn}${filler(turn % 7)}`, true),
  ]
}).flat()

const thread = (
  id: string,
  title: string,
  entries: ReadonlyArray<TimelineEntry>,
): ThreadDetail => ({
  ...threadDetail({
    id: ThreadId.make(id),
    title,
    project: '/work/harness',
    projectName: 'harness',
    provider: 'Codex',
    status: 'Idle',
    lastActivityAt: 2000,
  }),
  sequence: entries.length,
  timeline: entries,
})

const threads = [thread('open', 'Open thread', []), thread('long', 'Birds of prey', timeline)]

const requests = workspaceRequests(
  'GetThreadAlertPreviews',
  'GetThreadLocation',
  'ListProjects',
  'ListSkills',
  'MarkThreadRead',
  'SearchMessages',
)

const http = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetThreadAlertPreviews: () => Effect.succeed([]),
      GetThreadLocation: () => Effect.succeed({ path: '/work/harness', branch: 'main' }),
      ListProjects: () => Effect.succeed([]),
      ListSkills: () => Effect.succeed([]),
      MarkThreadRead: () => Effect.void,
      SearchMessages: ({ query }) =>
        Effect.succeed(
          Array.from(texts)
            .filter(([, text]) => text.includes(query))
            .map(([sequence]) => ({
              thread: ThreadId.make('long'),
              sequence,
              source: 'Assistant' as const,
              snippet: query,
              sentAt: null,
              quality: 1,
              hits: 1,
            })),
        ),
    }),
  ),
)

const protocol = workspaceProtocol(live({ preview: false, threads }), (id) =>
  Stream.fromIterable(threads.filter((entry) => entry.id === id)).pipe(Stream.concat(Stream.never)),
)

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

BrowserHost.mount(
  App.pipe(Component.provide(appServices(http, protocol))),
  { selected: ThreadId.make('open') },
  root,
).pipe(Layer.launch, Effect.runFork)
