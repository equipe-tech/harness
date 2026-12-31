import { ThreadId } from '@harness/contracts/ids'
import type {
  DecisionProposal,
  DecisionScope,
  DecisionUpdate,
  ProjectDecision,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { HtmlPlay } from 'effect/ui/html/testing'

import { settled } from './app-play.test-utils.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

export const thread = ThreadId.make('units')
export const project = '/work/shop'
export const source = { thread, sequence: 4, revision: 0 }

const detail: ThreadDetail = {
  ...threadDetail({
    id: thread,
    title: 'Choose units',
    project,
    projectName: 'Shop',
    provider: 'Codex',
    status: 'Done',
    lastActivityAt: null,
  }),
  sequence: 6,
  timeline: [
    { _tag: 'Message', role: 'User', text: 'Use metric.', sentAt: null, sequence: 4 },
    { _tag: 'Message', role: 'Assistant', text: 'Done.', sentAt: null, sequence: 6, final: true },
  ],
}

export const other = { ...detail, id: ThreadId.make('other'), title: 'Other thread' }

export const proposal: DecisionProposal = {
  id: 'proposal',
  operation: 'Add',
  target: null,
  choice: 'Use metres',
  why: 'Consistent scaling',
  instead: 'feet',
  source,
  quote: 'Use metric.',
}

export const standing: ProjectDecision = {
  number: 2,
  at: 12_000,
  choice: 'Use metres',
  why: 'Consistent scaling',
  instead: 'feet',
  replaces: 1,
  retired: false,
  source,
}

export const previous: ProjectDecision = {
  number: 1,
  at: 10_000,
  choice: 'Use feet',
  why: null,
  instead: null,
  replaces: null,
  retired: true,
  source: { ...source, thread: other.id },
}

export const snapshot: ProjectDecisions = {
  project,
  thread,
  version: 'v1',
  permitted: true,
  observer: { enabled: true, model: 'observer', thinking: 'low' },
  decisions: [],
  proposal,
}

export const approved = {
  ...snapshot,
  version: 'v2',
  proposal: null,
  decisions: [standing, previous],
}

const requests = workspaceRequests(
  'MarkThreadRead',
  'GetProviderUsage',
  'GetNewChat',
  'UpdateProjectDecisions',
)

export const listed = { preview: false, threads: [detail, other] }

type DecisionScene = {
  readonly workspace?: Parameters<typeof workspaceProtocol>[0]
  readonly timeline?: ThreadDetail['timeline']
}

export const mountDecisionApp = Effect.fnUntraced(function* (scene: DecisionScene = {}) {
  const { workspace = live(listed), timeline = detail.timeline } = scene
  const frames = yield* Queue.unbounded<ProjectDecisions>()
  const replies = yield* Queue.unbounded<ProjectDecisions | WorkspaceError | 'Broken'>()
  const watches: Array<DecisionScope> = []
  const updates: Array<DecisionUpdate> = []
  const selected = { ...detail, sequence: timeline.at(-1)?.sequence ?? detail.sequence, timeline }

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: () => Effect.void,
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
        UpdateProjectDecisions: (request) =>
          Effect.gen(function* () {
            updates.push(request)

            const result = yield* Queue.take(replies)

            if (result === 'Broken') {
              return yield* Effect.die('Broken response')
            }

            return result instanceof WorkspaceError ? yield* Effect.fail(result) : result
          }),
      }),
    ),
  )

  const protocol = workspaceProtocol(
    workspace,
    (id) => live(id === thread ? selected : other),
    undefined,
    undefined,
    (scope) => {
      watches.push(scope)

      return Stream.fromQueue(frames)
    },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  const play = yield* HtmlPlay.make(app, { selected: thread })

  return {
    play,
    watches,
    updates,
    push: (view: ProjectDecisions) => settled(frames, view),
    reply: (response: ProjectDecisions | WorkspaceError | 'Broken') => settled(replies, response),
  }
})
