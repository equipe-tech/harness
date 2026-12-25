import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ToolCallId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer } from 'effect'

import { accepted, queued } from './agent-delivery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { run } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { projectPair } from './thread-requests.fixture.ts'

const { inputId: request, text } = queued

test.each([
  { state: 'queued', later: [], delivered: ['submit'] },
  { state: 'accepted', later: [accepted], delivered: ['resume'] },
])(
  'a restart keeps a start request open when its $state input predates a branch switch',
  ({ later, delivered }) =>
    run(
      Effect.gen(function* () {
        const { database, project, policy, source, target } = yield* projectPair
        const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
        const calls: Array<string> = []

        const intent = yield* store.append(source, {
          _tag: 'ThreadRequested',
          runId: RunId.make('sending'),
          toolCallId: ToolCallId.make('start'),
          target,
          request,
          text,
          notify: false,
          title: 'Review',
          create: {
            inputId: request,
            project,
            checkout: { _tag: 'NewWorktree', base: 'main' },
            text,
            model: 'stub',
            thinking: 'low',
            speed: 'standard',
          },
        })

        if (intent._tag !== 'ThreadRequested') {
          return yield* Effect.die('Missing request')
        }

        yield* store.appendBatch(target, [
          { ...queued, origin: { ...queued.origin, thread: source } },
          ...later,
        ])

        const record = (call: string) => (_: unknown, inputId: InputId) =>
          Effect.sync(() => {
            expect(inputId).toBe(request)

            calls.push(call)
          })

        const { reconcile } = makeRequestDelivery(store, policy, {
          changes: makeThreadChanges(),
          agentBusy: () => false,
          fetchBase: () => Effect.succeedNone,
          place: () => Effect.fail(new WorkspaceError({ reason: 'InvalidSettings' })),
          submitAgent: record('submit'),
          resumeAcceptedAgent: record('resume'),
          resumeAgent: () => Effect.die('Unexpected wake'),
          cancelAgent: () => Effect.die('Unexpected cancellation'),
        })

        expect(yield* reconcile(trackRequest(source, project, intent, true))).toBe(false)

        expect(calls).toEqual([...delivered])

        const history = yield* store.read(source)

        expect(history.filter((event) => event._tag === 'ThreadRequestClosed')).toEqual([])
      }),
    ),
)
