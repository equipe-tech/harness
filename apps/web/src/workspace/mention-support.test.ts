import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { SubmittedMention } from '@harness/contracts/mention'
import { CreateThread, SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'

import { workspaceHttp, workspaceRequests } from '../workspace-rpc.test-utils.ts'
import { SendThreadInput } from './components/Composer.ts'
import { CreateThread as StartThread } from './components/NewChat.ts'
import { WorkspaceClient } from './services/WorkspaceClient.ts'

const olderMentions = Schema.Array(
  Schema.Struct({
    start: Schema.Natural,
    end: Schema.Natural,
    target: Schema.TaggedUnion({ File: { path: Schema.String }, Worker: { thread: ThreadId } }),
  }),
)

const mentions = Schema.optionalKey(olderMentions)

const olderServer = RpcGroup.make(
  Rpc.make('SubmitThreadInput', {
    payload: { ...SubmitThreadInput.fields, mentions },
    success: InputId,
    error: WorkspaceError,
  }),
  Rpc.make('CreateThread', {
    payload: { ...CreateThread.fields, mentions, background: Schema.optionalKey(Schema.Boolean) },
    success: ThreadId,
    error: WorkspaceError,
  }),
)

const client = WorkspaceClient.layer.pipe(
  Layer.provide(workspaceHttp(olderServer)),
  Layer.provide(
    olderServer.toLayer({
      SubmitThreadInput: () => Effect.die('Expected a path\n  at ["mentions"][0]["target"]'),
      CreateThread: () => Effect.die('broken'),
    }),
  ),
)

const file: SubmittedMention = { start: 0, end: 5, target: { _tag: 'File', path: 'Plan' } }

const thread: SubmittedMention = {
  start: 6,
  end: 11,
  target: { _tag: 'Thread', thread: ThreadId.make('plan') },
}

const group: SubmittedMention = { start: 6, end: 11, target: { _tag: 'Group', group: 'ship' } }

const citation: SubmittedMention = {
  start: 6,
  end: 11,
  target: {
    _tag: 'Citation',
    citation: {
      thread: ThreadId.make('plan'),
      reply: 4,
      text: '@Ship',
      start: 0,
      end: 5,
      prefix: '',
      suffix: '',
    },
  },
}

const input = { inputId: InputId.make('input'), text: '@Plan @Ship' }

const reasonOf = <A, R>(request: Effect.Effect<A, WorkspaceError, R>) =>
  Effect.map(Effect.flip(request), ({ reason }) => reason)

const answered = <A, E>(request: Effect.Effect<A, E, SendThreadInput | StartThread>) =>
  request.pipe(
    Effect.provide(
      Layer.merge(SendThreadInput.layer, StartThread.layer).pipe(Layer.provide(client)),
    ),
    Effect.scoped,
    Effect.runPromise,
  )

const reply = (sent: ReadonlyArray<SubmittedMention>) =>
  reasonOf(SendThreadInput.make({ id: ThreadId.make('writing'), ...input, mentions: sent }).effect)

const start = (sent: ReadonlyArray<SubmittedMention>) =>
  reasonOf(
    StartThread.make({
      ...input,
      mentions: sent,
      project: '/work',
      checkout: { _tag: 'Current' },
      model: 'sol',
      thinking: 'low',
      speed: 'standard',
    }).effect,
  )

const fileCitation: SubmittedMention = {
  start: 6,
  end: 11,
  target: {
    _tag: 'FileCitation',
    citation: { path: 'a.ts', startLine: 1, endLine: 1, text: 'const a = 1' },
  },
}

const terminalCitation: SubmittedMention = {
  start: 6,
  end: 11,
  target: {
    _tag: 'TerminalCitation',
    citation: { terminal: 'first', name: 'Terminal 1', startLine: 1, endLine: 1, text: '$ ls' },
  },
}

test('asks for an update when an older server cannot read a thread, group or citation', async () => {
  const reasons = await answered(
    Effect.all([
      reply([file, thread]),
      reply([file, group]),
      reply([file, citation]),
      reply([file, fileCitation]),
      reply([file, terminalCitation]),
      start([file, thread]),
    ]),
  )

  expect(new Set(reasons)).toEqual(new Set(['ServerOutdated']))
})

test('reports a defect of a server that read the reference as a send that could not be confirmed', async () => {
  const current = workspaceRequests('SubmitThreadInput')
  const received: Array<unknown> = []

  const failing = WorkspaceClient.layer.pipe(
    Layer.provide(workspaceHttp(current)),
    Layer.provide(
      current.toLayer({
        SubmitThreadInput: ({ mentions: read }) => {
          received.push(read)

          return Effect.die('broken')
        },
      }),
    ),
  )

  const reason = await reply([file, thread]).pipe(
    Effect.provide(SendThreadInput.layer.pipe(Layer.provide(failing))),
    Effect.scoped,
    Effect.runPromise,
  )

  expect([received, reason]).toEqual([[[file, thread]], 'Unavailable'])
})

test('reports any other defect as a send that could not be confirmed', async () => {
  const skill: SubmittedMention = {
    start: 6,
    end: 11,
    target: { _tag: 'Skill', name: 'plan', source: 'Project' },
  }

  const reasons = await answered(Effect.all([reply([file]), reply([skill]), start([file])]))

  expect(reasons).toEqual(['Unavailable', 'Unavailable', 'Unavailable'])
})
